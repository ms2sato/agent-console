import { describe, it, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { JOB_TYPES, sandboxSettingsFinding, type AppServerMessage, type WorktreeDeletePayload } from '@agent-console/shared';
import {
  createAppContext,
  createTestContext,
  resolveSharedAccountEnvVarWarnings,
  shutdownAppContext,
  type AppContext,
} from '../app-context.js';
import type { InternalProcessPtyNotification, PtyNotificationParams } from '../lib/pty-notification.js';
import { rootLogger } from '../lib/logger.js';
import { SessionManager } from '../services/session-manager.js';
import { InterSessionMessageService } from '../services/inter-session-message-service.js';
import { CLAUDE_CODE_AGENT_ID } from '../services/agents/claude-code.js';
import { isConfigDirProbe } from '../services/claude-config-dir.js';
import type { EnsureMemoryDirFn } from '../lib/memory-dir.js';
import type { SpawnAsUserFn, SpawnAsUserOpts } from '../services/privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from './utils/fake-spawn-as-user.js';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { SqliteEmbeddedAgentRepository } from '../repositories/sqlite-embedded-agent-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../repositories/sqlite-deferred-worker-notification-repository.js';
import type { EmbeddedAgentDefinition } from '@agent-console/shared';
import { getPtyProvider } from '../lib/pty-provider.js';
import { serverConfig } from '../lib/server-config.js';
import type { TerminalPtySpawnRequest } from '../services/user-mode.js';
import { MockPty, createMockPtyFactory, createMockPtyProvider } from './utils/mock-pty.js';
import { buildPersistedWorktreeSession } from './utils/build-test-data.js';
import type { CallerCommandContext } from '../services/caller-command-execution.js';

const insertDeferred = SqliteDeferredWorkerNotificationRepository.prototype.insert;

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitForCondition(
  cond: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitForCondition timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A persisted worker that a session resume restores without starting a PTY or any process. */
function dormantEmbeddedWorker(id: string) {
  return {
    id,
    name: id,
    type: 'embedded-agent' as const,
    embeddedAgentId: 'not-activated',
    createdAt: '2026-01-01T00:00:00.000Z',
    deliverInitialPromptOnActivation: false,
    sdkSessionId: null,
    pid: null,
    autoCompaction: true,
    model: null,
    reasoningEffort: null,
    contextWindowTokens: null,
  };
}

// Caller-command context is logged only (Issue #2333); it has no bearing on
// any assertion in this file.
const TEST_CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: 'test-session',
  isDesignatedOrchestrator: false,
  sandboxConfig: null,
  bashRules: null,
};

// These tests observe the process callbacks, so they opt out of the inline result window.
const NO_INLINE = { inlineWindowMs: 0, context: TEST_CONTEXT } as const;

describe('resolveSharedAccountEnvVarWarnings (shared-accounts Release 2 boot warnings)', () => {
  it('returns no warnings when the env var is unset, regardless of registry state', () => {
    expect(resolveSharedAccountEnvVarWarnings(undefined, true)).toEqual([]);
    expect(resolveSharedAccountEnvVarWarnings(undefined, false)).toEqual([]);
  });

  it('returns a single ignored-env-var warning when the env var is set and the registry has entries', () => {
    expect(resolveSharedAccountEnvVarWarnings('agent-console-shared', true)).toEqual([
      'AGENT_CONSOLE_SHARED_USERNAME is set but ignored since Release 2; remove it from the unit file',
    ]);
  });

  it('additionally warns that shared sessions are disabled when the env var is set but the registry is empty', () => {
    expect(resolveSharedAccountEnvVarWarnings('agent-console-shared', false)).toEqual([
      'AGENT_CONSOLE_SHARED_USERNAME is set but ignored since Release 2; remove it from the unit file',
      'no shared accounts are registered in the DB while AGENT_CONSOLE_SHARED_USERNAME is set -- shared sessions are disabled until one is registered',
    ]);
  });
});

/**
 * Exitable fake streams/exited-promise (mirrors `makeFakeSpawn` in
 * `session-manager.test.ts`'s "threads the spawnAsUserFn option through"
 * test): lets `activateAndCaptureInit` deactivate the worker afterward
 * instead of leaving a background stdout/stderr reader and the
 * exit-observer's `subprocess.exited` await pending forever; before
 * `shutdownAppContext` flushed and closed the output manager, such a
 * dangling worker was also the source of the stray-write race this
 * describe used to work around.
 */
function makeFakeSpawn(): {
  fn: SpawnAsUserFn;
  stdinWrites: string[];
  simulateExit: (code: number) => void;
} {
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
  const stdin: FakeFileSink = {
    write: (chunk: string | Uint8Array) => {
      stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      return 0;
    },
    end: () => {
      return 0;
    },
    flush: () => 0,
  };
  const subprocess: FakeSubprocess = { pid: 9997, exited, stdin, stdout, stderr, kill: () => {} };
  const fn: SpawnAsUserFn = (_opts: SpawnAsUserOpts) => toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  return { fn, stdinWrites, simulateExit };
}

describe('AppContext', () => {
  let appContext: AppContext | null = null;

  afterEach(async () => {
    if (appContext) {
      await shutdownAppContext(appContext);
      appContext = null;
    }
  });

  describe('createTestContext', () => {
    it('should create an AppContext with all required services', async () => {
      appContext = await createTestContext();

      expect(appContext.db).toBeDefined();
      expect(appContext.jobQueue).toBeDefined();
      expect(appContext.sessionRepository).toBeDefined();
      expect(appContext.sessionManager).toBeDefined();
      expect(appContext.repositoryManager).toBeDefined();
      expect(appContext.notificationManager).toBeDefined();
      expect(appContext.sharedAccountRepository).toBeDefined();
    });

    it('counts no session as declared in the bootstrap config by default', async () => {
      appContext = await createTestContext();

      expect(appContext.isManagedSession('any-session')).toBe(false);
    });

    it('gives the session manager the prepare service that reminds a worker that came back', async () => {
      const wired = spyOn(SessionManager.prototype, 'setPrepareReminder');
      try {
        appContext = await createTestContext();

        expect(wired.mock.calls).toEqual([[appContext.conversionPrepareService]]);
      } finally {
        wired.mockRestore();
      }
    });

    it('counts the idle of an embedded worker only while it has a process that is not being stopped', async () => {
      const originalHome = process.env.AGENT_CONSOLE_HOME;
      const home = path.join(os.tmpdir(), `app-context-prepare-idle-${process.pid}-${Date.now()}`);
      await mkdir(home, { recursive: true });
      process.env.AGENT_CONSOLE_HOME = home;
      try {
        const fake = makeFakeSpawn();
        const context = await createTestContext({ ptyProvider: createMockPtyProvider(), spawnAsUserFn: fake.fn });
        appContext = context;
        const definition = await context.embeddedAgentManager.createEmbeddedAgent(
          { name: 'Prepared', engine: 'openai-api', provider: { baseUrl: 'http://localhost:11434/v1', model: 'm' } },
          'test-user-id',
        );
        // The activation mints an identity for the session's owner.
        const owner = await context.userRepository.upsertByOsUid(88002, 'prepare-idle-owner', home);
        const session = await context.sessionManager.createSession({
          type: 'quick',
          locationPath: home,
          embeddedAgentId: definition.id,
        }, { createdBy: owner.id });
        const workerId = session.workers.find((w) => w.type === 'embedded-agent')!.id;
        const worker = context.sessionManager.getWorker(session.id, workerId)!;
        if (worker.type !== 'embedded-agent') throw new Error('expected an embedded worker');
        const state = context.conversionPrepareState;
        const turn = () => {
          state.handOffListener(session.id)();
          state.onActivity(session.id, workerId, 'active');
          state.onActivity(session.id, workerId, 'idle');
        };
        const freshEntry = () => {
          state.begin(session.id, workerId);
          state.publish(session.id);
        };

        freshEntry();
        turn();
        expect(state.read(session.id)?.ready).toBe(false);

        await context.sessionManager.activateEmbeddedAgentWorker(session.id, workerId);
        turn();
        expect(state.read(session.id)?.ready).toBe(true);

        freshEntry();
        const stopping = context.sessionManager.deactivateEmbeddedAgentWorker(session.id, workerId);
        expect(worker.subprocess).not.toBeNull();
        turn();
        expect(state.read(session.id)?.ready).toBe(false);
        fake.simulateExit(0);
        await stopping;
      } finally {
        if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
        else process.env.AGENT_CONSOLE_HOME = originalHome;
        await rm(home, { recursive: true, force: true });
      }
    });

    it('has a conversion hide the prepare entry it is about to end', async () => {
      appContext = await createTestContext();
      const state = appContext.conversionPrepareState;
      state.begin('session-1', 'worker-1');
      state.publish('session-1');
      // The wiring itself: a whole conversion needs a shared account and a second OS user.
      const { deps } = appContext.sessionOwnershipConversionService as unknown as {
        deps: { markPrepareEnding: (sessionId: string) => void };
      };

      deps.markPrepareEnding('session-1');

      expect(state.read('session-1')).toBeNull();
      expect(state.recipient('session-1')).toBe('worker-1');
    });

    it('has a conversion pause a session as a person does', async () => {
      appContext = await createTestContext();
      // Reads the wiring: the public conversion needs a shared account and a second OS user.
      const { deps } = appContext.sessionOwnershipConversionService as unknown as {
        deps: { pauseSession: (sessionId: string) => Promise<{ paused: boolean }> };
      };
      const pause = spyOn(appContext.sessionManager, 'pauseSession');

      await deps.pauseSession('session-1');

      expect(pause.mock.calls[0]?.slice(0, 2)).toEqual(['session-1', 'user']);
    });

    it('should use in-memory database for isolation', async () => {
      appContext = await createTestContext();

      // Verify database is usable
      const result = await appContext.db
        .selectFrom('sessions')
        .selectAll()
        .execute();

      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(0); // Fresh database
    });

    it('wires sharedAccountRepository to the same database as the rest of the context', async () => {
      appContext = await createTestContext();

      const user = await appContext.userRepository.upsertByOsUid(88001, 'shared-wiring-check', '/home/shared-wiring-check');
      await appContext.sharedAccountRepository.register(user.id, null);

      const accounts = await appContext.sharedAccountRepository.list();
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.username).toBe('shared-wiring-check');
    });

    it('wires inboundWebhookEndpointRepository to the same database as the rest of the context', async () => {
      appContext = await createTestContext();

      await appContext.db.insertInto('repositories').values({ id: 'repo-wiring', name: 'repo-wiring', path: '/tmp/repo-wiring' }).execute();
      await appContext.inboundWebhookEndpointRepository.create({
        id: 'ep-wiring',
        label: 'wiring',
        repositoryId: 'repo-wiring',
        instructionText: 'x',
        secret: 'whsec_wiring',
        now: '2026-11-07T00:00:00.000Z',
      });

      const row = await appContext.db.selectFrom('inbound_webhook_endpoints').select('id').executeTakeFirst();
      expect(row?.id).toBe('ep-wiring');
    });

    it('should allow custom sessionRepository override', async () => {
      // Create a mock session repository
      const mockRepository = {
        findAll: async () => [],
        findById: async () => null,
        findByServerPid: async () => [],
        findPaused: async () => [],
        findAllSessionRefs: async () => [],
        save: async () => {},
        saveAll: async () => {},
        delete: async () => {},
        update: async () => false,
        restorePause: async () => false,
        setPauseOrigin: async () => false,
        findSessionRefsByRepositoryId: async () => [],
      };

      appContext = await createTestContext({
        sessionRepository: mockRepository,
      });

      // Verify the mock was used
      expect(appContext.sessionRepository).toBe(mockRepository);
    });

    it('should skip job queue start when requested', async () => {
      appContext = await createTestContext({
        skipJobQueueStart: true,
      });

      // Context should still be created successfully
      expect(appContext.jobQueue).toBeDefined();
    });

    describe('default ptyProvider resolution (Issue #1886)', () => {
      function buildTerminalSpawnRequest(): TerminalPtySpawnRequest {
        return {
          type: 'terminal',
          username: os.userInfo().username,
          cwd: '/',
          additionalEnvVars: {},
          cols: 80,
          rows: 24,
        };
      }

      it('defaults the user mode\'s PTY provider to getPtyProvider(serverConfig.PTY_PROVIDER), not the legacy bunPtyProvider', async () => {
        // Resolve the SAME configured provider createTestContext() itself
        // resolves (getPtyProvider(serverConfig.PTY_PROVIDER)) rather than
        // hardcoding bunTerminalProvider -- PTY_PROVIDER=bun-pty is a
        // supported override, and hardcoding the terminal singleton would
        // make this test fail under that configuration even though the
        // production code is behaving correctly. SingleUserMode keeps its
        // ptyProvider private, so identity is observed indirectly: spy on
        // the resolved singleton's spawn() method and confirm the context's
        // default userMode construction actually dispatches through it.
        const configuredProvider = getPtyProvider(serverConfig.PTY_PROVIDER);
        const spawnSpy = spyOn(configuredProvider, 'spawn').mockReturnValue(new MockPty(99999));

        try {
          appContext = await createTestContext();
          appContext.userMode.spawnPty(buildTerminalSpawnRequest());

          // Mutation measured: on unmodified main, createTestContext's
          // default branch hardcodes `SingleUserMode.create(bunPtyProvider,
          // userRepository)` -- the legacy native-library provider, a
          // different object entirely -- so this spy is never called and
          // the assertion below fails.
          expect(spawnSpy).toHaveBeenCalledTimes(1);
        } finally {
          spawnSpy.mockRestore();
        }
      });

      it('lets overrides.ptyProvider win over the default resolution', async () => {
        const ptyFactory = createMockPtyFactory();

        appContext = await createTestContext({ ptyProvider: ptyFactory.provider });
        appContext.userMode.spawnPty(buildTerminalSpawnRequest());

        expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('shutdownAppContext', () => {
    it('should clean up all resources', async () => {
      appContext = await createTestContext();

      // Shutdown should complete without errors
      await shutdownAppContext(appContext);
      appContext = null;

      // Database should be closed (creating new one should work)
      const newContext = await createTestContext();
      expect(newContext.db).toBeDefined();
      // Clean up the new context
      await shutdownAppContext(newContext);
    });

    it('ends every held conversion message', async () => {
      const context = await createTestContext();
      const dispose = spyOn(context.sessionManager, 'disposeConversionHolds');

      await shutdownAppContext(context);

      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it('removes the output listener of a running prepare-for-conversion watch', async () => {
      const originalHome = process.env.AGENT_CONSOLE_HOME;
      // A recursive mkdir, not mkdtemp: another file in this process may have
      // switched fs to memfs, which has no temp directory yet.
      const home = path.join(os.tmpdir(), `app-context-shutdown-${process.pid}-${Date.now()}`);
      await mkdir(home, { recursive: true });
      process.env.AGENT_CONSOLE_HOME = home;
      try {
        const context = await createTestContext({ ptyProvider: createMockPtyProvider() });
        appContext = context;
        const session = await context.sessionManager.createSession({ type: 'quick', locationPath: home });
        const workerId = session.workers.find((w) => w.type === 'agent')!.id;
        const worker = context.sessionManager.getWorker(session.id, workerId)!;
        if (worker.type !== 'agent') throw new Error('expected an agent worker');
        context.conversionPrepareState.begin(session.id, workerId);
        context.conversionPrepareState.submitListener(session.id)();
        expect(worker.postInjectionOutputWaiters.size).toBe(1);

        await shutdownAppContext(context);
        appContext = null;

        expect(worker.postInjectionOutputWaiters.size).toBe(0);
      } finally {
        if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
        else process.env.AGENT_CONSOLE_HOME = originalHome;
        await rm(home, { recursive: true, force: true });
      }
    });

    it('gives the session manager a reader that asks through the user mode\'s PTY spawn', async () => {
      const context = await createAppContext({ dbPath: ':memory:' });
      // No real process: the refused spawn is enough to see what the reader asked for.
      const spawnPty = spyOn(context.userMode, 'spawnPty').mockImplementation(() => {
        throw new Error('no terminal in this test');
      });
      try {
        const answer = await context.sessionManager['askConversationExistence']({
          agentId: CLAUDE_CODE_AGENT_ID,
          sessionId: 'session-1',
          conversationId: 'conversation-1',
          username: 'someone',
          cwd: '/worktree',
          repositoryEnvVars: {},
        });

        expect(answer).toBe('unknown');
        expect(spawnPty).toHaveBeenCalledTimes(1);
        expect(isConfigDirProbe(spawnPty.mock.calls[0]![0])).toBe(true);
      } finally {
        spawnPty.mockRestore();
        await shutdownAppContext(context);
      }
    });

    it('should reset global database when using createAppContext', async () => {
      // This test verifies that the global db variable is reset after shutdown,
      // which is important for dev server restart and test re-execution.
      // Uses in-memory database to avoid file system side effects.
      const context1 = await createAppContext({ dbPath: ':memory:' });

      // Verify first context works
      const result1 = await context1.db
        .selectFrom('sessions')
        .selectAll()
        .execute();
      expect(Array.isArray(result1)).toBe(true);

      // Shutdown should reset global db since context uses it
      await shutdownAppContext(context1);

      // Create a second context - this should work because global db was reset
      // If global db was not reset, initializeDatabase would return the destroyed db
      const context2 = await createAppContext({ dbPath: ':memory:' });

      // Verify second context works (not a destroyed database)
      const result2 = await context2.db
        .selectFrom('sessions')
        .selectAll()
        .execute();
      expect(Array.isArray(result2)).toBe(true);

      // Clean up
      await shutdownAppContext(context2);
    });

    it('flushes and closes workerOutputFileManager before stopping the job queue (Issue #1719)', async () => {
      appContext = await createTestContext();

      const order: string[] = [];
      // Capture the real implementations BEFORE spying, so the mocks below
      // can call through and leave the context genuinely shut down.
      const originalShutdown = appContext.workerOutputFileManager.shutdown.bind(appContext.workerOutputFileManager);
      const originalStop = appContext.jobQueue.stop.bind(appContext.jobQueue);
      const shutdownSpy = spyOn(appContext.workerOutputFileManager, 'shutdown').mockImplementation(async () => {
        order.push('workerOutputFileManager.shutdown');
        return originalShutdown();
      });
      const stopSpy = spyOn(appContext.jobQueue, 'stop').mockImplementation(async () => {
        order.push('jobQueue.stop');
        return originalStop();
      });

      try {
        await shutdownAppContext(appContext);
        appContext = null;

        expect(shutdownSpy).toHaveBeenCalledTimes(1);
        expect(stopSpy).toHaveBeenCalledTimes(1);
        // Mutation measured: removing the `await context.workerOutputFileManager.shutdown();`
        // call from `shutdownAppContext` fails this test (shutdownSpy is
        // never called, order is `['jobQueue.stop']`); swapping its position
        // to AFTER `jobQueue.stop()` fails the order assertion below
        // (`['jobQueue.stop', 'workerOutputFileManager.shutdown']`);
        // restored -> passes.
        expect(order).toEqual(['workerOutputFileManager.shutdown', 'jobQueue.stop']);
      } finally {
        shutdownSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });

    // Fails when the call is removed, or moved after the database closes.
    it('saves the sessions after disposing the session manager and before closing the database', async () => {
      const context = await createTestContext();
      const order: string[] = [];
      const originalDispose = context.sessionManager.dispose.bind(context.sessionManager);
      const originalPersist = context.sessionManager.persistSessionsForShutdown.bind(context.sessionManager);
      const originalDestroy = context.db.destroy.bind(context.db);
      spyOn(context.sessionManager, 'dispose').mockImplementation(() => {
        order.push('sessionManager.dispose');
        originalDispose();
      });
      spyOn(context.sessionManager, 'persistSessionsForShutdown').mockImplementation(async () => {
        order.push('persistSessionsForShutdown');
        await originalPersist();
      });
      spyOn(context.db, 'destroy').mockImplementation(async () => {
        order.push('db.destroy');
        await originalDestroy();
      });

      await shutdownAppContext(context);

      expect(order).toEqual(['sessionManager.dispose', 'persistSessionsForShutdown', 'db.destroy']);
    });

    // Fails when the call is removed, or when its failure is not caught.
    it('logs a failed session write once and still closes the database', async () => {
      const context = await createTestContext();
      spyOn(context.sessionManager, 'persistSessionsForShutdown').mockRejectedValue(new Error('disk full'));
      const destroy = spyOn(context.db, 'destroy');
      const errorSpy = spyOn(rootLogger, 'error');

      try {
        await shutdownAppContext(context);

        const logged = errorSpy.mock.calls.filter((call) => call[1] === 'Failed to save sessions at shutdown');
        expect(logged).toHaveLength(1);
        expect(destroy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('P4: logs flush failures once as an aggregate and continues teardown (Issue #1730)', async () => {
      appContext = await createTestContext();

      const originalStop = appContext.jobQueue.stop.bind(appContext.jobQueue);
      const shutdownSpy = spyOn(appContext.workerOutputFileManager, 'shutdown').mockResolvedValue({
        failures: [{ sessionId: 's', workerId: 'w', phase: 'pre-commit', error: new Error('forced'), retainedBytes: 5 }],
      });
      const stopSpy = spyOn(appContext.jobQueue, 'stop').mockImplementation(async () => originalStop());
      // Same pattern this file's #1719 sibling test above relies on for
      // `workerOutputFileManager`/`jobQueue` spies, applied to the root
      // logger: `app-context.ts`'s `logger` is `createLogger('app-context')`
      // = `rootLogger.child({ service: 'app-context' })`, and
      // `worker-output-file.test.ts`'s shutdown-latch pin (Pin C) already
      // confirmed `spyOn(rootLogger, 'warn')` observes a pino child logger's
      // calls via the prototype chain, and `worker-manager.test.ts` relies
      // on the same for `error`.
      const errorSpy = spyOn(rootLogger, 'error');

      try {
        await shutdownAppContext(appContext);
        appContext = null;

        const flushFailureCalls = errorSpy.mock.calls.filter(
          (call) => call[1] === 'worker output flush failed at shutdown; see failures for phase and retainedBytes',
        );
        // Mutation measured: removing the `logger.error(...)` call for
        // non-empty `failures` in `shutdownAppContext` -> this fails (0
        // calls); restored -> passes. Measured both with this file alone
        // (`bun test src/__tests__/app-context.test.ts`) and under the
        // directory run (`bun test src/__tests__`): same result.
        expect(flushFailureCalls).toHaveLength(1);
        // `error` is intentionally omitted from the logged failure entries:
        // the ruled log shape is `{ sessionId, workerId, phase, retainedBytes }`
        // per failure, and the underlying error was already logged with its
        // worker identity by `flushLocked`'s own `logger.error` at the point
        // of failure.
        expect(flushFailureCalls[0]![0]).toEqual({
          failures: [{ sessionId: 's', workerId: 'w', phase: 'pre-commit', retainedBytes: 5 }],
        });

        // Mutation measured: making `shutdownAppContext` throw when
        // `failures.length > 0` instead of logging and continuing ->
        // `jobQueue.stop()` is never reached, this assertion fails;
        // restored -> passes. Measured alone and under the directory run:
        // same result.
        expect(stopSpy).toHaveBeenCalledTimes(1);
      } finally {
        shutdownSpy.mockRestore();
        stopSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('service wiring', () => {
    describe('todoRepository reaches session deletion (withdraws open session-scoped items)', () => {
      const cases: Array<{ name: string; create: () => Promise<AppContext> }> = [
        { name: 'createTestContext', create: () => createTestContext() },
        { name: 'createAppContext', create: () => createAppContext({ dbPath: ':memory:' }) },
      ];

      for (const { name, create } of cases) {
        it(name, async () => {
          appContext = await create();
          await appContext.sessionRepository.save(buildPersistedWorktreeSession({ id: 'doomed' }));
          const base = {
            kind: 'action' as const,
            body: '',
            sessionId: 'doomed',
            createdBy: { userId: 'user-1' },
            assigneeUserId: null,
          };
          await appContext.todoRepository.create({ ...base, id: 'session-item', scope: 'session', title: 'a' });
          await appContext.todoRepository.create({ ...base, id: 'global-item', scope: 'global', title: 'b' });

          expect(await appContext.sessionManager.forceDeleteSession('doomed')).toBe(true);

          expect((await appContext.todoRepository.findById('session-item'))!.status).toBe('withdrawn');
          expect((await appContext.todoRepository.findById('global-item'))!.status).toBe('open');
        });
      }
    });

    describe('sandboxSettingsNotifier writes into the context TODO repository and announces it', () => {
      const cases = [
        { name: 'createTestContext', create: createTestContext },
        {
          name: 'createAppContext',
          create: (opts: { broadcastToApp: (msg: AppServerMessage) => void }) =>
            createAppContext({ dbPath: ':memory:', ...opts }),
        },
      ];

      for (const { name, create } of cases) {
        it(name, async () => {
          const broadcasts: AppServerMessage[] = [];
          appContext = await create({ broadcastToApp: (msg) => void broadcasts.push(msg) });
          const user = await appContext.userRepository.upsertByOsUid(4242, 'alice', '/home/alice');

          await appContext.sandboxSettingsNotifier.report({
            findings: [sandboxSettingsFinding('blocks', { file: '/f', layer: 'user', problem: 'p', fix: 'x' })],
            checkedFiles: ['/f'],
            homeLookedUp: true,
            username: 'alice',
            trigger: 'embedded',
            actingUserId: user.id,
            sessionId: null,
            sessionOwnerUserId: null,
          });

          expect(await appContext.todoRepository.list({ scope: 'global' })).toHaveLength(1);
          expect(broadcasts).toContainEqual({ type: 'todos-updated', sessionId: null });
        });
      }
    });

    describe('the settings reader behind sandboxSettingsCheck', () => {
      // A recursive mkdir under os.tmpdir(), which works whether fs is real or memfs.
      let projectDir: string;
      let settingsFile: string;

      beforeEach(async () => {
        projectDir = path.join(os.tmpdir(), `app-context-settings-${process.pid}-${Date.now()}`);
        settingsFile = path.join(projectDir, '.claude', 'settings.json');
        await mkdir(path.dirname(settingsFile), { recursive: true });
        await writeFile(settingsFile, '{ not json');
      });

      afterEach(async () => {
        await rm(projectDir, { recursive: true, force: true });
      });

      const findingFiles = async (context: AppContext) => {
        const findings = await context.sandboxSettingsCheck.check(
          'other',
          { username: os.userInfo().username, sessionId: null, sessionOwnerUserId: null, actingUserId: null },
          projectDir,
        );
        return findings.map((finding) => finding.file);
      };

      it('createAppContext reads the real settings files', async () => {
        appContext = await createAppContext({ dbPath: ':memory:' });

        expect(await findingFiles(appContext)).toContain(settingsFile);
      });

      it('createTestContext reads nothing unless a reader is passed', async () => {
        appContext = await createTestContext();

        expect(await findingFiles(appContext)).toEqual([]);
      });
    });

    it('should wire cross-dependencies between managers', async () => {
      appContext = await createTestContext();

      // SessionManager should have repository callbacks set
      // We can verify this indirectly by checking that toPublicSession works
      // (it uses repositoryCallbacks to get repository name)
      const sessions = appContext.sessionManager.getAllSessions();
      expect(Array.isArray(sessions)).toBe(true);
    });

    it('registers the timer then conditional-wakeup pause participants', async () => {
      appContext = await createTestContext();

      expect(appContext.sessionManager.listPauseParticipants()).toEqual(['timer', 'conditional-wakeup']);
    });

    it('wires pause and resume of a session to timer and conditional wakeup suspension', async () => {
      appContext = await createTestContext();
      const { sessionManager, sessionRepository, timerManager, conditionalWakeupManager } = appContext;
      // resumeSession checks locationPath on whichever fs binding is active
      // (real, or a sibling file's memfs left over in this shared process).
      await mkdir(os.tmpdir(), { recursive: true });
      await sessionRepository.save(
        buildPersistedWorktreeSession({
          id: 'sched-session',
          locationPath: os.tmpdir(),
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          workers: [dormantEmbeddedWorker('w1')],
          dataScope: 'repository',
          dataScopeSlug: 'sched-repo',
        }),
      );
      expect(await sessionManager.resumeSession('sched-session')).not.toBeNull();
      timerManager.createTimer({ sessionId: 'sched-session', workerId: 'w1', intervalSeconds: 60, action: 'x' });
      await conditionalWakeupManager.createWakeup({
        sessionId: 'sched-session',
        workerId: 'w1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'done',
      });

      await sessionManager.pauseSession('sched-session', 'user');

      expect(timerManager.listTimers('sched-session')[0]?.suspendedAt).toBeDefined();
      expect(conditionalWakeupManager.listWakeups('sched-session')[0]?.status).toBe('suspended');

      expect(await sessionManager.resumeSession('sched-session')).not.toBeNull();

      // The participant re-arm runs in the resume flush's `finally`, after the
      // readiness gate, so it completes asynchronously after resumeSession returns.
      await waitForCondition(
        () =>
          timerManager.listTimers('sched-session')[0]?.suspendedAt === undefined &&
          conditionalWakeupManager.listWakeups('sched-session')[0]?.status === 'running',
      );
      expect(timerManager.listTimers('sched-session')[0]?.suspendedAt).toBeUndefined();
      expect(conditionalWakeupManager.listWakeups('sched-session')[0]?.status).toBe('running');
    });

    it('hands an interval timer tick to the seam with its own source id and replaceSourceId, and a one-shot without either', async () => {
      appContext = await createAppContext({ dbPath: ':memory:' });
      const { sessionManager, timerManager } = appContext;
      const deliverSpy = jest
        .spyOn(sessionManager, 'deliverWorkerNotification')
        .mockImplementation(async () => ({ ok: true }));
      jest.useFakeTimers();
      let interval!: { id: string };
      let once!: { id: string };
      try {
        interval = timerManager.createTimer({ sessionId: 's-outbox', workerId: 'w1', intervalSeconds: 60, action: 'tick' });
        once = timerManager.createTimer({
          sessionId: 's-outbox',
          workerId: 'w1',
          action: 'once',
          fireAt: new Date(Date.now() + 120_000).toISOString(),
        });
        jest.advanceTimersByTime(60_000);
      } finally {
        jest.useRealTimers();
      }
      await waitForCondition(() => deliverSpy.mock.calls.length >= 1);
      const [, , intervalParams, intervalOptions] = deliverSpy.mock.calls[0]!;
      expect((intervalParams.fields as { timerId: string }).timerId).toBe(interval.id);
      expect(intervalOptions).toEqual({ sourceId: `timer:${interval.id}`, replaceSourceId: true });
      expect(once.id).not.toBe(interval.id);
    });

    /** An interval tick whose notice is held inside its insert, fired through the shipping timer callback. */
    async function tickHeldInInsert() {
      appContext = await createAppContext({ dbPath: ':memory:' });
      const { sessionManager, sessionRepository, timerManager, db } = appContext;
      await mkdir(os.tmpdir(), { recursive: true });
      await sessionRepository.save(
        buildPersistedWorktreeSession({
          id: 'late-tick-session',
          locationPath: os.tmpdir(),
          serverPid: null,
          workers: [dormantEmbeddedWorker('w1')],
          dataScope: 'repository',
          dataScopeSlug: 'late-tick-repo',
        }),
      );
      expect(await sessionManager.resumeSession('late-tick-session')).not.toBeNull();
      const gate = createDeferred<void>();
      expect(SqliteDeferredWorkerNotificationRepository.prototype.insert).toBe(insertDeferred);
      let inserting = false;
      const insertSpy = spyOn(SqliteDeferredWorkerNotificationRepository.prototype, 'insert').mockImplementation(
        async function (this: SqliteDeferredWorkerNotificationRepository, ...args) {
          inserting = true;
          await gate.promise;
          return insertDeferred.apply(this, args);
        },
      );
      const deliverSpy = jest.spyOn(sessionManager, 'deliverWorkerNotification');
      let timer!: { id: string };
      jest.useFakeTimers();
      try {
        timer = timerManager.createTimer({ sessionId: 'late-tick-session', workerId: 'w1', intervalSeconds: 60, action: 'tick' });
        jest.advanceTimersByTime(60_000);
      } finally {
        jest.useRealTimers();
      }
      await waitForCondition(() => inserting);
      const sources = async () =>
        (await db.selectFrom('deferred_worker_notifications').select('source_id').execute()).map((r) => r.source_id);
      return {
        timerManager,
        timerId: timer.id,
        sources,
        finish: async () => {
          gate.resolve();
          await deliverSpy.mock.results[0]!.value;
          insertSpy.mockRestore();
          expect(SqliteDeferredWorkerNotificationRepository.prototype.insert).toBe(insertDeferred);
        },
      };
    }

    // Without the discard in the timer callback this fails.
    it('leaves no waiting tick of an interval timer deleted while the tick was being recorded', async () => {
      const { timerManager, timerId, sources, finish } = await tickHeldInInsert();
      expect(timerManager.deleteTimer(timerId)).toBe(true);

      await finish();

      for (let i = 0; i < 100 && (await sources()).length > 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await sources()).toEqual([]);
    });

    // With "the server is stopping" deciding instead of "this timer was deleted", this fails.
    it('leaves no waiting tick of a timer deleted before the timers were disposed', async () => {
      const { timerManager, timerId, sources, finish } = await tickHeldInInsert();
      timerManager.deleteTimer(timerId);
      timerManager.disposeAll();

      await finish();

      for (let i = 0; i < 100 && (await sources()).length > 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await sources()).toEqual([]);
    });

    // With a missing timer alone deciding, this fails.
    it('keeps the waiting tick of an interval timer whose delivery returns after the timers were disposed', async () => {
      const { timerManager, timerId, sources, finish } = await tickHeldInInsert();
      timerManager.disposeAll();

      await finish();

      // As long as the deleted case takes to see its row go.
      for (let i = 0; i < 100; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await sources()).toEqual([`timer:${timerId}`]);
    });

    it('keeps the waiting tick of an interval timer that still exists', async () => {
      const { timerId, sources, finish } = await tickHeldInInsert();

      await finish();

      expect(await sources()).toEqual([`timer:${timerId}`]);
    });

    // Mutations caught: the timer tick not asking SessionManager, asking about another worker, the answer
    // being always false, the interval timer kept on 'worker-removed', or a resume publishing no workers.
    // The second worker's refused delivery is the control for a temporary failure.
    it('removes an interval timer at its next tick after its worker is deleted, and keeps the other worker\'s timer', async () => {
      appContext = await createAppContext({ dbPath: ':memory:' });
      const { sessionManager, sessionRepository, timerManager, db } = appContext;
      await mkdir(os.tmpdir(), { recursive: true });
      await sessionRepository.save(
        buildPersistedWorktreeSession({
          id: 'removed-worker-session',
          locationPath: os.tmpdir(),
          serverPid: null,
          workers: [dormantEmbeddedWorker('w-deleted'), dormantEmbeddedWorker('w-kept')],
          dataScope: 'repository',
          dataScopeSlug: 'removed-worker-repo',
        }),
      );
      expect(await sessionManager.resumeSession('removed-worker-session')).not.toBeNull();
      const deliverSpy = jest
        .spyOn(sessionManager, 'deliverWorkerNotification')
        .mockImplementation(async () => ({ ok: false, error: 'later', reason: 'deferral-failed' }));
      const rowIds = async () => (await db.selectFrom('timers').select('id').execute()).map((r) => r.id);

      let deleted!: { id: string };
      let kept!: { id: string };
      jest.useFakeTimers();
      try {
        const base = { sessionId: 'removed-worker-session', intervalSeconds: 60, action: 'tick' };
        deleted = timerManager.createTimer({ ...base, workerId: 'w-deleted' });
        kept = timerManager.createTimer({ ...base, workerId: 'w-kept' });
      } finally {
        jest.useRealTimers();
      }
      // Fake timers cannot be switched on around an existing handle, so the chains are re-armed under
      // them after the delete (a reset restarts the wait from now).
      expect(await sessionManager.deleteWorker('removed-worker-session', 'w-deleted')).toBe(true);
      jest.useFakeTimers();
      try {
        timerManager.resetTimer(deleted.id);
        timerManager.resetTimer(kept.id);
        jest.advanceTimersByTime(60_000);
      } finally {
        jest.useRealTimers();
      }

      await waitForCondition(() => timerManager.listTimers('removed-worker-session').length === 1);
      expect(timerManager.listTimers('removed-worker-session').map((t) => t.id)).toEqual([kept.id]);
      await waitForCondition(() => deliverSpy.mock.calls.length >= 1);
      expect(deliverSpy.mock.calls.map((c) => c[1])).toEqual(['w-kept']);
      let ids = await rowIds();
      for (let i = 0; i < 100 && ids.includes(deleted.id); i++) {
        await new Promise((resolve) => setImmediate(resolve));
        ids = await rowIds();
      }
      expect(ids).toEqual([kept.id]);
    });

    // What a session that replaces a deleted one relies on: nothing of the deleted one reaches anybody.
    it('delivers nothing of a deleted session: its interval timer, its wakeup and a notice stored for it end with it', async () => {
      appContext = await createAppContext({ dbPath: ':memory:' });
      const { sessionManager, sessionRepository, timerManager, conditionalWakeupManager, db } = appContext;
      await mkdir(os.tmpdir(), { recursive: true });
      for (const id of ['old-session', 'new-session']) {
        await sessionRepository.save(
          buildPersistedWorktreeSession({
            id,
            locationPath: os.tmpdir(),
            worktreeId: id,
            serverPid: null,
            workers: [dormantEmbeddedWorker(`${id}-w`)],
            dataScope: 'repository',
            dataScopeSlug: 'replaced-session-repo',
          }),
        );
        expect(await sessionManager.resumeSession(id)).not.toBeNull();
      }
      const deliverSpy = jest
        .spyOn(sessionManager, 'deliverWorkerNotification')
        .mockImplementation(async () => ({ ok: true }));
      await new SqliteDeferredWorkerNotificationRepository(db).insert(
        {
          id: 'stored-notice',
          sessionId: 'old-session',
          workerId: 'old-session-w',
          kind: 'internal-timer',
          sourceId: null,
          paramsJson: '{}',
          replyToSessionId: null,
          createdAt: new Date().toISOString(),
        },
        10,
      );
      const target = { sessionId: 'old-session', workerId: 'old-session-w' };

      jest.useFakeTimers();
      try {
        timerManager.createTimer({ ...target, intervalSeconds: 60, action: 'tick' });
        await conditionalWakeupManager.createWakeup({
          ...target,
          intervalSeconds: 60,
          conditionScript: 'exit 0',
          onTrueMessage: 'done',
        });
        expect(await sessionManager.deleteSession('old-session')).toBe(true);
        jest.advanceTimersByTime(3_600_000);
      } finally {
        jest.useRealTimers();
      }

      expect(timerManager.listTimers('old-session')).toEqual([]);
      expect(conditionalWakeupManager.listWakeups('old-session')).toEqual([]);
      expect(deliverSpy).not.toHaveBeenCalled();
      const waiting = await db.selectFrom('deferred_worker_notifications').select('session_id').execute();
      expect(waiting).toEqual([]);
    });

    it('ends a conditional wakeup blocked by an unresolved Bash permission policy through the real onWakeup -> deliverWorkerNotification wiring (Issue #2376)', async () => {
      // createTestContext() wires ConditionalWakeupManagerClass with a no-op
      // onWakeup callback (see the "Create conditional wakeup manager
      // (no-op callback for tests)" comment in app-context.ts) -- it never
      // reaches sessionManager.deliverWorkerNotification. Only
      // createAppContext() wires the real forwarding callback (step 6.6.2),
      // so -- same reasoning as the "routes the interactive-process exit
      // notification ..." test above -- this test boots the full context.
      appContext = await createAppContext({ dbPath: ':memory:' });
      const { sessionManager, sessionRepository, conditionalWakeupManager, userRepository } = appContext;

      // resumeSession checks locationPath on whichever fs binding is active
      // (real, or a sibling file's memfs left over in this shared process),
      // same workaround as the pause/resume wiring test above.
      await mkdir(os.tmpdir(), { recursive: true });

      // A real user row whose username does not correspond to any real OS
      // account: `resolveEmbeddedAgentSandboxConfig`'s home-directory
      // lookup (the real, unmocked `lookupOsUser`) genuinely fails for it,
      // producing a real `BashPolicyUnresolvedError` at the gateway --
      // createAppContext() has no DI seam for
      // `resolveEmbeddedAgentSandboxConfigFn` (unlike createTestContext()),
      // so this is the only way to reach that failure through the real
      // wiring rather than a test-only override.
      const unresolvableUsername = 'ac-test-unresolvable-os-user-2376';
      const owner = await userRepository.upsertByOsUid(
        987_654_321,
        unresolvableUsername,
        '/nonexistent/home/ac-test-unresolvable-os-user-2376',
      );

      await sessionRepository.save(
        buildPersistedWorktreeSession({
          id: 'blocked-wakeup-session',
          locationPath: os.tmpdir(),
          serverPid: null,
          createdBy: owner.id,
          workers: [dormantEmbeddedWorker('w1')],
          dataScope: 'repository',
          dataScopeSlug: 'blocked-wakeup-repo',
        }),
      );
      expect(await sessionManager.resumeSession('blocked-wakeup-session')).not.toBeNull();

      const deliverSpy = jest
        .spyOn(sessionManager, 'deliverWorkerNotification')
        .mockImplementation(async () => ({ ok: true }));

      // `resolveCallerContext` now resolves policy identity via
      // `resolveEffectiveSpawnUsername` (CodeRabbit MAJOR follow-up to
      // Issue #2356): the explicit `requestUsername` below is only honored
      // when `shouldElevateForUser(requestUsername)` is true, which reads
      // `AUTH_MODE` live (unlike `createAppContext()`'s own `userMode`
      // selection above, fixed at call time from `serverConfig.AUTH_MODE` --
      // flipping this env var now has no effect on the already-constructed
      // SingleUserMode this test's `resumeSession` call just used). Set it
      // for the whole window the async `checkCondition` -> `resolveCallerContext`
      // chain can run in (through the `waitForCondition` poll below, not just
      // `advanceTimersByTime` itself, since that chain's own OS-user-lookup
      // await happens after timers are switched back to real), so reaching
      // the real, unresolvable-OS-username failure this test exercises
      // still requires passing `unresolvableUsername` here too.
      const originalAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      try {
        try {
          jest.useFakeTimers();
          await conditionalWakeupManager.createWakeup({
            sessionId: 'blocked-wakeup-session',
            workerId: 'w1',
            intervalSeconds: 30,
            conditionScript: 'exit 0',
            onTrueMessage: 'SHOULD_NEVER_BE_DELIVERED',
            requestUsername: unresolvableUsername,
            ownerUserId: sessionManager.getSession('blocked-wakeup-session')?.createdBy,
          });

          // The interval callback fires synchronously inside
          // advanceTimersByTime, but its own body (checkCondition) is async
          // and genuinely awaits a real subprocess (the OS user lookup
          // above) -- switch back to real timers before polling so the
          // poll's own setTimeout actually elapses.
          jest.advanceTimersByTime(30_000);
        } finally {
          jest.useRealTimers();
        }

        await waitForCondition(() => deliverSpy.mock.calls.length > 0);
      } finally {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      }

      expect(deliverSpy.mock.calls.length).toBe(1);
      const [, , params] = deliverSpy.mock.calls[0]!;
      if (params.kind !== 'internal-conditional-wakeup') {
        throw new Error(`Expected an internal-conditional-wakeup notification, got ${params.kind}`);
      }
      // `PtyNotificationParams` is `Omit<WritePtyNotificationParams, 'writeInput'>`
      // (pty-notification.ts) -- `Omit`/`Pick` are not distributive over a
      // union, so `params.fields`'s type stays the UNION of every kind's
      // `fields` shape even after the runtime `kind` check above narrows
      // `params` itself. The guard above already proves this is the
      // `internal-conditional-wakeup` shape at runtime; this cast only
      // works around that modeling limitation for property access.
      const fields = params.fields as { wakeupId: string; status: string; checkCount: string; message: string };
      expect(fields.status).toBe('completed_blocked');

      // The first blocking finding is the project-local read, which fails for an
      // unknown account; the text of that failure depends on the host.
      expect(fields.message).toStartWith(
        `Conditional wakeup cancelled: Refused: ${path.join(os.tmpdir(), '.claude', 'settings.local.json')} ` +
          'cannot be applied (Every command of this user is refused: the file cannot be read: ',
      );
      expect(fields.message).toEndWith(
        'run check_sandbox_settings for the full list. ' +
          'Create a new conditional wakeup once your Bash permission policy allows this command.',
      );
      expect(fields.message).not.toContain('SHOULD_NEVER_BE_DELIVERED');
      // The finding's problem (here the failed read, naming the account) is part
      // of the text, reduced to one line.
      expect(fields.message).not.toContain('\n');
      expect(fields.message).not.toContain('Could not resolve home directory');
    });

    it('should wire notification manager callbacks', async () => {
      appContext = await createTestContext();

      // NotificationManager should be fully initialized
      // We can verify by calling methods that require callbacks
      // cleanupSession should not throw
      expect(() => {
        appContext!.notificationManager.cleanupSession('non-existent');
      }).not.toThrow();
    });

    it('should process an enqueued worktree:delete job end-to-end through the real construction path (Issue #1327)', async () => {
      // Proves `registerWorktreeDeleteJobHandler`'s `deletionDeps` and
      // `broadcastToApp` were both correctly threaded through the real
      // createTestContext() construction path -- not through a hand-built
      // fake queue in a route test (see routes/__tests__/worktrees.test.ts
      // for that layer). A worktreePath outside the managed repositories
      // directory makes `deleteWorktree` fail deterministically and fast
      // (errorType: 'validation'), with no real git/filesystem setup
      // needed.
      const broadcasts: AppServerMessage[] = [];
      appContext = await createTestContext({
        broadcastToApp: (msg) => broadcasts.push(msg),
      });

      const jobId = crypto.randomUUID();
      const payload: WorktreeDeletePayload = {
        jobId,
        repoId: 'nonexistent-repo',
        worktreePath: '/not/a/managed/path',
        force: false,
        requestUsername: null,
      };
      await appContext.jobQueue.enqueue(JOB_TYPES.WORKTREE_DELETE, payload, { jobId, maxAttempts: 1 });

      // createTestContext() starts the job queue by default; poll for the
      // job to reach a terminal state (async processing). Stops on ANY
      // terminal status (not just 'stalled') so an unexpected 'completed'
      // doesn't burn the whole poll budget before the assertion below
      // fails fast with a clear mismatch.
      let job = await appContext.jobQueue.getJob(jobId);
      for (let i = 0; i < 100 && job?.status !== 'stalled' && job?.status !== 'completed'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        job = await appContext.jobQueue.getJob(jobId);
      }

      expect(job?.status).toBe('stalled');
      expect(job?.last_error).toContain('outside managed directory');

      const failedBroadcasts = broadcasts.filter(
        (b) => b.type === 'worktree-deletion-failed' && b.taskId === jobId,
      );
      expect(failedBroadcasts.length).toBe(1);
    });

    it('routes the interactive-process exit notification through sessionManager.deliverWorkerNotification (Issue #1574 PR B)', async () => {
      // createTestContext() wires InteractiveProcessManagerClass with no-op
      // callbacks (see the "Create interactive process manager (no-op
      // callbacks for tests..." comment in app-context.ts), so it does not
      // exercise the production onExit wiring this test targets. Only
      // createAppContext() wires the real callback that forwards exit
      // notifications through deliverWorkerNotification, so this test must
      // boot the full context via createAppContext() rather than the
      // lighter test factory.
      //
      // Since Issue #1591, the wiring goes through `routeProcessExit`'s
      // per-process delivery tail in process-output-router.ts rather than a
      // direct inline call -- but the underlying deliverWorkerNotification
      // call shape (args, kind/tag/fields/intent) is unchanged, so this
      // remains a valid regression pin for that shape. See the
      // "routeProcessExit ordering" tests below for the ordering fix itself.
      appContext = await createAppContext({ dbPath: ':memory:' });

      const deliverSpy = jest.spyOn(appContext.sessionManager, 'deliverWorkerNotification');

      // The exit callback forwards process.sessionId/workerId verbatim to
      // deliverWorkerNotification, which internally looks up the session --
      // a lookup miss is handled as an `{ok: false}` result and logged as a
      // warning (see the onExit wiring in app-context.ts), not thrown. A
      // fabricated pair is therefore sufficient to observe the wiring
      // itself without needing a real session/worker or a real PTY-backed
      // agent spawn.
      const sessionId = 'fake-session-for-exit-wiring-test';
      const workerId = 'fake-worker-for-exit-wiring-test';

      const process = await appContext.interactiveProcessManager.runProcess({ ...NO_INLINE,
        sessionId,
        workerId,
        command: 'true',
      });

      // Poll for the process to reach a terminal state (async exit handling
      // -- the manager awaits stream flush before invoking onExit).
      let info = appContext.interactiveProcessManager.getProcess(process.id);
      for (let i = 0; i < 100 && info?.status !== 'exited'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        info = appContext.interactiveProcessManager.getProcess(process.id);
      }
      expect(info?.status).toBe('exited');

      expect(deliverSpy).toHaveBeenCalledTimes(1);
      const [calledSessionId, calledWorkerId, rawParams] = deliverSpy.mock.calls[0];
      expect(calledSessionId).toBe(sessionId);
      expect(calledWorkerId).toBe(workerId);
      expect(rawParams.kind).toBe('internal-process');
      // `PtyNotificationParams` is `Omit<WritePtyNotificationParams, 'writeInput'>`, and
      // TS's built-in `Omit` does not distribute over the union -- `fields` collapses into
      // one non-discriminated union the `expect` above cannot narrow at the type level. The
      // wide collapsed type is still comparable to this specific member's own
      // (writeInput-omitted) shape, so this is a legitimate single-step narrowing cast --
      // backed by the runtime assertion just above, not merely asserted blind.
      const params = rawParams as Omit<InternalProcessPtyNotification, 'writeInput'>;
      expect(params.tag).toBe('internal:process');
      expect(params.fields.processId).toBe(process.id);
      expect(params.fields.command).toBe('true');
      expect(params.fields.message).toContain('Process exited with code');
      expect(params.intent).toBe('inform');

      deliverSpy.mockRestore();
    });
  });

  describe('routeProcessExit ordering, wiring-level polarity (Issue #1591)', () => {
    /**
     * Boots a real `createAppContext` instance, creates a process-target
     * worker via `createTarget`, stubs both notification-producing seams
     * `deliverWorkerNotification` (recording seam) and
     * `interSessionMessageService.sendMessage` (deferred, so the test
     * controls when the message-mode stdout write "completes") -- then
     * drives a real `outputMode: 'message'` process through
     * `interactiveProcessManager.runProcess` and asserts the exit
     * notification does not fire until the stdout content notification has.
     *
     * This is the load-bearing pin for Issue #1591: it exercises the real
     * `app-context.ts` `onExit` wiring (`routeProcessExit`), not a synthetic
     * call into `process-output-router.ts` directly.
     */
    async function runOrderingPolarityCheck(
      createTarget: (ctx: AppContext) => Promise<{ sessionId: string; workerId: string }>,
    ): Promise<void> {
      const order: string[] = [];

      // `createAppContext` wires `processRouterDeps.sendMessage` via
      // `interSessionMessageService.sendMessage.bind(interSessionMessageService)`
      // -- a BOUND reference captured once, at construction time, not a live
      // per-call property lookup. Spying on `appContext.interSessionMessageService`
      // AFTER construction (the pattern that works fine for
      // `deliverWorkerNotification` below, which IS a live lookup) would
      // therefore never be observed by the already-bound reference. Spy on
      // the CLASS PROTOTYPE before construction instead, so the bind inside
      // `createAppContext` picks up the mock through the prototype chain.
      const deferred = createDeferred<{ messageId: string; path: string }>();
      const sendMessageSpy = jest
        .spyOn(InterSessionMessageService.prototype, 'sendMessage')
        .mockImplementation(async () => deferred.promise);

      appContext = await createAppContext({ dbPath: ':memory:' });
      const ctx = appContext;

      // Ensure process.cwd() exists on whichever fs/promises binding is
      // active at this point (real, or a sibling test file's memfs mock
      // left over in this shared process) -- this test deliberately uses
      // the production createAppContext(), which has no test seam to
      // bypass the cwd-existence check (Issue #1892), and mkdir on an
      // already-existing real directory is a safe no-op.
      await mkdir(process.cwd(), { recursive: true });

      const deliverSpy = jest
        .spyOn(ctx.sessionManager, 'deliverWorkerNotification')
        .mockImplementation(async (_sessionId, _workerId, params: PtyNotificationParams) => {
          const message = (params.fields as { message: string }).message;
          order.push(message.startsWith('Process exited') ? 'exit' : 'stdout-brief');
          return { ok: true };
        });

      try {
        const { sessionId, workerId } = await createTarget(ctx);

        const process = await ctx.interactiveProcessManager.runProcess({ ...NO_INLINE,
          sessionId,
          workerId,
          command: 'echo notify-order',
          outputMode: 'message',
        });

        // Poll for the process to reach a terminal state. By this point,
        // per InteractiveProcessManager's ordering guarantee, the onOutput
        // callback (hence routeProcessContent) has already been invoked for
        // the process's stdout, and onExit (hence routeProcessExit) has too
        // -- but the stdout step is still blocked on `deferred`.
        await waitForCondition(
          () => ctx.interactiveProcessManager.getProcess(process.id)?.status === 'exited',
        );

        // The actual polarity assertion: on unmodified app-context.ts (the
        // pre-fix onExit calling deliverWorkerNotification directly rather
        // than through routeProcessExit's delivery tail), `order` would
        // already contain 'exit' here, because the exit notification never
        // waited on anything. After the fix, nothing has been recorded yet.
        expect(order).toEqual([]);

        deferred.resolve({ messageId: 'msg-order', path: '/tmp/messages/order.md' });

        await waitForCondition(() => order.length >= 2);

        expect(order).toEqual(['stdout-brief', 'exit']);
      } finally {
        deliverSpy.mockRestore();
        sendMessageSpy.mockRestore();
      }
    }

    it('exit notification waits for a still-pending message-mode stdout notification (PTY-backed target)', async () => {
      await runOrderingPolarityCheck(async (ctx) => {
        const session = await ctx.sessionManager.createSession({
          type: 'quick',
          locationPath: process.cwd(),
        });
        const worker = await ctx.sessionManager.createWorker(session.id, { type: 'terminal' });
        return { sessionId: session.id, workerId: worker!.id };
      });
    });

    it('exit notification waits for a still-pending message-mode stdout notification (embedded-agent target)', async () => {
      await runOrderingPolarityCheck(async (ctx) => {
        const session = await ctx.sessionManager.createSession({
          type: 'quick',
          locationPath: process.cwd(),
        });
        const owner = await ctx.userRepository.upsertByOsUid(
          900123,
          'issue-1591-owner',
          '/home/issue-1591-owner',
        );
        const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
          {
            engine: 'openai-api',
            name: 'Issue #1591 ordering test agent',
            provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
          },
          owner.id,
        );
        const worker = await ctx.sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: definition.id,
        });
        return { sessionId: session.id, workerId: worker!.id };
      });
    });
  });

  describe('ensureMemoryDirFn test/polarity seam (Issue #1709 PR-3b)', () => {
    /**
     * Uses a REAL, isolated `AGENT_CONSOLE_HOME` temp directory scoped to
     * this describe block only -- NOT memfs. This file also gains a
     * file-backed-`dbPath` describe below whose real-file `bun:sqlite`
     * migrations do their own recursive-backup copy via `fs/promises`
     * (`backupDatabaseFile` in `connection.ts`); `bun:test`'s `mock.module`
     * is process-global and permanent for the life of the test process (see
     * `.claude/rules/testing.md` Anti-Pattern #2), so importing memfs
     * anywhere in this file -- even scoped to a single describe's
     * `beforeEach` -- would silently redirect that real-disk copy at a
     * virtual filesystem that never saw the real sqlite file, breaking the
     * dbPath describe with an unrelated ENOENT. Real embedded-agent
     * activation (`sendMessage`'s activate-on-delivery path) composes and
     * verifies a real memory directory (`ensureMemoryDir`) that works fine
     * against a real temp directory, so memfs was never load-bearing here --
     * `packages/integration/src/embedded-agent-memory-boundary.test.ts`
     * uses memfs only because ITS suite already runs everything through
     * `test-utils.js` for unrelated reasons, not because this specific
     * assertion requires a virtual filesystem.
     */
    // `WorkerOutputFileManager` used to buffer appended output and flush it
    // on its own `WORKER_OUTPUT_FLUSH_INTERVAL` timer (default 100ms,
    // `server-config.ts`) without ever being told the context was shutting
    // down, so a pending timer for a worker whose fake subprocess never
    // attached a real WebSocket client could fire AFTER a per-test removal
    // of `memoryHomeDir`, recreating a `_quick/outputs/...` file under a home
    // that no longer existed (Issue #1719's flush-after-shutdown
    // reappearance). `shutdownAppContext` now calls
    // `context.workerOutputFileManager.shutdown()`, which flushes every
    // pending buffer and then closes the manager to further writes -- so by
    // the time `afterEach` below removes `memoryHomeDir`, no timer remains
    // that could resurrect it. Per-test removal right after
    // `shutdownAppContext` is therefore safe; no bounded wait or deferred,
    // once-per-file cleanup is needed anymore.
    let memoryHomeDir: string;
    let originalAgentConsoleHome: string | undefined;

    beforeEach(async () => {
      originalAgentConsoleHome = process.env.AGENT_CONSOLE_HOME;
      memoryHomeDir = path.join(
        os.tmpdir(),
        `app-context-memory-seam-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      );
      await mkdir(memoryHomeDir, { recursive: true });
      process.env.AGENT_CONSOLE_HOME = memoryHomeDir;
    });

    afterEach(async () => {
      if (appContext) {
        await shutdownAppContext(appContext);
        appContext = null;
      }
      if (originalAgentConsoleHome === undefined) {
        delete process.env.AGENT_CONSOLE_HOME;
      } else {
        process.env.AGENT_CONSOLE_HOME = originalAgentConsoleHome;
      }
      await rm(memoryHomeDir, { recursive: true, force: true });
    });

    /**
     * Drives a real quick-session embedded-agent worker through activation
     * (`sendMessage`'s activate-on-delivery path), returns the parsed `init`
     * command captured off the faked subprocess's stdin -- the same wire
     * shape `embedded-agent-memory-boundary.test.ts` asserts against -- and
     * deactivates the worker before returning (see `makeFakeSpawn`'s doc
     * comment for why).
     */
    async function activateAndCaptureInit(
      overrides?: { ensureMemoryDirFn?: EnsureMemoryDirFn },
    ): Promise<{ type: string; context: Record<string, unknown> }> {
      const fake = makeFakeSpawn();
      // Issue #1886: `createSession` below omits `embeddedAgentId`, so it
      // unconditionally auto-creates a REAL `type:'agent'` PTY worker
      // (session-manager.ts's `initialWorkerParams` default) in addition to
      // the embedded-agent worker this helper adds afterward -- a pre-
      // existing test-hygiene gap (the PTY worker is never deactivated by
      // this helper). Under the legacy bunPtyProvider this real spawn was a
      // silent, harmless side effect; under the configured default
      // (bun-terminal) it is a real subprocess whose cwd (`scratch`, inside
      // `memoryHomeDir`) this describe's `afterEach` deletes, and the
      // orphaned worker's later async handling then throws ENOENT
      // unawaited, surfacing as an unhandled rejection against whichever
      // test runs next. The mock provider keeps this helper hermetic.
      appContext = await createTestContext({
        spawnAsUserFn: fake.fn,
        ptyProvider: createMockPtyProvider(),
        ...overrides,
      });

      const owner = await appContext.userRepository.upsertByOsUid(
        24681,
        'seam-owner',
        '/home/seam-owner',
      );
      const definition = await appContext.embeddedAgentManager.createEmbeddedAgent(
        { engine: 'openai-api', name: 'Seam agent', provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' } },
        owner.id,
      );
      const scratch = path.join(memoryHomeDir, 'quick-seam-cwd');
      await mkdir(scratch, { recursive: true });
      const realCwd = await realpath(scratch);
      const session = await appContext.sessionManager.createSession(
        { type: 'quick', locationPath: realCwd },
        { createdBy: owner.id },
      );
      const worker = await appContext.sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: definition.id,
      });
      expect(worker).not.toBeNull();

      await appContext.sessionManager.sendMessage(session.id, null, worker!.id, 'hello');

      await waitForCondition(() => fake.stdinWrites.length >= 1);
      const initCommand = JSON.parse(fake.stdinWrites[0]) as { type: string; context: Record<string, unknown> };

      // Teardown: same pattern as `EmbeddedAgentWorkerService.deactivate
      // escalation` -- issue deactivate, then simulate the exit immediately
      // so the grace-timeout race resolves via the real exit path.
      const deactivatePromise = appContext.sessionManager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      fake.simulateExit(0);
      await deactivatePromise;

      return initCommand;
    }

    it('omits context.memoryDir from the init frame when ensureMemoryDirFn is overridden to resolve undefined', async () => {
      // Mutation measured: dropping `ensureMemoryDirFn: options.ensureMemoryDirFn`
      // from SessionManager's construction of EmbeddedAgentWorkerService
      // (session-manager.ts) fails this test -- the override never reaches
      // the service, its default `prepareMemoryDir` runs instead, and
      // `context.memoryDir` is present.
      const initCommand = await activateAndCaptureInit({
        ensureMemoryDirFn: async () => undefined,
      });

      expect(initCommand.type).toBe('init');
      expect('memoryDir' in initCommand.context).toBe(false);
    });

    it('includes context.memoryDir in the init frame with no override -- the polarity of the seam above', async () => {
      const initCommand = await activateAndCaptureInit();

      expect(initCommand.type).toBe('init');
      expect(typeof initCommand.context.memoryDir).toBe('string');
    });
  });

  describe('createTestContext dbPath option (file-backed test database)', () => {
    /**
     * `bun:sqlite`'s `Database` does its file I/O through a native binding,
     * never through Node's `fs` module -- so it is unaffected by the
     * process-global memfs mock other describes in this file install via
     * `test-utils.js`. Cleanup of the real tmp file below therefore uses a
     * spawned `rm -f` rather than `node:fs/promises`, which -- once memfs
     * has been installed anywhere in this process -- would silently target
     * the virtual filesystem instead of the real one and leave the real
     * file behind.
     */
    function makeTmpDbPath(): string {
      return path.join(os.tmpdir(), `app-context-dbpath-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    }

    function removeTmpDbPath(dbPath: string): void {
      // `dbPath*` also catches the `<dbPath>.bak.v18-to-v19.<timestamp>`
      // sibling `backupDatabaseFile` (connection.ts) writes when a
      // fresh file-backed database runs the full migration chain.
      Bun.spawnSync(['sh', '-c', `rm -f -- ${dbPath}*`]);
    }

    function buildDefinition(id: string, name: string): EmbeddedAgentDefinition {
      const now = new Date().toISOString();
      return {
        id,
        name,
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        isBuiltIn: false,
        createdBy: 'test-user-id',
        createdAt: now,
        updatedAt: now,
      };
    }

    // Above the 5 s default: the first boot writes every migration to a real file (1.0 to 2.3 s measured alone, 5.4 s once in a loaded run).
    const FILE_BOOT_TIMEOUT_MS = 30_000;

    it('a second context booted with the same dbPath loads a row the first context persisted', async () => {
      // Mutation measured: reverting `createDatabaseForTest` to always pass
      // ':memory:' to `new BunDatabase(...)` (ignoring the `dbPath`
      // parameter) fails this test -- ctx2 boots a fresh, empty in-memory
      // database and never sees `persisted-def`.
      //
      // This test is ALSO the memfs polarity pin for `createDatabaseForTest`
      // passing `IN_MEMORY_DB_PATH` (not the real `dbPath`) into
      // `runMigrations` (`connection.ts`): with `runMigrations` given the
      // real `dbPath` instead, this test still passes when the file is run
      // alone, but FAILS under the full server suite (`cd packages/server
      // && bun test src/`), because some sibling test file's import of
      // `test-utils.js` mocks `fs/promises` to memfs process-wide before
      // this test runs, and the v19 migration's pre-flight backup
      // (`backupDatabaseFile`) then tries to `copyFile` the real,
      // real-disk-backed sqlite file through that virtual filesystem:
      // `ENOENT: no such file or directory, open
      // '.../app-context-dbpath-<...>.sqlite'` from memfs's own
      // `_copyFile`. With the `IN_MEMORY_DB_PATH` sentinel (the actual
      // production code), this test passes in both isolation and the full
      // suite. Reproduced 2026-09-17.
      const dbPath = makeTmpDbPath();
      try {
        const ctx1 = await createTestContext({ dbPath });
        await new SqliteEmbeddedAgentRepository(ctx1.db).save(buildDefinition('persisted-def', 'Persisted'));
        await shutdownAppContext(ctx1);

        const ctx2 = await createTestContext({ dbPath });
        try {
          expect(ctx2.embeddedAgentManager.getEmbeddedAgent('persisted-def')?.name).toBe('Persisted');
        } finally {
          await shutdownAppContext(ctx2);
        }
      } finally {
        removeTmpDbPath(dbPath);
      }
    }, FILE_BOOT_TIMEOUT_MS);

    it('two contexts without dbPath do not share data -- the polarity of the option above', async () => {
      const ctx1 = await createTestContext();
      await new SqliteEmbeddedAgentRepository(ctx1.db).save(buildDefinition('not-shared-def', 'NotShared'));
      await shutdownAppContext(ctx1);

      const ctx2 = await createTestContext();
      try {
        expect(ctx2.embeddedAgentManager.getEmbeddedAgent('not-shared-def')).toBeUndefined();
      } finally {
        await shutdownAppContext(ctx2);
      }
    });
  });
});
