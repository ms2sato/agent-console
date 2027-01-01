/**
 * Topic-split test for `SessionManager.setTerminalAgentParameters` (Issue
 * #2410): the writer of a terminal agent worker's model / reasoning-effort
 * override, and the next spawn that reads it.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import type { AgentWorker, Session, Worker } from '@agent-console/shared';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JobQueue } from '../../jobs/index.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { createTestSessionRepository } from '../../__tests__/utils/test-session-repository.js';
import type { SessionRepository } from '../../repositories/session-repository.js';
import type { sweepOrphanProcesses } from '../orphan-process-sweeper.js';
import { SessionConversionConflictError, SessionPausingError, ValidationError } from '../../lib/errors.js';

const TEST_CONFIG_DIR = '/test/config';

// Keeps every deletion off the real `/proc` scan.
const noopSweepOrphanProcessesImpl: typeof sweepOrphanProcesses = async () => ({
  killedCount: 0,
  raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
});

const ptyFactory = createMockPtyFactory(20000);
let testJobQueue: JobQueue | null = null;
let agentManager: AgentManager;
let sessionRepository: SessionRepository;
let importCounter = 0;

describe('SessionManager.setTerminalAgentParameters (Issue #2410)', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    testJobQueue = new JobQueue(getDatabase());
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    sessionRepository = await createTestSessionRepository();
  });

  afterEach(async () => {
    await testJobQueue?.stop();
    testJobQueue = null;
    await closeDatabase();
    cleanupMemfs();
  });

  async function createManager(assertSpawnCwdFn?: (cwd: string, username: string | null) => Promise<void>) {
    const module = (await import(`../session-manager.js?v=terminal-params-${++importCounter}`)) as typeof import('../session-manager.js');
    return module.SessionManager.create({
      sessionRepository,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
      assertSpawnCwdFn,
    });
  }

  type Manager = Awaited<ReturnType<typeof createManager>>;

  function agentWorkerOf(session: Session): AgentWorker {
    const worker = session.workers.find((w: Worker) => w.type === 'agent');
    if (worker?.type !== 'agent') throw new Error('expected an agent worker');
    return worker;
  }

  async function createQuickSession(manager: Manager, agentId = CLAUDE_CODE_AGENT_ID, model?: string) {
    const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId, model });
    return { sessionId: session.id, workerId: agentWorkerOf(session).id };
  }

  function createWorktreeSession(manager: Manager) {
    return manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: CLAUDE_CODE_AGENT_ID,
    });
  }

  function registerEffortAgent() {
    return agentManager.registerAgent({
      name: 'Effort Agent',
      commandTemplate: 'effort-agent {{model:+--model}}{{effort:+--effort}}{{prompt}}',
    });
  }

  async function persistedWorker(sessionId: string, workerId: string) {
    const persisted = await sessionRepository.findById(sessionId);
    const worker = persisted?.workers.find((w) => w.id === workerId);
    if (worker?.type !== 'agent') throw new Error('expected a persisted agent worker');
    return worker;
  }

  /** The argv of the most recent PTY spawn, which carries the rendered agent command. */
  function lastSpawnCommand(): string {
    const call = ptyFactory.spawn.mock.calls.at(-1);
    if (!call) throw new Error('nothing was spawned');
    return `${call[1].join(' ')} ${ptyFactory.instances.at(-1)!.writtenData.join('')}`;
  }

  describe('the write', () => {
    it('sets the value, persists it, broadcasts it, and touches no PTY', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      const onSessionUpdated = mock((_session: Session) => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });
      const spawns = ptyFactory.spawn.mock.calls.length;
      const pty = ptyFactory.instances.at(-1)!;
      const written = pty.writtenData.length;

      const worker = await manager.setTerminalAgentParameters(sessionId, workerId, { model: '  opus-x ' });

      expect(worker).toMatchObject({ type: 'agent', model: 'opus-x' });
      expect((await persistedWorker(sessionId, workerId)).model).toBe('opus-x');
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      expect(agentWorkerOf(onSessionUpdated.mock.calls[0]![0]).model).toBe('opus-x');
      expect(ptyFactory.spawn.mock.calls.length).toBe(spawns);
      expect(pty.killed).toBe(false);
      expect(pty.writtenData.length).toBe(written);
    });

    it.each([null, '', '  '])('clears the override for %p', async (value) => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager, CLAUDE_CODE_AGENT_ID, 'opus-x');
      expect((await persistedWorker(sessionId, workerId)).model).toBe('opus-x');

      const worker = await manager.setTerminalAgentParameters(sessionId, workerId, { model: value });

      expect(worker).not.toHaveProperty('model');
      expect((await persistedWorker(sessionId, workerId)).model).toBeNull();
    });

    it('leaves an absent field as it is', async () => {
      const manager = await createManager();
      const agent = await registerEffortAgent();
      const { sessionId, workerId } = await createQuickSession(manager, agent.id, 'opus-x');

      const worker = await manager.setTerminalAgentParameters(sessionId, workerId, { reasoningEffort: 'high' });

      expect(worker).toMatchObject({ model: 'opus-x', reasoningEffort: 'high' });
      expect(await persistedWorker(sessionId, workerId)).toMatchObject({ model: 'opus-x', reasoningEffort: 'high' });
    });

    it('is still written by a later unrelated session save', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });

      await manager.renameWorker(sessionId, workerId, 'Renamed');

      expect(await persistedWorker(sessionId, workerId)).toMatchObject({ name: 'Renamed', model: 'opus-x' });
    });

    /** Make the next save hang until `fail` is called; later saves go through. */
    function holdNextSave() {
      const save = sessionRepository.save.bind(sessionRepository);
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      sessionRepository.save = () => {
        sessionRepository.save = save;
        entered.resolve();
        return held.promise;
      };
      return {
        entered: entered.promise,
        fail: () => held.reject(new Error('disk full')),
        release: () => held.resolve(),
      };
    }

    it('restores the previous values and publishes the restored session when the save fails', async () => {
      const manager = await createManager();
      const agent = await registerEffortAgent();
      const { sessionId, workerId } = await createQuickSession(manager, agent.id, 'opus-x');
      const onSessionUpdated = mock((_session: Session) => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });
      const save = sessionRepository.save.bind(sessionRepository);
      sessionRepository.save = async () => {
        throw new Error('disk full');
      };

      await expect(
        manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-y', reasoningEffort: 'high' }),
      ).rejects.toThrow('disk full');

      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      const published = agentWorkerOf(onSessionUpdated.mock.calls[0]![0]);
      for (const current of [published, agentWorkerOf(manager.getSession(sessionId)!)]) {
        expect(current.model).toBe('opus-x');
        expect(current).not.toHaveProperty('reasoningEffort');
      }

      sessionRepository.save = save;
      await manager.renameWorker(sessionId, workerId, 'Renamed');
      expect(await persistedWorker(sessionId, workerId)).toMatchObject({ model: 'opus-x', reasoningEffort: null });
    });

    it.each([
      { restartedAs: 'the same agent', differentAgent: false, expected: 'opus-x' },
      { restartedAs: 'a different agent', differentAgent: true, expected: null },
    ])('leaves no refused value on a worker restarted as $restartedAs during the failed save', async (row) => {
      const manager = await createManager();
      const other = await registerEffortAgent();
      const { sessionId, workerId } = await createQuickSession(manager, CLAUDE_CODE_AGENT_ID, 'opus-x');
      const onSessionUpdated = mock((_session: Session) => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });
      const held = holdNextSave();
      const write = manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-y' });

      await manager.restartAgentWorker(sessionId, workerId, 'fresh', row.differentAgent ? other.id : undefined);
      held.fail();
      await expect(write).rejects.toThrow('disk full');

      expect(agentWorkerOf(manager.getSession(sessionId)!).model ?? null).toBe(row.expected);
      expect((await persistedWorker(sessionId, workerId)).model).toBe(row.expected);
      expect(agentWorkerOf(onSessionUpdated.mock.calls.at(-1)![0]).model ?? null).toBe(row.expected);
    });

    it('refuses a write while the session is pausing and leaves the stored row alone', async () => {
      const manager = await createManager();
      const session = await createWorktreeSession(manager);
      const workerId = agentWorkerOf(session).id;
      const onSessionUpdated = mock((_session: Session) => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });
      const held = holdNextSave();
      const pause = manager.pauseSession(session.id, 'user');
      await held.entered;
      expect(manager.isPausing(session.id)).toBe(true);

      await expect(
        manager.setTerminalAgentParameters(session.id, workerId, { model: 'opus-x' }),
      ).rejects.toBeInstanceOf(SessionPausingError);

      expect(agentWorkerOf(manager.getSession(session.id)!)).not.toHaveProperty('model');
      expect((await persistedWorker(session.id, workerId)).model).toBeNull();
      // The pause's managed stop may broadcast; nothing carries the refused model.
      expect(JSON.stringify(onSessionUpdated.mock.calls)).not.toContain('opus-x');
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
      manager.releaseSessionLifecycleLock(session.id);
      held.release();
      await pause;
    });

    it('refuses a plain terminal worker, an embedded-agent worker and an unknown id', async () => {
      const manager = await createManager();
      const { sessionId } = await createQuickSession(manager);
      const terminal = await manager.createWorker(sessionId, { type: 'terminal' });
      const gitDiff = manager.getSession(sessionId)!.workers.find((w) => w.type === 'git-diff')!;

      for (const workerId of [terminal!.id, gitDiff.id, 'unknown']) {
        expect(await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'x' })).toBeNull();
      }
      expect(await manager.setTerminalAgentParameters('unknown', 'unknown', { model: 'x' })).toBeNull();
    });

    it('persists nothing and broadcasts nothing when validation refuses', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      // The builtin Claude Code agent has no effort placeholder.
      await expect(
        manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x', reasoningEffort: 'high' }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        manager.setTerminalAgentParameters(sessionId, workerId, { contextWindowTokens: 1000 }),
      ).rejects.toThrow('contextWindowTokens');

      expect((await persistedWorker(sessionId, workerId)).model).toBeNull();
      expect(agentWorkerOf(manager.getSession(sessionId)!)).not.toHaveProperty('model');
      expect(onSessionUpdated).not.toHaveBeenCalled();
    });

    it('refuses a value the continueTemplate would drop, naming that template', async () => {
      const manager = await createManager();
      const agent = await agentManager.registerAgent({
        name: 'No Continue Model',
        commandTemplate: 'x-agent {{model:+--model}}{{prompt}}',
        continueTemplate: 'x-agent -c',
      });
      const { sessionId, workerId } = await createQuickSession(manager, agent.id);

      await expect(
        manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' }),
      ).rejects.toThrow('continueTemplate');
    });
  });

  describe('the session lifecycle lock', () => {
    it('refuses with the conversion conflict while the lock is held, and accepts after release', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });
      expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);

      const refused = await manager
        .setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(SessionConversionConflictError);
      expect((refused as Error).message).toContain('a resume, conversion or deletion is in progress');
      expect((await persistedWorker(sessionId, workerId)).model).toBeNull();
      expect(onSessionUpdated).not.toHaveBeenCalled();

      manager.releaseSessionLifecycleLock(sessionId);
      expect(await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' })).toMatchObject({
        model: 'opus-x',
      });
    });

    it('holds the lock during the save and frees it afterwards, on success and on refusal', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      const save = sessionRepository.save.bind(sessionRepository);
      let lockedDuringSave: boolean | undefined;
      sessionRepository.save = async (...args) => {
        lockedDuringSave = !manager.acquireSessionLifecycleLock(sessionId);
        await save(...args);
      };

      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });
      expect(lockedDuringSave).toBe(true);
      expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
      manager.releaseSessionLifecycleLock(sessionId);

      await expect(
        manager.setTerminalAgentParameters(sessionId, workerId, { reasoningEffort: 'high' }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
    });

    it('accepts the change while a conversion prepare is open without the lock', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      manager.setConversionPrepare({
        read: () => ({ startedAt: '2026-01-01T00:00:00.000Z', workerId, wakeupCount: 0, runProcessCount: 0, ready: false }),
        forget: () => {},
        recipient: () => workerId,
        workerEnded: () => {},
      });

      expect(await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' })).toMatchObject({
        model: 'opus-x',
      });
    });
  });

  describe('the next spawn', () => {
    it('passes the changed model when the worker restarts with the same agent', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager);
      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });

      await manager.restartAgentWorker(sessionId, workerId, 'continue');

      expect(lastSpawnCommand()).toContain("--model 'opus-x'");
    });

    it('passes no model flag after the override is cleared', async () => {
      const manager = await createManager();
      const { sessionId, workerId } = await createQuickSession(manager, CLAUDE_CODE_AGENT_ID, 'opus-x');
      expect(lastSpawnCommand()).toContain("--model 'opus-x'");
      await manager.setTerminalAgentParameters(sessionId, workerId, { model: null });

      await manager.restartAgentWorker(sessionId, workerId, 'continue');

      expect(lastSpawnCommand()).not.toContain('--model');
    });

    it('passes the changed model after a pause and resume, and reports it while paused', async () => {
      const manager = await createManager();
      const session = await createWorktreeSession(manager);
      const workerId = agentWorkerOf(session).id;
      await manager.setTerminalAgentParameters(session.id, workerId, { model: 'opus-x' });
      await manager.pauseSession(session.id, 'user');

      const paused = (await manager.getAllPausedSessions()).find((s) => s.id === session.id)!;
      expect(agentWorkerOf(paused).model).toBe('opus-x');

      const spawns = ptyFactory.spawn.mock.calls.length;
      await manager.resumeSession(session.id);

      expect(ptyFactory.spawn.mock.calls.length).toBeGreaterThan(spawns);
      expect(lastSpawnCommand()).toContain("--model 'opus-x'");
    });

    it('passes the changed model when a new server restores the worker from the persisted row', async () => {
      const before = await createManager();
      const { sessionId, workerId } = await createQuickSession(before);
      await before.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });
      mockProcess.markDead(process.pid);

      // Counted before the new manager: its startup may already respawn the worker.
      const spawns = ptyFactory.spawn.mock.calls.length;
      const after = await createManager();
      expect((await after.restoreWorker(sessionId, workerId)).success).toBe(true);

      expect(ptyFactory.spawn.mock.calls.length).toBeGreaterThan(spawns);
      expect(lastSpawnCommand()).toContain("--model 'opus-x'");
    });

    /** Start a restart and stop it inside the new worker's activation. */
    async function restartHeldInActivation(differentAgent: boolean) {
      let holding = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const manager = await createManager(async () => {
        if (!holding) return;
        entered.resolve();
        await release.promise;
      });
      const agent = await registerEffortAgent();
      const { sessionId, workerId } = await createQuickSession(manager);
      holding = true;
      const restart = manager.restartAgentWorker(sessionId, workerId, 'fresh', differentAgent ? agent.id : undefined);
      await entered.promise;
      const finish = () => {
        release.resolve();
        return restart;
      };
      return { manager, sessionId, workerId, finish };
    }

    it('keeps a value written while the restart activation is pending', async () => {
      const { manager, sessionId, workerId, finish } = await restartHeldInActivation(false);

      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });
      const restarted = await finish();

      expect(restarted).toMatchObject({ model: 'opus-x' });
      expect(agentWorkerOf(manager.getSession(sessionId)!).model).toBe('opus-x');
      expect((await persistedWorker(sessionId, workerId)).model).toBe('opus-x');
    });

    it('does not carry a value written during a restart to a different agent', async () => {
      const { manager, sessionId, workerId, finish } = await restartHeldInActivation(true);

      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });
      const restarted = await finish();

      expect(restarted).not.toHaveProperty('model');
      expect((await persistedWorker(sessionId, workerId)).model).toBeNull();
    });

    it('drops the override when the worker restarts with a different agent', async () => {
      const manager = await createManager();
      const agent = await registerEffortAgent();
      const { sessionId, workerId } = await createQuickSession(manager);
      await manager.setTerminalAgentParameters(sessionId, workerId, { model: 'opus-x' });

      const restarted = await manager.restartAgentWorker(sessionId, workerId, 'fresh', agent.id);

      expect(restarted).not.toHaveProperty('model');
      expect((await persistedWorker(sessionId, workerId)).model).toBeNull();
      expect(lastSpawnCommand()).not.toContain('--model');
    });
  });
});
