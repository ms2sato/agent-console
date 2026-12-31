/**
 * Topic-split test for `SessionManager`: the conversation a terminal agent is in
 * is asked before its terminal is stopped, and adopted as the worker's stored id.
 * Uses the SQLite session repository, because the stored id is under test.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { rootLogger } from '../../lib/logger.js';
import { resolveSpawnUsername } from '../resolve-spawn-username.js';
import {
  SessionOwnershipConversionService,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import { ConversationCarryOverError } from '../conversation-carry-over.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import type { InternalAgentWorker } from '../worker-types.js';
import type { SessionManager } from '../session-manager.js';
import type {
  AskCurrentConversation,
  CurrentConversation,
  CurrentConversationQuestion,
} from '../agents/current-conversation.js';

const TEST_CONFIG_DIR = '/test/config';
const LIVE_ID = 'live-conversation';
const known = (id: string): CurrentConversation => ({ kind: 'known', id, process: '4321:777' });
const ptyFactory = createMockPtyFactory(60000);
let importCounter = 0;

describe('SessionManager: the current conversation is asked before a stop', () => {
  let agentManager: AgentManager;
  let sessionRepository: SqliteSessionRepository;
  let jobQueue: JobQueue;
  let asked: CurrentConversationQuestion[];
  /** How the next questions are answered. */
  let answer: AskCurrentConversation;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    asked = [];
    answer = async () => known(LIVE_ID);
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

  async function setup(askImpl?: AskCurrentConversation, createdBy?: string, currentConversationTimeoutMs?: number) {
    const module = (await import(`../session-manager.js?v=current-conversation-${++importCounter}`)) as typeof import('../session-manager.js');
    const manager = await module.SessionManager.create({
      sessionRepository,
      db: getDatabase(),
      jobQueue,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      assertSpawnCwdFn: async () => {},
      runAsUserImpl: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false }),
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      sweepOrphanProcessesImpl: async () => ({
        killedCount: 0,
        raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
      }),
      currentConversationTimeoutMs,
      askCurrentConversation: async (question) => {
        asked.push(question);
        return (askImpl ?? answer)(question);
      },
    });
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: CLAUDE_CODE_AGENT_ID,
    }, createdBy ? { createdBy } : undefined);
    const sessionId = session.id;
    const workerId = session.workers.find((w) => w.type === 'agent')!.id;
    await settled(manager, sessionId);
    const worker = agentWorker(manager, sessionId, workerId);
    return { manager, sessionId, workerId, worker, storedId: worker.sdkSessionId! };
  }

  type Manager = SessionManager;

  async function settled(manager: Manager, sessionId: string) {
    while (manager.hasSessionSaveEntry(sessionId)) await Bun.sleep(1);
  }

  const agentWorker = (manager: Manager, sessionId: string, workerId: string) =>
    manager['sessions'].get(sessionId)!.workers.get(workerId) as InternalAgentWorker & { claudeConfigDir?: string };

  async function savedId(sessionId: string, workerId: string) {
    const row = await sessionRepository.findById(sessionId);
    const worker = row!.workers.find((w) => w.id === workerId)!;
    return worker.type === 'agent' ? worker.sdkSessionId : undefined;
  }

  const typedInto = (pty: MockPty) => pty.writtenData.join('');

  async function until(condition: () => boolean) {
    for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
    expect(condition()).toBe(true);
  }

  describe('pause', () => {
    it('adopts a different id before the terminal is stopped, saves it, and the resume continues it', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      const ptyPid = worker.pty!.pid;
      let pausingWhenAsked = false;
      answer = async () => {
        pausingWhenAsked = manager.isPausing(sessionId);
        return known(LIVE_ID);
      };
      const idsAtKill: Array<string | null> = [];
      const workerManager = manager['workerManager'];
      const kill = workerManager.killWorker.bind(workerManager);
      spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
        if (target.type === 'agent') idsAtKill.push(target.sdkSessionId);
        await kill(target, id);
      });

      await manager.pauseSession(sessionId);

      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        agentId: CLAUDE_CODE_AGENT_ID,
        sessionId,
        username: await resolveSpawnUsername(undefined, null),
        cwd: '/test/path',
        ptyPid,
      });
      expect(asked[0]!.worker).toBe(worker);
      expect(pausingWhenAsked).toBe(true);
      expect(idsAtKill).toEqual([LIVE_ID]);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);

      const spawned = ptyFactory.instances.length;
      await manager.resumeSession(sessionId);
      await settled(manager, sessionId);
      expect(typedInto(ptyFactory.instances[spawned]!)).toContain(`--resume '${LIVE_ID}'`);
      expect(asked).toHaveLength(1);
    });

    it.each(['unsupported', 'no-record', 'unreadable', 'elsewhere', 'refused'] as const)(
      'keeps the stored id on unknown (%s), reporting at most one line without the detail',
      async (reason) => {
        const { manager, sessionId, workerId, storedId } = await setup();
        answer = async () => ({ kind: 'unknown', reason, detail: '/home/alice/private' });
        const info = spyOn(rootLogger, 'info');
        try {
          await manager.pauseSession(sessionId);

          expect(asked).toHaveLength(1);
          expect(await savedId(sessionId, workerId)).toBe(storedId);
          const lines = info.mock.calls.map((call) => call[0] as object).filter((fields): boolean => 'reason' in fields);
          // An agent that cannot be asked is the ordinary case and is not reported.
          expect(lines).toEqual(reason === 'unsupported' ? [] : [{ sessionId, workerId, reason }]);
        } finally {
          info.mockRestore();
        }
      },
    );

    it('never writes over the fresh-start marker', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;

      await manager.pauseSession(sessionId);

      expect(await savedId(sessionId, workerId)).toBe(FRESH_START_SDK_SESSION_ID);
      expect(worker.sdkSessionId).toBe(FRESH_START_SDK_SESSION_ID);
      // Positive control: without the marker the same pause asks and adopts.
      await manager.resumeSession(sessionId);
      await settled(manager, sessionId);
      agentWorker(manager, sessionId, workerId).sdkSessionId = 'stored-again';
      await manager.pauseSession(sessionId);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    });

    it('writes nothing when the worker was replaced between question and answer', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup();
      const replacement = { ...worker };
      answer = async () => {
        manager['sessions'].get(sessionId)!.workers.set(workerId, replacement);
        return known(LIVE_ID);
      };

      await manager.pauseSession(sessionId);

      expect(asked).toHaveLength(1);
      expect(worker.sdkSessionId).toBe(storedId);
      expect(replacement.sdkSessionId).toBe(storedId);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });

    it('writes nothing when the terminal was replaced between question and answer', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup();
      answer = async () => {
        // Another object that still drives the same mock, so that the stop completes.
        worker.pty = Object.create(worker.pty!) as MockPty;
        return known(LIVE_ID);
      };

      await manager.pauseSession(sessionId);

      expect(asked).toHaveLength(1);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });

    it('asks every agent worker that has a terminal, all before any is stopped', async () => {
      const { manager, sessionId, workerId } = await setup();
      const second = (await manager.createWorker(sessionId, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Second' }))!;
      await manager.createWorker(sessionId, { type: 'terminal', name: 'Shell' });
      await settled(manager, sessionId);
      const held = Promise.withResolvers<CurrentConversation>();
      answer = () => held.promise;
      const kill = spyOn(manager['workerManager'], 'killWorker');

      const pause = manager.pauseSession(sessionId);
      await until(() => asked.length === 2);
      expect(kill).not.toHaveBeenCalled();
      held.resolve(known(LIVE_ID));
      await pause;

      expect(asked).toHaveLength(2);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
      expect(await savedId(sessionId, second.id)).toBe(LIVE_ID);
    });

    it('does not ask an agent worker without a terminal', async () => {
      const { manager, sessionId } = await setup();
      await manager.createWorker(sessionId, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Second' });
      await settled(manager, sessionId);
      await ptyFactory.instances.at(-1)!.simulateExit(0);
      await settled(manager, sessionId);
      asked = [];

      await manager.pauseSession(sessionId);

      expect(asked).toHaveLength(1);
    });

    it('completes and keeps the stored id when the reader is slower than its bound', async () => {
      const { createCurrentConversationReader } = await import('../agents/current-conversation.js');
      const reader = createCurrentConversationReader({
        // A shell that never reaches its sentinel and leaves when hung up.
        spawnPty: () => {
          const pty = new MockPty(1);
          pty.kill = () => queueMicrotask(() => void pty.simulateExit(0));
          return pty;
        },
        runAsUserImpl: () => new Promise<never>(() => {}),
        timeoutMs: 50,
      });
      const { manager, sessionId, workerId, storedId } = await setup(reader);

      expect((await manager.pauseSession(sessionId)).paused).toBe(true);

      expect(asked).toHaveLength(1);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });
  });

  describe('the time bound', () => {
    const never = () => new Promise<never>(() => {});

    it('covers the lookups that build the question: the pause completes and keeps the stored id', async () => {
      const { manager, sessionId, workerId, storedId } = await setup(undefined, undefined, 20);
      spyOn(manager, 'getWorkerRepositoryEnvVars').mockImplementation(never);
      const info = spyOn(rootLogger, 'info');
      try {
        expect((await manager.pauseSession(sessionId)).paused).toBe(true);

        const lines = info.mock.calls.map((call) => call[0] as object).filter((fields): boolean => 'reason' in fields);
        expect(lines).toEqual([{ sessionId, workerId, reason: 'unreadable' }]);
      } finally {
        info.mockRestore();
      }
      expect(asked).toHaveLength(0);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });

    it('writes nothing for an answer that comes after it', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup(undefined, undefined, 20);
      const lookup = Promise.withResolvers<Record<string, string>>();
      spyOn(manager, 'getWorkerRepositoryEnvVars').mockImplementationOnce(() => lookup.promise);
      let idWhenStopped: string | null = null;
      const workerManager = manager['workerManager'];
      const kill = workerManager.killWorker.bind(workerManager);
      spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
        // Let the late answer arrive while the worker and its terminal are still the asked ones.
        lookup.resolve({});
        await until(() => asked.length === 1);
        await Bun.sleep(0);
        idWhenStopped = worker.sdkSessionId;
        await kill(target, id);
      });

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(idWhenStopped as string | null).toBe(storedId);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });
  });

  it('asks before clients are told that the session is paused', async () => {
    const { manager, sessionId } = await setup();
    const events: string[] = [];
    answer = async () => {
      events.push('asked');
      return known(LIVE_ID);
    };
    manager.setWebSocketCallbacks({
      notifySessionPaused: () => events.push('told'),
      stopWorkerWatching: () => {},
      broadcastToApp: () => {},
    } as unknown as Parameters<SessionManager['setWebSocketCallbacks']>[0]);

    await manager.pauseSession(sessionId);

    expect(events).toEqual(['asked', 'told']);
  });

  describe('restart', () => {
    it('asks before the old terminal is stopped, and the new worker continues the adopted id', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      let killedWhenAsked: boolean | undefined;
      const oldPty = worker.pty as MockPty;
      answer = async () => {
        killedWhenAsked = oldPty.killed;
        return known(LIVE_ID);
      };

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(asked).toHaveLength(1);
      expect(killedWhenAsked).toBe(false);
      expect(agentWorker(manager, sessionId, workerId).sdkSessionId).toBe(LIVE_ID);
      expect(typedInto(ptyFactory.instances.at(-1)!)).toContain(`--resume '${LIVE_ID}'`);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    });

    it('saves nothing extra when the answer is the stored id', async () => {
      const { manager, sessionId, workerId, storedId } = await setup();
      const save = spyOn(sessionRepository, 'save');
      answer = async () => ({ kind: 'unknown', reason: 'no-record' });
      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);
      const savesOfARestart = save.mock.calls.length;
      save.mockClear();
      answer = async () => known(storedId);

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(asked).toHaveLength(2);
      expect(save.mock.calls).toHaveLength(savesOfARestart);
    });

    it.each(['isPausing', 'isDeleting'] as const)(
      'writes nothing when the session turned %s between question and answer',
      async (guard) => {
        const { manager, sessionId, workerId, worker, storedId } = await setup();
        let restore = () => {};
        answer = async () => {
          const spy = spyOn(manager, guard).mockReturnValue(true);
          restore = () => spy.mockRestore();
          return known(LIVE_ID);
        };
        // The stop comes after the answer was applied; what follows it must see the session as usual.
        const workerManager = manager['workerManager'];
        const kill = workerManager.killWorker.bind(workerManager);
        spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
          restore();
          await kill(target, id);
        });
        try {
          await manager.restartAgentWorker(sessionId, workerId, 'continue');
          await settled(manager, sessionId);
        } finally {
          restore();
        }

        expect(asked).toHaveLength(1);
        expect(worker.sdkSessionId).toBe(storedId);
        expect(await savedId(sessionId, workerId)).toBe(storedId);
      },
    );

    it('asks nothing for a new conversation or another agent', async () => {
      const { manager, sessionId, workerId } = await setup();
      const other = await agentManager.registerAgent({
        name: 'Other Agent',
        commandTemplate: 'other-agent {{prompt}}',
        continueTemplate: 'other-agent -c',
      });
      // Positive control: a continuing restart asks.
      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);
      expect(asked).toHaveLength(1);

      await manager.restartAgentWorker(sessionId, workerId, 'fresh');
      await settled(manager, sessionId);
      await manager.restartAgentWorker(sessionId, workerId, 'continue', other.id);
      await settled(manager, sessionId);

      expect(asked).toHaveLength(1);
    });
  });

  describe('an ownership conversion', () => {
    async function convertible(overrides: (manager: Manager) => Partial<SessionOwnershipConversionDeps>) {
      const db = getDatabase();
      const ts = new Date().toISOString();
      for (const id of ['user-prev', 'user-shared']) {
        await db
          .insertInto('users')
          .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: ts, updated_at: ts })
          .execute();
      }
      await db.insertInto('shared_accounts').values({ user_id: 'user-shared', created_by: null }).execute();
      await db
        .insertInto('repositories')
        .values({ id: 'repo-1', name: 'test-repo', path: '/test/repo', shared_account_user_id: 'user-shared' })
        .execute();
const { manager, sessionId } = await setup(undefined, 'user-prev');

      const conversion = new SessionOwnershipConversionService({
        db,
        getAuthMode: () => 'multi-user',
        sharedAccountRegistry: {
          isSharedUserId: (id) => id === 'user-shared',
          getEntry: (id) => (id === 'user-shared' ? { username: 'shared-acct', resolvable: true } : undefined),
        },
        getBoundSharedAccountUserId: async () => 'user-shared',
        findSession: async () => ({
          id: sessionId,
          type: 'worktree',
          createdBy: 'user-prev',
          repositoryId: 'repo-1',
          locationPath: '/test/path',
        }),
        isSessionLive: (id) => manager.getSession(id) !== undefined,
        pauseSession: (id, options) => manager.pauseSession(id, undefined, options),
        resumeSession: (id) => manager.resumeSessionAsConversionContinuation(id),
        acquireLifecycleLock: (id) => manager.acquireSessionLifecycleLock(id),
        releaseLifecycleLock: (id) => manager.releaseSessionLifecycleLock(id),
        publishPausedSession: async () => {},
        resolveUsername: async () => 'previous-owner',
        carryOverConversations: async () => {
          throw new ConversationCarryOverError('nope');
        },
        resolveClaudeDirectories: async () => ({}),
        refuseUnresolvableConversations: async () => {},
        findUncarriableReason: () => null,
        getAgentPtyPid: () => null,
        readLiveConversations: async () => new Map(),
        confirmLiveConversations: async () => {},
        countLiveProcesses: () => 0,
        queueAgentMessage: () => ({ stored: Promise.resolve(), discard: async () => {} }),
        preparedWorkerId: () => null,
        endPrepare: () => {},
        markPrepareEnding: () => {},
        conditionalWakeups: { listWakeups: () => [], deleteWakeupsBySession: async () => 0 },
        bootstrapSafeDirectory: async () => ({ added: false }),
        removeSafeDirectory: async () => {},
        ...overrides(manager),
      });

      const pause = spyOn(manager, 'pauseSession');
      return { manager, sessionId, pause, convert: () => conversion.convert(sessionId, { id: 'user-prev', username: 'alice' }) };
    }

    it('asks nothing at its pause', async () => {
      const { pause, convert } = await convertible(() => ({}));

      await expect(convert()).rejects.toThrow('nope');

      expect(pause).toHaveBeenCalledTimes(1);
      expect(asked).toHaveLength(0);
    });

    it('asks nothing at the pause of its rollback either', async () => {
      let resumes = 0;
      const { pause, convert } = await convertible((manager) => ({
        carryOverConversations: async () => ({ sdkSessionIds: new Map(), remove: async () => {}, keep: async () => {} }),
        // The first resume starts the session and then reports that it did not, so the rollback pauses it.
        resumeSession: async (id) => {
          const resumed = await manager.resumeSessionAsConversionContinuation(id);
          return ++resumes === 1 ? null : resumed;
        },
      }));

      expect((await convert()).outcome).toBe('rolled-back');

      expect(pause).toHaveBeenCalledTimes(2);
      expect(asked).toHaveLength(0);
    });
  });

  it('asks nothing at start, resume or server shutdown', async () => {
    const { manager, sessionId } = await setup();
    expect(asked).toHaveLength(0);
    await manager.pauseSession(sessionId);
    expect(asked).toHaveLength(1);
    await manager.resumeSession(sessionId);
    await settled(manager, sessionId);

    manager.dispose();
    await Bun.sleep(20);

    expect(asked).toHaveLength(1);
  });

  it('drops the kept configuration directory when the worker is activated again', async () => {
    const { manager, sessionId, workerId, worker } = await setup();
    worker.claudeConfigDir = '/home/testuser/.claude';
    await (worker.pty as MockPty).simulateExit(0);
    await settled(manager, sessionId);

    expect(await manager.restoreWorker(sessionId, workerId)).toMatchObject({ success: true });
    await settled(manager, sessionId);

    expect(agentWorker(manager, sessionId, workerId)).toBe(worker);
    expect(worker.claudeConfigDir).toBeUndefined();
  });
});
