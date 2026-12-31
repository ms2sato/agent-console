/**
 * When a terminal agent counts as having replied to a prepare message
 * (docs/design/shared-orchestrator-session.md, "Preparing"), driven through the
 * production chain: the real `ConversionPrepareService` and state, a real
 * `SessionManager` whose PTY output handler calls the per-worker output hook,
 * its activity detector and global activity callback, and the delayed Enter of
 * `writePtyNotification`. The PTY and the clock are fakes.
 *
 * With terminal workers judged by state-change events instead (going active
 * and then idle), every test here fails except the two that expect no reply,
 * with no output and with output only before the Enter, and the one that
 * expects no listener after a cancel.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from 'bun:test';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { createTestSessionRepository } from '../../__tests__/utils/test-session-repository.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JobQueue } from '../../jobs/index.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SessionManager } from '../session-manager.js';
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import { ConversionPrepareService } from '../conversion-prepare-service.js';
import { TERMINAL_REPLY_QUIET_MS } from '../terminal-reply-watch.js';
import { NOTIFICATION_ENTER_DEFAULTS } from '../pause-disposition.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

const TEST_CONFIG_DIR = '/test/config';
const CALLER = { id: 'test-user-id', username: 'testuser' };
/** The delay before `writePtyNotification` writes the Enter. */
const ENTER_DELAY_MS = 150;
const QUIET = TERMINAL_REPLY_QUIET_MS;

let jobQueue: JobQueue;
const ptyFactory = createMockPtyFactory(20000);

describe('a terminal agent worker replying to the prepare message', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    jobQueue = new JobQueue(getDatabase());
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
  });

  async function setup() {
    const manager = await SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository: await createTestSessionRepository(),
      userMode: new SingleUserMode(ptyFactory.provider, { ...CALLER, homeDir: '/home/testuser' }),
      pathExists: async () => true,
      jobQueue,
      agentManager: await AgentManager.create(new SqliteAgentRepository(getDatabase())),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      sweepOrphanProcessesImpl: async () => ({
        killedCount: 0,
        raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
      }),
    });
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature-branch',
      agentId: 'claude-code',
    });
    const sessionId = session.id;
    const workerId = session.workers.find((w) => w.type === 'agent')!.id;
    const worker = manager.getWorker(sessionId, workerId)!;
    if (worker.type !== 'agent') throw new Error('expected an agent worker');
    const pty = ptyFactory.instances.at(-1)!;

    const state = new ConversionPrepareState({
      countWakeups: () => 0,
      countProcesses: () => 0,
      broadcastSession: async () => {},
      isEmbeddedWorkerServing: () => true,
      findTerminalWorker: (sid, wid) => {
        const found = manager.getWorker(sid, wid);
        return found?.type === 'agent' ? found : null;
      },
    });
    manager.setConversionPrepare(state);
    manager.setGlobalActivityCallback((sid, wid, activity) => state.onActivity(sid, wid, activity));
    const service = new ConversionPrepareService({
      state,
      conversion: {
        checkPreparable: async () => ({ recipientWorkerId: workerId }),
        authorizeOwner: async () => ({ id: sessionId, type: 'worktree', locationPath: '/test/path' }),
      },
      isSessionLive: () => true,
      holds: { storesNotifications: () => false },
      acquireLifecycleLock: (id) => manager.acquireSessionLifecycleLock(id, 'prepare'),
      releaseLifecycleLock: (id) => manager.releaseSessionLifecycleLock(id),
      sendAgentMessage: (sid, wid, content, { onHandOff, onSubmitted }) => {
        const deliver = async (): Promise<void> => {
          onHandOff?.();
          const result = await manager.deliverWorkerNotification(
            sid,
            wid,
            {
              kind: 'internal-message',
              tag: 'internal:message',
              fields: { source: 'system', from: 'session-conversion', summary: content, path: '/m' },
              intent: 'triage',
            },
            { onSubmitted },
          );
          if (!result.ok) throw new Error(result.error);
        };
        return { stored: deliver(), discard: async () => {} };
      },
    });

    jest.useFakeTimers();
    return {
      manager,
      state,
      service,
      sessionId,
      workerId,
      pty,
      waiters: worker.postInjectionOutputWaiters,
      ready: () => state.read(sessionId)?.ready,
      /** Ask to prepare, and let the Enter be written. */
      async prepare(): Promise<void> {
        await service.prepare(sessionId, CALLER);
        jest.advanceTimersByTime(ENTER_DELAY_MS);
        expect(pty.writtenData.at(-1)).toBe('\r');
      },
    };
  }

  const advance = (ms: number) => jest.advanceTimersByTime(ms);

  it('is ready after output and then the quiet time, not before', async () => {
    const { pty, prepare, ready } = await setup();
    await prepare();

    pty.simulateData('Nothing was stopped or deleted.');
    advance(QUIET - 1);
    expect(ready()).toBe(false);
    advance(1);

    expect(ready()).toBe(true);
    // Sticky.
    pty.simulateData('more');
    expect(ready()).toBe(true);
  });

  it('is never ready with no output after the Enter', async () => {
    const { prepare, ready } = await setup();
    await prepare();

    advance(20 * QUIET);

    expect(ready()).toBe(false);
  });

  it('does not count output from before the Enter', async () => {
    const { service, pty, sessionId, ready } = await setup();
    await service.prepare(sessionId, CALLER);
    advance(ENTER_DELAY_MS - 1);
    pty.simulateData('echo of the typed message');

    advance(1 + 20 * QUIET);

    expect(pty.writtenData.at(-1)).toBe('\r');
    expect(ready()).toBe(false);
  });

  it('starts the quiet time again on further output', async () => {
    const { pty, prepare, ready } = await setup();
    await prepare();

    pty.simulateData('working');
    advance(QUIET - 500);
    pty.simulateData('still working');
    advance(QUIET - 1);
    expect(ready()).toBe(false);
    advance(1);

    expect(ready()).toBe(true);
  });

  it('is not ready while the detector says asking, and is after a later reply', async () => {
    const { manager, pty, sessionId, workerId, prepare, ready } = await setup();
    await prepare();

    pty.simulateData('Do you want to proceed?');
    advance(QUIET);
    expect(manager.getWorkerActivityState(sessionId, workerId)).toBe('asking');
    expect(ready()).toBe(false);

    manager.writeWorkerInput(sessionId, workerId, '\r');
    expect(manager.getWorkerActivityState(sessionId, workerId)).toBe('idle');
    // Still nothing until there is output again.
    advance(QUIET);
    expect(ready()).toBe(false);
    // Long enough to push the answered question out of what the detector reads
    pty.simulateData('Ready for the conversion. '.repeat(30));
    advance(QUIET);

    expect(ready()).toBe(true);
  });

  // Known cost: the detector keeps its buffer on Enter, so a short output after
  // an answer still has the old question in view and reads as asking again
  it('is not ready after only a short output following an answered question', async () => {
    const { manager, pty, sessionId, workerId, prepare, ready } = await setup();
    await prepare();
    pty.simulateData('Do you want to proceed?');
    advance(QUIET);
    manager.writeWorkerInput(sessionId, workerId, '\r');

    pty.simulateData('Ready for the conversion.');
    advance(QUIET);

    expect(manager.getWorkerActivityState(sessionId, workerId)).toBe('asking');
    expect(ready()).toBe(false);
  });

  // The reminder itself does not clear what the detector reads: the recovery is the output that follows it
  it('a reminder after a short answered question recovers once enough output has followed the question', async () => {
    const { manager, service, pty, sessionId, workerId, prepare, ready } = await setup();
    await prepare();
    pty.simulateData('Do you want to proceed?');
    advance(QUIET);
    manager.writeWorkerInput(sessionId, workerId, '\r');
    pty.simulateData('Ready for the conversion.');
    advance(QUIET);
    expect(ready()).toBe(false);

    await service.remind(sessionId, CALLER);
    advance(ENTER_DELAY_MS);
    pty.simulateData('Ready for the conversion. '.repeat(30));
    advance(QUIET);

    expect(manager.getWorkerActivityState(sessionId, workerId)).not.toBe('asking');
    expect(ready()).toBe(true);
  });

  it('a worker busy across the Enter is ready only after its output stops', async () => {
    const { service, pty, sessionId, ready } = await setup();
    pty.simulateData('busy');
    await service.prepare(sessionId, CALLER);
    // Output that never stops holds the Enter until the echo cap, so the loop runs past that and on.
    for (let elapsed = 0; elapsed < NOTIFICATION_ENTER_DEFAULTS.echoCapMs + 3 * QUIET; elapsed += 50) {
      pty.simulateData('busy');
      advance(50);
      expect(ready()).toBe(false);
    }
    expect(pty.writtenData.at(-1)).toBe('\r');

    advance(QUIET - 51);
    expect(ready()).toBe(false);
    advance(1);

    expect(ready()).toBe(true);
  });

  it('a reminder before ready, then output and the quiet time, makes it ready', async () => {
    const { service, pty, sessionId, prepare, ready } = await setup();
    await prepare();
    advance(10 * QUIET);
    expect(ready()).toBe(false);

    await service.remind(sessionId, CALLER);
    advance(ENTER_DELAY_MS);
    pty.simulateData('Ready for the conversion.');
    advance(QUIET);

    expect(ready()).toBe(true);
  });

  describe('the output listener is removed', () => {
    it('when the worker is ready', async () => {
      const { pty, waiters, prepare } = await setup();
      await prepare();
      expect(waiters.size).toBe(1);

      pty.simulateData('done');
      advance(QUIET);

      expect(waiters.size).toBe(0);
    });

    it('on cancel', async () => {
      const { service, sessionId, waiters, prepare } = await setup();
      await prepare();
      expect(waiters.size).toBe(1);

      await service.cancel(sessionId, CALLER);
      // The cancel types a notice of its own, which waits on the output until its Enter.
      advance(ENTER_DELAY_MS);

      expect(waiters.size).toBe(0);
    });

    it('when a conversion past the pause ends the prepare', async () => {
      const { state, sessionId, waiters, prepare } = await setup();
      await prepare();
      expect(waiters.size).toBe(1);

      state.remove(sessionId);

      expect(waiters.size).toBe(0);
    });

    it('when the session is deleted', async () => {
      const { manager, sessionId, waiters, prepare, ready } = await setup();
      await prepare();
      expect(waiters.size).toBe(1);
      jest.useRealTimers();

      expect(await manager.deleteSession(sessionId)).toBe(true);

      expect(waiters.size).toBe(0);
      expect(ready()).toBeUndefined();
    });

    it('when the worker exits, and it is not ready for that', async () => {
      const { pty, waiters, prepare, ready } = await setup();
      await prepare();
      expect(waiters.size).toBe(1);
      pty.simulateData('working');

      await pty.simulateExit(1);
      advance(20 * QUIET);

      expect(waiters.size).toBe(0);
      expect(ready()).toBe(false);
    });

    it('is not added when the Enter comes after the prepare was cancelled', async () => {
      const { service, sessionId, waiters } = await setup();
      await service.prepare(sessionId, CALLER);
      await service.cancel(sessionId, CALLER);

      advance(ENTER_DELAY_MS);

      expect(waiters.size).toBe(0);
    });
  });
});
