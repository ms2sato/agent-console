/**
 * Topic-split test for `SessionManager`: what an unexpected exit of a terminal
 * agent worker leaves in the database (Issue #2571). Uses the SQLite session
 * repository, because the stored row is the thing under test.
 */
import { describe, it, expect, beforeEach, afterEach, mock, setSystemTime, spyOn } from 'bun:test';
import type { UnexpectedAgentExit } from '../bootstrap/agent-exit-relay.js';
import type { Session } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createRestartNotices } from '../bootstrap/session-ports.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { rootLogger } from '../../lib/logger.js';
import { ServerStoppingError } from '../../lib/errors.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import type { AskConversationExistence } from '../agents/conversation-existence.js';
import type { PersistedSession } from '../../repositories/persisted-types.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

const TEST_CONFIG_DIR = '/test/config';
const SAVE_FAILURE_MESSAGE = 'Failed to save the session after an agent worker exit';
const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
let sessionRepository: SqliteSessionRepository;
let jobQueue: JobQueue;
let importCounter = 0;

describe('SessionManager: unexpected exit of an agent worker', () => {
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
    provider = ptyFactory.provider,
    onUnexpectedAgentExit?: (event: UnexpectedAgentExit) => void,
    options: { askConversationExistence?: AskConversationExistence } = {},
  ) {
    const module = (await import(`../session-manager.js?v=agent-exit-${++importCounter}`)) as typeof import('../session-manager.js');
    const manager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository,
      db: getDatabase(),
      jobQueue,
      onUnexpectedAgentExit,
      askConversationExistence: options.askConversationExistence,
      userMode: new SingleUserMode(provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      // Short waits, so that a delivery after the next activation happens within the test.
      readiness: { minOutputBytes: 100, settleMs: 60, quietUnderFloorMs: 60_000, capMs: 10_000 },
      notificationRetry: { ptyMs: 50, embeddedOffsetsMs: [50] },
      notificationIdleGate: { quietMs: 50 },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      sweepOrphanProcessesImpl: async () => ({
        killedCount: 0,
        raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
      }),
    });
    return { manager };
  }

  async function setup(onUnexpectedAgentExit?: (event: UnexpectedAgentExit) => void) {
    const { manager } = await createManager(ptyFactory.provider, onUnexpectedAgentExit);
    const onSessionUpdated = mock((_session: Session) => {});
    manager.setSessionLifecycleCallbacks({ onSessionUpdated });

    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: 'claude-code',
    });
    const worker = session.workers.find((w) => w.type === 'agent')!;
    const pty = ptyFactory.instances[ptyFactory.instances.length - 1]!;
    return { manager, session, worker, pty, onSessionUpdated };
  }

  const sessionRow = (sessionId: string) =>
    getDatabase().selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();

  const storedPid = async (workerId: string) =>
    (await getDatabase().selectFrom('workers').select('pid').where('id', '=', workerId).executeTakeFirstOrThrow()).pid;

  async function savesSettled(manager: Awaited<ReturnType<typeof setup>>['manager'], sessionId: string) {
    while (manager.hasSessionSaveEntry(sessionId)) await Bun.sleep(1);
  }

  /** Holds back the first save that matches until released, so it commits after whatever is saved meanwhile. */
  function holdSave(match: (persisted: PersistedSession) => boolean) {
    const save = sessionRepository.save.bind(sessionRepository);
    let open!: () => void;
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    let used = false;
    sessionRepository.save = async (persisted, executor) => {
      if (!used && match(persisted)) {
        used = true;
        await released;
      }
      return save(persisted, executor);
    };
    return { release: open, wasHeld: () => used };
  }

  const exitSave = (persisted: PersistedSession) =>
    !persisted.pausedAt && persisted.workers.some((w) => w.type === 'agent' && w.pid === null);

  it('saves an exit that happens during the automatic resume: the stored pid is NULL', async () => {
    const first = await setup();
    const other = await first.manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'other',
      agentId: 'claude-code',
    });
    first.manager.dispose();
    // Both rows are a dead server's: the next start resumes them.
    await getDatabase().updateTable('sessions').set({ server_pid: 999_999 }).execute();

    // While the second session is being resumed, the first one's agent ends.
    const resumedFrom = ptyFactory.instances.length;
    let ended: Promise<void> | undefined;
    const provider = {
      spawn: (...args: Parameters<typeof ptyFactory.provider.spawn>) => {
        if (ptyFactory.instances.length === resumedFrom + 1) {
          ended = ptyFactory.instances[resumedFrom]!.simulateExit(137, 'SIGKILL');
        }
        return ptyFactory.provider.spawn(...args);
      },
    };
    const { manager } = await createManager(provider);
    await ended;

    const resumed = [first.session, other].flatMap((s) => manager.getSession(s.id)!.workers);
    const gone = resumed.filter((w) => w.type === 'agent' && !w.activated);
    expect(gone).toHaveLength(1);
    const goneSession = [first.session, other].find((s) => s.workers.some((w) => w.id === gone[0]!.id))!;
    await savesSettled(manager, goneSession.id);
    expect(await storedPid(gone[0]!.id)).toBeNull();
  });

  describe('what the exit tells the session keeper', () => {
    const START = new Date('2026-01-01T00:00:00.000Z').getTime();
    afterEach(() => setSystemTime());

    it('how long the terminal was up and when a person last typed', async () => {
      const exits: UnexpectedAgentExit[] = [];
      setSystemTime(new Date(START));
      const { manager, session, worker, pty } = await setup((event) => exits.push(event));
      setSystemTime(new Date(START + 60_000));
      manager.writeWorkerInput(session.id, worker.id, 'q');
      setSystemTime(new Date(START + 70_000));

      await pty.simulateExit(137, 'SIGKILL');
      await savesSettled(manager, session.id);

      expect(exits).toEqual([
        {
          sessionId: session.id,
          workerId: worker.id,
          exit: expect.objectContaining({
            exitCode: 137,
            exitedAt: START + 70_000,
            uptimeMs: 70_000,
            lastHumanInputAt: START + 60_000,
          }),
        },
      ]);
    });

    it('does not count a notification typed by the server as a person', async () => {
      const exits: UnexpectedAgentExit[] = [];
      const { manager, session, worker, pty } = await setup((event) => exits.push(event));
      pty.simulateData('x'.repeat(200));
      await createRestartNotices(manager).deliverRestartNotice(session.id, worker.id, 'watch', 'go on', 'agent-relaunch');
      for (let i = 0; i < 600 && !pty.writtenData.join('').includes('\r[internal') && !pty.writtenData.join('').includes('internal:restart-prompt'); i++) {
        await Bun.sleep(5);
      }
      expect(pty.writtenData.join('')).toContain('internal:restart-prompt');

      await pty.simulateExit(1);
      await savesSettled(manager, session.id);

      expect(exits[0]!.exit.lastHumanInputAt).toBeNull();
    });
  });

  describe('the facts of an exit whose diagnostic is still being written', () => {
    const START = new Date('2026-01-01T00:00:00.000Z').getTime();
    afterEach(() => setSystemTime());

    it('are those of the moment the terminal ended', async () => {
      const exits: UnexpectedAgentExit[] = [];
      setSystemTime(new Date(START));
      const { manager, session, worker, pty } = await setup((event) => exits.push(event));
      setSystemTime(new Date(START + 60_000));
      manager.writeWorkerInput(session.id, worker.id, 'q');
      setSystemTime(new Date(START + 89_900));

      const flushing = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const flush = spyOn(WorkerOutputFileManager.prototype, 'forceFlush').mockImplementation(async () => {
        flushing.resolve();
        await released.promise;
      });
      try {
        const ended = pty.simulateExit(127);
        await flushing.promise;
        setSystemTime(new Date(START + 95_000));
        manager.writeWorkerInput(session.id, worker.id, 'x');
        released.resolve();
        await ended;
        await savesSettled(manager, session.id);
      } finally {
        flush.mockRestore();
      }

      expect(exits.map((event) => event.exit)).toEqual([
        expect.objectContaining({ exitedAt: START + 89_900, uptimeMs: 89_900, lastHumanInputAt: START + 60_000 }),
      ]);
    });
  });

  describe('a start that is still under way when the server shuts down', () => {
    it.each(['agent', 'terminal'] as const)('starts no PTY for the %s worker after dispose, and logs no error', async (type) => {
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<'unknown'>();
      let questions = 0;
      const { manager } = await createManager(ptyFactory.provider, undefined, {
        askConversationExistence: async () => {
          questions += 1;
          asked.resolve();
          return answer.promise;
        },
      });
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const worker = type === 'agent'
        ? session.workers.find((w) => w.type === 'agent')!
        : (await manager.createWorker(session.id, { type: 'terminal' }))!;
      await ptyFactory.instances.at(-1)!.simulateExit(1);
      await savesSettled(manager, session.id);
      const spawned = ptyFactory.instances.length;
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        // The agent's start waits for the conversation question; a terminal asks nothing.
        let restore: Promise<unknown>;
        if (type === 'agent') {
          restore = manager.restoreWorker(session.id, worker.id);
          restore.catch(() => {});
          await asked.promise;
          manager.dispose();
          answer.resolve('unknown');
        } else {
          manager.dispose();
          restore = manager.restoreWorker(session.id, worker.id);
        }

        await expect(restore).rejects.toThrow('The server is shutting down');
        expect(ptyFactory.instances).toHaveLength(spawned);
        expect(questions).toBe(type === 'agent' ? 1 : 0);
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it('a resume still under way at shutdown spawns nothing, logs no error and leaves the session paused', async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<'unknown'>();
    const { manager } = await createManager(ptyFactory.provider, undefined, {
      askConversationExistence: async () => {
        asked.resolve();
        return answer.promise;
      },
    });
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: 'claude-code',
    });
    expect(await manager.pauseSession(session.id, 'user')).toBeTruthy();
    const spawned = ptyFactory.instances.length;
    const errorSpy = spyOn(rootLogger, 'error');
    try {
      const resume = manager.resumeSession(session.id);
      resume.catch(() => {});
      await asked.promise;
      manager.dispose();
      answer.resolve('unknown');

      await expect(resume).rejects.toBeInstanceOf(ServerStoppingError);
      expect(ptyFactory.instances).toHaveLength(spawned);
      expect(errorSpy).not.toHaveBeenCalled();
      expect((await sessionRow(session.id))?.paused_at).toEqual(expect.any(String));
    } finally {
      errorSpy.mockRestore();
    }
  });

  describe('whether the server may act on a worker on its own', () => {
    it('a restart in flight and a conversion hold leave the save poll as it was, and refuse a start', async () => {
      const { manager, session, worker, pty } = await setup();
      expect(manager.managedStartState(session.id, worker.id)).toBe('running');
      await pty.simulateExit(1);
      await savesSettled(manager, session.id);
      expect(manager.managedStartState(session.id, worker.id)).toBe('startable');

      // A real restart, held where it saves the output it has just reset.
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reset = WorkerOutputFileManager.prototype.resetWorkerOutput;
      const held = spyOn(WorkerOutputFileManager.prototype, 'resetWorkerOutput').mockImplementation(
        async function (this: WorkerOutputFileManager, ...args: Parameters<typeof reset>) {
          reached.resolve();
          await release.promise;
          return reset.apply(this, args);
        },
      );
      try {
        const restart = manager.restartAgentWorker(session.id, worker.id, 'continue');
        await reached.promise;
        expect(manager.managedStartState(session.id, worker.id)).toBe('not-now');
        expect(manager.managedFolderState(session.id)).toBe('not-now');
        expect(manager.mayPollSaveWorker(session.id, worker.id)).toBe(true);
        release.resolve();
        await restart;
      } finally {
        release.resolve();
        held.mockRestore();
      }
      expect(manager.managedStartState(session.id, worker.id)).toBe('running');

      await ptyFactory.instances.at(-1)!.simulateExit(1);
      await savesSettled(manager, session.id);
      Object.assign(manager, { conversionHolds: { isHeld: () => true, dispose: () => {} } });
      expect(manager.managedStartState(session.id, worker.id)).toBe('not-now');
      expect(manager.mayPollSaveWorker(session.id, worker.id)).toBe(true);
    });

    it('a held lifecycle lock refuses both, and unknown ids are told apart', async () => {
      const { manager, session, worker } = await setup();
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
      expect(manager.managedStartState(session.id, worker.id)).toBe('not-now');
      expect(manager.mayPollSaveWorker(session.id, worker.id)).toBe(false);
      manager.releaseSessionLifecycleLock(session.id);

      expect(manager.managedStartState(session.id, 'gone')).toBe('worker-gone');
      expect(manager.managedStartState('gone', worker.id)).toBe('session-not-loaded');
    });

    it('tells whether a session\'s folder may be replaced, and whether it is running', async () => {
      const { manager, session } = await setup();
      expect(manager.managedFolderState(session.id)).toBe('running');

      expect(manager.acquireSessionLifecycleLock(session.id, 'folder-repair')).toBe(true);
      expect(manager.managedFolderState(session.id)).toBe('not-now');
      manager.releaseSessionLifecycleLock(session.id);

      Object.assign(manager, { conversionHolds: { isHeld: () => true, dispose: () => {} } });
      expect(manager.managedFolderState(session.id)).toBe('not-now');
      Object.assign(manager, { conversionHolds: null });

      expect(await manager.pauseSession(session.id, 'server')).toBeTruthy();
      expect(manager.managedFolderState(session.id)).toBe('stopped');
      manager.acquireSessionLifecycleLock(session.id, 'folder-repair');
      expect(manager.managedFolderState(session.id)).toBe('not-now');
    });

    it('answers for a session with no worker to name: touchable, held, or not loaded', async () => {
      const { manager, session, worker } = await setup();
      await manager.deleteWorker(session.id, worker.id);
      expect(manager.managedSessionState(session.id)).toBe('touchable');

      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
      expect(manager.managedSessionState(session.id)).toBe('not-now');
      manager.releaseSessionLifecycleLock(session.id);

      expect(await manager.pauseSession(session.id, 'user')).toBeTruthy();
      expect(manager.managedSessionState(session.id)).toBe('not-loaded');
    });
  });

  it('tells a session-deleted listener after the session is deleted', async () => {
    const { manager, session } = await setup();
    const deleted: string[] = [];
    manager.addSessionDeletedListener((id) => deleted.push(id));

    await manager.deleteSession(session.id);

    expect(deleted).toEqual([session.id]);
  });

  it('stores a NULL pid and broadcasts the worker as not activated', async () => {
    const { manager, session, worker, pty, onSessionUpdated } = await setup();
    expect(await storedPid(worker.id)).toBe(pty.pid);

    await pty.simulateExit(137, 'SIGKILL');
    await savesSettled(manager, session.id);

    expect(await storedPid(worker.id)).toBeNull();
    const broadcast = onSessionUpdated.mock.calls[onSessionUpdated.mock.calls.length - 1]![0];
    expect(broadcast.workers.find((w) => w.id === worker.id)).toMatchObject({ activated: false });
  });

  it('stores a notification sent while the agent is gone, types nothing, and delivers it after the next activation', async () => {
    const { manager, session, worker, pty } = await setup();
    const deferred = () =>
      getDatabase().selectFrom('deferred_worker_notifications').select('id').where('session_id', '=', session.id).execute();
    await pty.simulateExit(1);
    await savesSettled(manager, session.id);
    const writtenBefore = pty.writtenData.length;
    const spawnedBefore = ptyFactory.instances.length;

    const result = await manager.deliverWorkerNotification(session.id, worker.id, {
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
    });

    expect(result).toEqual({ ok: true, queued: true });
    await Bun.sleep(150);
    expect(await deferred()).toHaveLength(1);
    expect(pty.writtenData).toHaveLength(writtenBefore);
    expect(ptyFactory.instances).toHaveLength(spawnedBefore);

    await manager.restartAgentWorker(session.id, worker.id, 'continue');
    const next = ptyFactory.instances[spawnedBefore]!;
    next.simulateData('x'.repeat(200));

    const typed = () => next.writtenData.join('').includes('[internal:timer]');
    for (let i = 0; i < 600 && !(typed() && (await deferred()).length === 0); i++) await Bun.sleep(5);
    expect(typed()).toBe(true);
    expect(await deferred()).toHaveLength(0);
  });

  it('logs no exit line for a pause', async () => {
    const { manager, session } = await setup();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);

      expect(warnSpy.mock.calls.filter((call) => call[1] === 'Agent worker exited')).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('writes no line and no save for an exit after the manager was disposed', async () => {
    const { manager, session, worker, pty } = await setup();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      manager.dispose();
      await pty.simulateExit(0);
      await savesSettled(manager, session.id);

      expect(await storedPid(worker.id)).toBe(pty.pid);
      expect(warnSpy.mock.calls.filter((call) => call[1] === 'Agent worker exited')).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a pause that overtakes the exit save leaves the row paused', async () => {
    const { manager, session, pty } = await setup();
    const held = holdSave(exitSave);

    await pty.simulateExit(1);
    const pausing = manager.pauseSession(session.id, 'user');
    await Bun.sleep(20);
    held.release();
    expect((await pausing).paused).toBe(true);
    await savesSettled(manager, session.id);

    expect(held.wasHeld()).toBe(true);
    const row = await sessionRow(session.id);
    expect(row?.paused_at).not.toBeNull();
    expect(row?.server_pid).toBeNull();
  });

  // The agent exits while the resume is still bringing workers up, and its save
  // is still in flight when the resume is rolled back.
  it.each([
    { failingStep: 'activation of a later worker' as const },
    { failingStep: 'the resumed-state save' as const },
  ])('a resume rolled back after $failingStep leaves the row paused despite a slow exit save', async ({ failingStep }) => {
    const { manager, session } = await setup();
    await manager.createWorker(session.id, { type: 'terminal', name: 'shell' });
    expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);
    const held = holdSave(exitSave);
    const spawnedBefore = ptyFactory.instances.length;
    const agentExits = () => ptyFactory.instances[spawnedBefore]!.simulateExit(1);

    let spawnSpy: { mockRestore(): void } | undefined;
    if (failingStep === 'activation of a later worker') {
      const spawn = ptyFactory.provider.spawn;
      spawnSpy = spyOn(ptyFactory.provider, 'spawn').mockImplementation((command, args, options) => {
        if (ptyFactory.instances.length === spawnedBefore) return spawn.call(ptyFactory.provider, command, args, options);
        void agentExits();
        throw new Error('terminal spawn failed');
      });
    } else {
      const save = sessionRepository.save;
      let exited = false;
      sessionRepository.save = async (persisted, executor) => {
        if (!exited && persisted.serverPid === process.pid && persisted.workers.every((w) => w.type !== 'agent' || w.pid !== null)) {
          exited = true;
          void agentExits();
          throw new Error('disk full');
        }
        return save(persisted, executor);
      };
    }

    try {
      const resuming = manager.resumeSession(session.id).catch((error: unknown) => error);
      await Bun.sleep(50);
      held.release();
      expect(await resuming).toMatchObject({ code: 'session_start_failed' });
    } finally {
      spawnSpy?.mockRestore();
    }
    await savesSettled(manager, session.id);

    expect(held.wasHeld()).toBe(true);
    const row = await sessionRow(session.id);
    expect(row?.paused_at).not.toBeNull();
    expect(row?.server_pid).toBeNull();
  });

  it('a deletion that overtakes the exit save does not get its row back', async () => {
    const { manager, session, pty } = await setup();
    const held = holdSave(exitSave);

    await pty.simulateExit(1);
    const deleting = manager.deleteSession(session.id);
    await Bun.sleep(20);
    held.release();
    expect(await deleting).toBe(true);
    await savesSettled(manager, session.id);

    expect(held.wasHeld()).toBe(true);
    expect(await sessionRow(session.id)).toBeUndefined();
  });

  it('logs a failed save instead of rejecting', async () => {
    const { manager, session, pty } = await setup();
    const errorSpy = spyOn(rootLogger, 'error');
    try {
      sessionRepository.save = async () => {
        throw new Error('disk full');
      };

      await pty.simulateExit(1);
      await savesSettled(manager, session.id);
      await Bun.sleep(1);

      expect(errorSpy.mock.calls.filter((call) => call[1] === SAVE_FAILURE_MESSAGE)).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
