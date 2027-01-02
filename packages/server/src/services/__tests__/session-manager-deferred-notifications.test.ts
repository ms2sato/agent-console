import { describe, it, expect, beforeEach, afterEach, mock, spyOn, setSystemTime } from 'bun:test';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import type { Worker } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createRestartNotices } from '../bootstrap/session-ports.js';
import { ServerStoppingError } from '../../lib/errors.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import {
  buildPersistedAgentWorker,
  buildPersistedGitDiffWorker,
  buildPersistedWorktreeSession,
} from '../../__tests__/utils/build-test-data.js';
import { createTestSessionRepository } from '../../__tests__/utils/test-session-repository.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type {
  DeferredWorkerNotificationRecord,
  DeferredWorkerNotificationRepository,
  NewDeferredWorkerNotification,
} from '../../repositories/deferred-worker-notification-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { ExecuteHookCommand, SessionManager, WorkerReadinessConfig } from '../session-manager.js';
import {
  WORKER_READY_CAP_MS,
  WORKER_READY_MIN_OUTPUT_BYTES,
  WORKER_READY_QUIET_UNDER_FLOOR_MS,
  WORKER_READY_SETTLE_MS,
} from '../session-manager.js';
import { MAX_DEFERRED_NOTIFICATIONS_PER_SESSION } from '../pause-disposition.js';
import { sendConversionMessage } from '../conversion-message-queue.js';
import type { EnsureMemoryDirFn } from '../../lib/memory-dir.js';
import type { NotificationOutbox } from '../notification-outbox.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

type HookResult = Awaited<ReturnType<ExecuteHookCommand>>;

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

/** Its fatal leaves the process alive, so the server stops it itself. */
const SDK_DEF = {
  id: 'stub-sdk-agent',
  name: 'Stub SDK',
  engine: 'claude-sdk' as const,
  isBuiltIn: false,
  provider: { model: 'claude-sonnet-4-5' },
  createdBy: 'test-user-id',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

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

function messageParams(path = '/messages/m1.md'): PtyNotificationParams {
  return {
    kind: 'internal-message',
    tag: 'internal:message',
    fields: { source: 'session', from: 'sender', summary: 'Message from session sender', path },
    intent: 'triage',
  };
}

const INTERRUPTED_PARAMS: PtyNotificationParams = {
  kind: 'internal-worker-interrupted',
  tag: 'internal:worker-interrupted',
  fields: {
    sessionId: 's',
    workerId: 'w',
    turnId: 't',
    cause: 'exit',
    exitReason: 'unexpected',
    exitCode: '1',
    summary: 'A delegated worker was interrupted',
    hint: 'check the delegate',
  },
  intent: 'triage',
};

const REVIEW_COMMENT_PARAMS: PtyNotificationParams = {
  kind: 'internal-review-comment',
  tag: 'internal:review-comment',
  fields: { session: 's', file: 'a.ts', line: '1', body: 'nit' },
  intent: 'triage',
};

/** Short floor/settle so the output-quiet rule can run on real timers; the production constants are pinned in their own test. */
const TEST_READINESS: WorkerReadinessConfig = { minOutputBytes: 100, settleMs: 60, quietUnderFloorMs: 60_000, capMs: 10_000 };

const ptyFactory = createMockPtyFactory(10000);
let importCounter = 0;
let agentManager: AgentManager;

async function until(condition: () => boolean | Promise<boolean>, attempts = 400): Promise<void> {
  for (let i = 0; i < attempts && !(await condition()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await condition()).toBe(true);
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('SessionManager: notifications deferred while a session is paused or pausing', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/path/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    setSystemTime();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  /**
   * A manager over the real SQLite session repository and the real deferred
   * repository (default over `db`), so the foreign keys are the production ones.
   * The pause command hook stays pending until `resolveHook` when `holdPause`.
   */
  async function setup(opts: { holdPause?: boolean; deferredRepository?: DeferredWorkerNotificationRepository; readiness?: Partial<WorkerReadinessConfig>; ensureMemoryDirFn?: EnsureMemoryDirFn; spawnAsUserFn?: SpawnAsUserFn } = {}) {
    let resolveHook: (result: HookResult) => void = () => {};
    const executeHookCommand = mock<ExecuteHookCommand>(
      () => (opts.holdPause ? new Promise<HookResult>((resolve) => { resolveHook = resolve; }) : Promise.resolve({ success: true })),
    );
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const manager: SessionManager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      db: getDatabase(),
      ...(opts.deferredRepository ? { deferredNotificationRepository: opts.deferredRepository } : {}),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      embeddedAgentManager: {
        getEmbeddedAgent: (id: string) => (id === EMBEDDED_DEF.id ? EMBEDDED_DEF : undefined),
      },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo', pauseCommand: 'docker compose stop' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      executeHookCommand,
      readiness: { ...TEST_READINESS, ...opts.readiness },
      ensureMemoryDirFn: opts.ensureMemoryDirFn,
      spawnAsUserFn: opts.spawnAsUserFn,
    });
    return { manager, executeHookCommand, resolveHook: (r: HookResult = { success: true }) => resolveHook(r) };
  }

  async function createSession(manager: SessionManager, kind: 'agent' | 'embedded' = 'agent') {
    return manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
      ...(kind === 'embedded' ? { embeddedAgentId: EMBEDDED_DEF.id } : { agentId: 'claude-code' }),
    });
  }

  function workerOfType(session: { workers: Worker[] }, type: Worker['type']): Worker {
    const worker = session.workers.find((w) => w.type === type);
    if (!worker) throw new Error(`no ${type} worker`);
    return worker;
  }

  async function rowsOf(sessionId: string): Promise<DeferredWorkerNotificationRecord[]> {
    return new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);
  }

  async function holdPausing(manager: SessionManager, hook: { mock: { calls: unknown[] } }, sessionId: string) {
    const pause = manager.pauseSession(sessionId, 'user');
    await until(() => hook.mock.calls.length > 0);
    expect(manager.isPausing(sessionId)).toBe(true);
    // Wrapped: returning the promise itself would make the caller await the whole pause.
    return { pause };
  }

  /**
   * An agent PTY worker whose command injection is a deferred the test settles by hand.
   * `output(n)` feeds the same state WorkerManager's post-sentinel handler maintains
   * (bytes, last-chunk time, waiter notification); the real handler is tested in
   * worker-manager.test.ts.
   */
  async function pendingInjectionAgent(manager: SessionManager) {
    const session = await createSession(manager);
    const agent = workerOfType(session, 'agent');
    const internal = manager.getWorker(session.id, agent.id);
    if (!internal || internal.type !== 'agent') throw new Error('no internal agent worker');
    let inject: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      inject = () => {
        internal.commandInjected = true;
        internal.commandInjectedAt = Date.now();
        resolve();
      };
    });
    internal.commandInjection = { promise, resolve: () => inject() };
    const output = (bytes: number): void => {
      internal.postInjectionOutputBytes += bytes;
      internal.lastOutputAt = Date.now();
      for (const notify of [...internal.postInjectionOutputWaiters]) notify();
    };
    let ready = false;
    const track = (p: Promise<void>) => p.then(() => { ready = true; });
    return { session, agent, internal, inject, output, isReady: () => ready, track };
  }

  describe('the delivery seam', () => {
    it('a live session: types into an agent worker; a terminal worker is unsupported-worker and gets nothing, reply instructions included', async () => {
      // A zero readiness floor: the agent's terminal takes the notice at once.
      const { manager } = await setup({ readiness: { minOutputBytes: 0, settleMs: 0 } });
      const sender = await createSession(manager);
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      const ptyOfWorker = (workerId: string) => {
        const internal = manager.getWorker(session.id, workerId);
        const found = ptyFactory.instances.find((p) => internal && 'pty' in internal && p === internal.pty);
        if (!found) throw new Error('no PTY');
        return found;
      };
      const terminalBefore = ptyOfWorker(terminal.id).writtenData.length;

      const refused = await manager.deliverWorkerNotification(session.id, terminal.id, messageParams(), {
        replyToSessionId: sender.id,
      });
      const accepted = await manager.deliverWorkerNotification(session.id, agent.id, messageParams(), {
        replyToSessionId: sender.id,
      });

      expect(refused).toMatchObject({ ok: false, reason: 'unsupported-worker' });
      expect(accepted).toEqual({ ok: true });
      await settle();
      expect(ptyOfWorker(terminal.id).writtenData.length).toBe(terminalBefore);
      expect(ptyOfWorker(agent.id).writtenData.join('')).toContain('[internal:message]');
      // The row goes once the Enter has been written.
      await until(async () => (await rowsOf(session.id)).length === 0);
    });

    it('a paused session: an internal-message to its agent worker is stored with sender and source, and reported deferred', async () => {
      const { manager } = await setup();
      const target = await createSession(manager);
      const sender = await createSession(manager);
      const agent = workerOfType(target, 'agent');
      await manager.pauseSession(target.id, 'user');
      const writesBefore = ptyFactory.instances.reduce((n, p) => n + p.writtenData.length, 0);

      const params = messageParams('/messages/m1.md');
      const result = await manager.deliverWorkerNotification(target.id, agent.id, params, {
        replyToSessionId: sender.id,
        sourceId: '/messages/m1.md',
      });

      expect(result).toEqual({ ok: true, deferred: 'paused' });
      const rows = await rowsOf(target.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        sessionId: target.id,
        workerId: agent.id,
        kind: 'internal-message',
        sourceId: '/messages/m1.md',
        replyToSessionId: sender.id,
      });
      expect(JSON.parse(rows[0].paramsJson)).toEqual(params);
      // Nothing reached any PTY.
      expect(ptyFactory.instances.reduce((n, p) => n + p.writtenData.length, 0)).toBe(writesBefore);
    });

    it('discardDeferredNotifications removes only the entries of that source, of that session', async () => {
      const { manager } = await setup();
      const target = await createSession(manager);
      const other = await createSession(manager);
      for (const session of [target, other]) {
        await manager.pauseSession(session.id, 'user');
        for (const path of ['/messages/drop.md', '/messages/keep.md']) {
          await manager.deliverWorkerNotification(session.id, workerOfType(session, 'agent').id, messageParams(path), {
            sourceId: path,
          });
        }
      }

      await manager.discardDeferredNotifications(target.id, '/messages/drop.md');

      expect((await rowsOf(target.id)).map((r) => r.sourceId)).toEqual(['/messages/keep.md']);
      expect((await rowsOf(other.id)).map((r) => r.sourceId)).toEqual(['/messages/drop.md', '/messages/keep.md']);
    });

    it('a repository insert that throws returns deferral-failed (not not-found) and logs at error level', async () => {
      const failing: DeferredWorkerNotificationRepository = {
        insert: async () => { throw new Error('disk full'); },
        listBySession: async () => [],
        countBySession: async () => 0,
        deleteByIds: async () => 0,
      };
      const { manager } = await setup({ deferredRepository: failing });
      const target = await createSession(manager);
      const agent = workerOfType(target, 'agent');
      await manager.pauseSession(target.id, 'user');
      const errorSpy = spyOn(rootLogger, 'error');
      errorSpy.mockClear();
      try {
        const result = await manager.deliverWorkerNotification(target.id, agent.id, messageParams());

        expect(result).toEqual({ ok: false, error: 'disk full', reason: 'deferral-failed' });
        expect(errorSpy.mock.calls.some((c) => String(c[1]).startsWith('Failed to store a deferred notification'))).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('a paused session: internal-worker-interrupted to the parent is deferred, not not-found', async () => {
      const { manager } = await setup();
      const parent = await createSession(manager);
      const agent = workerOfType(parent, 'agent');
      await manager.pauseSession(parent.id, 'user');

      const result = await manager.deliverWorkerNotification(parent.id, agent.id, INTERRUPTED_PARAMS);

      expect(result).toEqual({ ok: true, deferred: 'paused' });
      expect((await rowsOf(parent.id)).map((r) => r.kind)).toEqual(['internal-worker-interrupted']);
    });

    it('a paused session: an agent worker and an embedded-agent worker are deferral targets too', async () => {
      const { manager } = await setup();
      const session = await createSession(manager, 'embedded');
      const agent = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Second' }))!;
      const embedded = workerOfType(session, 'embedded-agent');
      await manager.pauseSession(session.id, 'user');

      expect(await manager.deliverWorkerNotification(session.id, agent.id, messageParams())).toEqual({ ok: true, deferred: 'paused' });
      expect(await manager.deliverWorkerNotification(session.id, embedded.id, messageParams())).toEqual({ ok: true, deferred: 'paused' });
      expect((await rowsOf(session.id)).map((r) => r.workerId).sort()).toEqual([agent.id, embedded.id].sort());
    });

    it('a paused session: a terminal worker is not a deferral target and nothing is stored', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      await manager.pauseSession(session.id, 'user');

      expect(await manager.deliverWorkerNotification(session.id, terminal.id, messageParams())).toMatchObject({
        ok: false,
        reason: 'not-found',
      });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('a paused session: internal-timer is not stored, fails not-found and warns once naming the kind', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await manager.pauseSession(session.id, 'user');
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();

      try {
        const result = await manager.deliverWorkerNotification(session.id, agent.id, TIMER_PARAMS);

        expect(result).toMatchObject({ ok: false, reason: 'not-found' });
        expect(await rowsOf(session.id)).toHaveLength(0);
        const kindWarns = warnSpy.mock.calls.filter((c) => (c[0] as { kind?: string })?.kind === 'internal-timer');
        expect(kindWarns).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('a paused session: a live-only kind (internal-review-comment) is not stored and fails not-found', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await manager.pauseSession(session.id, 'user');

      const result = await manager.deliverWorkerNotification(session.id, agent.id, REVIEW_COMMENT_PARAMS);

      expect(result).toMatchObject({ ok: false, reason: 'not-found' });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('an unknown (e.g. deleted) session, an unknown worker and a git-diff worker all fail not-found with no row', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      await manager.pauseSession(session.id, 'user');
      // A paused session that also holds a git-diff worker.
      const withDiff = buildPersistedWorktreeSession({
        id: 'with-diff',
        repositoryId: 'repo-1',
        worktreeId: 'diff-branch',
        locationPath: '/test/path',
        dataScope: 'repository',
        dataScopeSlug: 'test-repo',
        serverPid: undefined,
        workers: [buildPersistedGitDiffWorker({ id: 'diff-worker' })],
      });
      await new SqliteSessionRepository(getDatabase()).save(withDiff);

      for (const [sessionId, workerId] of [
        ['no-such-session', 'w'],
        [session.id, 'no-such-worker'],
        ['with-diff', 'diff-worker'],
      ]) {
        const result = await manager.deliverWorkerNotification(sessionId, workerId, messageParams());
        expect(result).toMatchObject({ ok: false, reason: 'not-found' });
      }
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(await rowsOf('with-diff')).toHaveLength(0);
    });

    it('an orphaned session fails not-found with no row', async () => {
      const { manager } = await setup();
      await new SqliteSessionRepository(getDatabase()).save(
        buildPersistedWorktreeSession({
          id: 'orphan',
          repositoryId: 'repo-1',
          worktreeId: 'orphan-branch',
          locationPath: '/test/path',
          serverPid: undefined,
          recoveryState: 'orphaned',
          orphanedAt: 1,
          orphanedReason: 'missing_scope',
          workers: [buildPersistedAgentWorker({ id: 'orphan-agent' })],
        }),
      );

      const result = await manager.deliverWorkerNotification('orphan', 'orphan-agent', messageParams());

      expect(result).toMatchObject({ ok: false, reason: 'not-found' });
      expect(await rowsOf('orphan')).toHaveLength(0);
    });

    it('during pausing: a PTY target defers instead of failing pty-inactive', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      const result = await manager.deliverWorkerNotification(session.id, agent.id, messageParams());

      expect(result).toEqual({ ok: true, deferred: 'paused' });
      expect(await rowsOf(session.id)).toHaveLength(1);
      resolveHook();
      await pause;
    });

    it('during pausing: an embedded target defers instead of failing embedded-delivery-failed', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true });
      const session = await createSession(manager, 'embedded');
      const embedded = workerOfType(session, 'embedded-agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      const result = await manager.deliverWorkerNotification(session.id, embedded.id, messageParams());

      expect(result).toEqual({ ok: true, deferred: 'paused' });
      expect(await rowsOf(session.id)).toHaveLength(1);
      resolveHook();
      await pause;
    });

    it('during pausing: a kind that is not deferred keeps today\'s failure and stores nothing', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      const result = await manager.deliverWorkerNotification(session.id, agent.id, TIMER_PARAMS);

      expect(result).toMatchObject({ ok: false, reason: 'pty-inactive' });
      expect(await rowsOf(session.id)).toHaveLength(0);
      resolveHook();
      await pause;
    });

    it('the 101st stored notification evicts the oldest', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await manager.pauseSession(session.id, 'user');

      for (let i = 0; i < 101; i++) {
        setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)));
        await manager.deliverWorkerNotification(session.id, agent.id, messageParams(`/messages/${i}.md`), {
          sourceId: `/messages/${i}.md`,
        });
      }
      setSystemTime();

      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(100);
      expect(rows[0].sourceId).toBe('/messages/1.md');
      expect(rows.some((r) => r.sourceId === '/messages/0.md')).toBe(false);
    });

    it('a live session is untouched: the notification is written to its PTY and nothing is stored', async () => {
      // A mock agent never starts; with no output floor it counts as started, as a running agent does.
      const { manager } = await setup({ readiness: { minOutputBytes: 0, settleMs: 0 } });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');

      const result = await manager.deliverWorkerNotification(session.id, agent.id, messageParams());

      expect(result).toEqual({ ok: true });
      // The row goes once the Enter has been written.
      await until(async () => (await rowsOf(session.id)).length === 0);
    });
  });

  describe('waitForWorkerReady', () => {
    const FLOOR = TEST_READINESS.minOutputBytes;
    const SETTLE = TEST_READINESS.settleMs;
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    it('does NOT resolve before the injection, whatever the worker reads or emits', async () => {
      const { manager } = await setup();
      const { session, agent, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      output(FLOOR * 10);
      await wait(SETTLE * 2);
      expect(isReady()).toBe(false);
      void waiting;
    });

    it('does NOT resolve on injection + echo-sized output (below the floor), even long after the settle time', async () => {
      const { manager } = await setup();
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      inject();
      output(FLOOR - 1);
      await wait(SETTLE * 3);
      expect(isReady()).toBe(false);
      void waiting;
    });

    it('does NOT resolve at the floor while chunks keep coming inside the settle window (a spinner); resolves settleMs after the last chunk', async () => {
      const { manager } = await setup();
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      inject();
      const startedAt = Date.now();
      for (let i = 0; i < 6; i++) {
        output(FLOOR);
        await wait(SETTLE / 3);
      }
      expect(Date.now() - startedAt).toBeGreaterThan(SETTLE); // longer than one settle window in total
      expect(isReady()).toBe(false);

      const lastChunkAt = Date.now();
      await waiting;
      expect(Date.now() - lastChunkAt).toBeGreaterThanOrEqual(SETTLE / 3);
      expect(isReady()).toBe(true);
    });

    it('resolves for at least the floor followed by quiet, and not before the settle time has passed', async () => {
      const { manager } = await setup();
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      inject();
      output(FLOOR);
      await wait(SETTLE / 3);
      expect(isReady()).toBe(false);
      await waiting;
      expect(isReady()).toBe(true);
    });

    it('accumulates the floor across several chunks', async () => {
      const { manager } = await setup();
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      inject();
      for (let i = 0; i < 4; i++) output(FLOOR / 4);
      await waiting;
      expect(isReady()).toBe(true);
    });

    it('resolves at the cap with a warn when the floor is never reached', async () => {
      const { manager } = await setup({ readiness: { capMs: 40 } });
      const { session, agent, inject, output } = await pendingInjectionAgent(manager);
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();
      try {
        inject();
        output(FLOOR - 1);
        await manager.waitForWorkerReady(session.id, agent.id);
        expect(warnSpy.mock.calls.some((c) => String(c[1]).startsWith('Agent worker was not ready'))).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('resolves at the cap when the injection never happens', async () => {
      const { manager } = await setup({ readiness: { capMs: 30 } });
      const { session, agent } = await pendingInjectionAgent(manager);

      await manager.waitForWorkerReady(session.id, agent.id);
    });

    it('honors injected constants: a larger floor and a longer settle change when it resolves', async () => {
      const { manager } = await setup({ readiness: { minOutputBytes: FLOOR * 5, settleMs: SETTLE * 4 } });
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));

      inject();
      output(FLOOR * 2); // above the default test floor, below the injected one
      await wait(SETTLE * 2);
      expect(isReady()).toBe(false);
      output(FLOOR * 3);
      await wait(SETTLE * 2); // past the default settle, inside the injected one
      expect(isReady()).toBe(false);
      await waiting;
    });

    it('resolves when the worker exits before the sentinel (the exit clear settles the injection and the PTY is gone)', async () => {
      const { manager } = await setup();
      const { session, agent, internal, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));
      expect(isReady()).toBe(false);

      internal.pty = null; // what WorkerManager's exit handling does ...
      internal.commandInjection!.resolve(); // ... together with the exit clear
      await waiting;
      expect(isReady()).toBe(true);
    });

    it('resolves when the worker exits after the injection while it waits for output', async () => {
      const { manager } = await setup();
      const { session, agent, internal, inject, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));
      inject();
      await wait(5);
      expect(isReady()).toBe(false);

      internal.pty = null;
      for (const notify of [...internal.postInjectionOutputWaiters]) notify();
      await waiting;
      expect(isReady()).toBe(true);
    });

    it('resolves promptly, without the cap warn, when the worker is killed while it waits for the injection', async () => {
      const { manager } = await setup({ readiness: { capMs: 3000 } });
      const { session, agent, isReady, track } = await pendingInjectionAgent(manager);
      const waiting = track(manager.waitForWorkerReady(session.id, agent.id));
      await wait(10);
      expect(isReady()).toBe(false);
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();
      try {
        const startedAt = Date.now();
        await manager.deleteWorker(session.id, agent.id);
        await waiting;

        expect(Date.now() - startedAt).toBeLessThan(1500);
        expect(warnSpy.mock.calls.some((c) => String(c[1]).startsWith('Agent worker was not ready'))).toBe(false);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('resolves immediately for a terminal worker and for an embedded-agent worker', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      const embeddedSession = await createSession(manager, 'embedded');
      const embedded = workerOfType(embeddedSession, 'embedded-agent');

      await manager.waitForWorkerReady(session.id, terminal.id);
      await manager.waitForWorkerReady(embeddedSession.id, embedded.id);
    });

    it('production defaults: 1024 bytes, 3 s settle, 10 s under the floor, 60 s cap', () => {
      expect([
        WORKER_READY_MIN_OUTPUT_BYTES,
        WORKER_READY_SETTLE_MS,
        WORKER_READY_QUIET_UNDER_FLOOR_MS,
        WORKER_READY_CAP_MS,
      ]).toEqual([1024, 3000, 10_000, 60_000]);
    });

    it('the resume flush wait under the floor resolves at the quiet time, not at the cap, and logs that once', async () => {
      const { manager } = await setup({ readiness: { quietUnderFloorMs: 150 } });
      const { session, agent, inject, output, isReady, track } = await pendingInjectionAgent(manager);
      const infos = spyOn(rootLogger, 'info');
      const warns = spyOn(rootLogger, 'warn');
      infos.mockClear();
      warns.mockClear();
      try {
        const waiting = track(manager.waitForWorkerReady(session.id, agent.id));
        inject();
        output(FLOOR - 1);
        const lastChunkAt = Date.now();
        await wait(SETTLE + 20);
        expect(isReady()).toBe(false); // the short quiet time does not apply under the floor

        await waiting;
        await manager.waitForWorkerReady(session.id, agent.id);

        expect(Date.now() - lastChunkAt).toBeGreaterThanOrEqual(150 - 5);
        expect(warns.mock.calls.some((c) => String(c[1]).startsWith('Agent worker was not ready'))).toBe(false);
        const logged = infos.mock.calls.filter((c) => String(c[1]) === 'Agent terminal became ready under the output floor');
        expect(logged.map((c) => c[0])).toEqual([
          expect.objectContaining({ sessionId: session.id, workerId: agent.id, outputBytes: FLOOR - 1, minOutputBytes: FLOOR }),
        ]);
      } finally {
        infos.mockRestore();
        warns.mockRestore();
      }
    });
  });

  describe('flushDeferredNotifications', () => {
    /** Insert a stored notification straight into the real repository. */
    async function store(
      sessionId: string,
      workerId: string,
      createdAt: string,
      overrides: Partial<NewDeferredWorkerNotification> = {},
    ) {
        const params = messageParams(`/messages/${createdAt}.md`);
      await new SqliteDeferredWorkerNotificationRepository(getDatabase()).insert(
        {
          id: `row-${createdAt}-${workerId}`,
          sessionId,
          workerId,
          kind: 'internal-message',
          sourceId: `/messages/${createdAt}.md`,
          paramsJson: JSON.stringify(params),
          replyToSessionId: null,
          createdAt,
          ...overrides,
        },
        100,
      );
    }

    /** Replace the seam with a recorder (the flush calls `this.deliverWorkerNotification`). */
    function fakeSeam(manager: SessionManager, result: { ok: true } | { ok: false; error: string; reason: 'not-found' } = { ok: true }) {
      const calls: Array<{ workerId: string; params: PtyNotificationParams; sourceId?: string; fileExisted: boolean; rowsLeft: number }> = [];
      const seam = spyOn(manager, 'deliverWorkerNotification').mockImplementation(async (sessionId, workerId, params, opts) => {
        const path = (params.fields as { path?: string }).path ?? '';
        calls.push({
          workerId,
          params,
          sourceId: opts?.sourceId,
          fileExisted: fs.existsSync(path),
          rowsLeft: (await rowsOf(sessionId)).filter((r) => r.workerId === workerId).length,
        });
        return result;
      });
      return { calls, seam };
    }

    async function twoWorkerSession(manager: SessionManager) {
      spyOn(manager, 'waitForWorkerReady').mockResolvedValue();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const second = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Second' }))!;
      return { session, agent, second };
    }

    // Mutation: dropping the outbox-ownership filter of the flush fails this test, "only notices recorded
    // during the resume hold make no digest and no read-more file, and each arrives once" and "with both
    // kinds of rows, the digest and the read-more file hold only the paused-time ones"; in
    // notification-outbox.test.ts it fails "a notice sent while the resume flush is still running is
    // delivered once as itself, ahead of the digest".
    it('a notice submitted while the resume hold is up is delivered as itself, not folded into the paused-session digest', async () => {
      const { manager } = await setup({ readiness: { minOutputBytes: 0, settleMs: 0 } });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await manager.pauseSession(session.id, 'user');
      expect(await rowsOf(session.id)).toHaveLength(0);
      let finishWaiting: () => void = () => {};
      const waiting = new Promise<void>((resolve) => { finishWaiting = resolve; });
      const ready = spyOn(manager, 'waitForWorkerReady').mockImplementation(() => waiting);
      try {
        await manager.resumeSession(session.id);
        await until(() => ready.mock.calls.length > 0);
        // Positive control: the hold is up, so the notice is recorded and waits.
        expect(await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/held.md')))
          .toEqual({ ok: true, queued: true });

        finishWaiting();
        const written = () => ptyFactory.instances.flatMap((p) => p.writtenData).join('');
        await until(() => written().includes('/messages/held.md'));
        await until(async () => (await rowsOf(session.id)).length === 0);
        await settle();

        expect(written()).toContain('[internal:message]');
        expect(written()).not.toContain('[internal:paused-digest]');
      } finally {
        finishWaiting();
        ready.mockRestore();
      }
    });

    /** Resume a paused session and keep its readiness wait, and so the resume hold, up until `release`. */
    async function resumeHeld(manager: SessionManager, sessionId: string) {
      let release: () => void = () => {};
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const ready = spyOn(manager, 'waitForWorkerReady').mockImplementation(() => waiting);
      await manager.resumeSession(sessionId);
      await until(() => ready.mock.calls.length > 0);
      return { release, restore: () => { release(); ready.mockRestore(); } };
    }

    const written = () => ptyFactory.instances.flatMap((p) => p.writtenData).join('');
    const countOf = (needle: string) => written().split(needle).length - 1;
    const readMoreFiles = (manager: SessionManager, sessionId: string): string[] => {
      const dir = manager.getPathResolverForSessionId(sessionId)!.getDeferredDir();
      return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => `${dir}/${name}`) : [];
    };

    it('only notices recorded during the resume hold make no digest and no read-more file, and each arrives once', async () => {
      const { manager } = await setup({ readiness: { minOutputBytes: 0, settleMs: 0 } });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const second = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Second' }))!;
      await manager.pauseSession(session.id, 'user');
      const held = await resumeHeld(manager, session.id);
      try {
        for (const [workerId, file] of [[agent.id, '/messages/one.md'], [agent.id, '/messages/two.md'], [second.id, '/messages/three.md']]) {
          expect(await manager.deliverWorkerNotification(session.id, workerId, messageParams(file)))
            .toEqual({ ok: true, queued: true });
        }
        expect(countOf('[internal:message]')).toBe(0);

        held.release();
        await until(async () => (await rowsOf(session.id)).length === 0);
        await settle();

        for (const file of ['/messages/one.md', '/messages/two.md', '/messages/three.md']) {
          expect(countOf(`path=${file}`)).toBe(1);
        }
        expect(countOf('[internal:paused-digest]')).toBe(0);
        expect(readMoreFiles(manager, session.id)).toEqual([]);
      } finally {
        held.restore();
      }
    });

    it('with both kinds of rows, the digest and the read-more file hold only the paused-time ones', async () => {
      const { manager } = await setup({ readiness: { minOutputBytes: 0, settleMs: 0 } });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await manager.pauseSession(session.id, 'user');
      expect(await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/paused.md')))
        .toEqual({ ok: true, deferred: 'paused' });
      const held = await resumeHeld(manager, session.id);
      try {
        expect(await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/held.md')))
          .toEqual({ ok: true, queued: true });

        held.release();
        await until(() => written().includes('[internal:paused-digest]'));
        await until(async () => (await rowsOf(session.id)).length === 0);
        await settle();

        expect(countOf('[internal:paused-digest]')).toBe(1);
        expect(written()).toContain('count=1');
        // Delivered on its own, once; the paused-time notice appears once, as the digest's entry.
        expect(countOf('path=/messages/held.md')).toBe(1);
        expect(countOf('path=/messages/paused.md')).toBe(1);
        expect(countOf('[internal:message]')).toBe(2);
        const files = readMoreFiles(manager, session.id);
        expect(files).toHaveLength(1);
        const readMore = fs.readFileSync(files[0], 'utf-8');
        expect(readMore).toContain('/messages/paused.md');
        expect(readMore).not.toContain('/messages/held.md');
      } finally {
        held.restore();
      }
    });

    it('delivers exactly one internal-paused-digest per worker, in worker order, never one per row', async () => {
      const { manager } = await setup();
      const { session, agent, second } = await twoWorkerSession(manager);
      await store(session.id, second.id, '2026-01-01T00:00:01.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:03.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:04.000Z');
      const { calls } = fakeSeam(manager);

      await manager.flushDeferredNotifications(session.id, '2026-01-01T00:00:00.000Z');

      expect(calls.map((c) => [c.workerId, c.params.kind])).toEqual([
        [agent.id, 'internal-paused-digest'],
        [second.id, 'internal-paused-digest'],
      ]);
      expect(calls.map((c) => (c.params.fields as { count: string }).count)).toEqual(['3', '1']);
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('writes the read-more file BEFORE deleting any row, and every digest names that file', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let deferredDir = '';
      const filesAtDelete: string[][] = [];
      const recording: DeferredWorkerNotificationRepository = {
        insert: (row, cap) => real.insert(row, cap),
        listBySession: (sessionId) => real.listBySession(sessionId),
        countBySession: (sessionId) => real.countBySession(sessionId),
        deleteByIds: async (ids) => {
          filesAtDelete.push(fs.existsSync(deferredDir) ? fs.readdirSync(deferredDir) : []);
          return real.deleteByIds(ids);
        },
      };
      const { manager } = await setup({ deferredRepository: recording });
      const { session, agent, second } = await twoWorkerSession(manager);
      deferredDir = manager.getPathResolverForSessionId(session.id)!.getDeferredDir();
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, second.id, '2026-01-01T00:00:03.000Z');
      const { calls } = fakeSeam(manager);

      await manager.flushDeferredNotifications(session.id, '2026-01-01T00:00:00.000Z');

      // One delete per worker, and the file was already there for the FIRST one.
      expect(filesAtDelete).toHaveLength(2);
      expect(filesAtDelete[0]).toHaveLength(1);
      const paths = calls.map((c) => (c.params.fields as { path: string }).path);
      expect(new Set(paths).size).toBe(1);
      expect(paths[0]).toBe(`${deferredDir}/${filesAtDelete[0][0]}`);
      expect(calls.every((c) => c.sourceId === paths[0])).toBe(true);
      expect(calls.every((c) => c.fileExisted)).toBe(true);
      const file = fs.readFileSync(paths[0], 'utf-8');
      expect(file).toContain('/messages/2026-01-01T00:00:02.000Z.md');
      expect(file).toContain('/messages/2026-01-01T00:00:03.000Z.md');
    });

    it('writes the read-more file atomically through the trusted writer: the final content is there and no .tmp residue remains', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      const { calls } = fakeSeam(manager);
      const deferredDir = manager.getPathResolverForSessionId(session.id)!.getDeferredDir();

      await manager.flushDeferredNotifications(session.id, '2026-01-01T00:00:00.000Z');

      const names = fs.readdirSync(deferredDir);
      expect(names).toHaveLength(1);
      expect(names[0]).not.toMatch(/\.tmp$/);
      expect(fs.readFileSync(`${deferredDir}/${names[0]}`, 'utf-8')).toContain('/messages/2026-01-01T00:00:02.000Z.md');
      expect(calls).toHaveLength(1);
    });

    it('a failing rename of the read-more file leaves no .tmp, delivers nothing and keeps the rows', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      const { calls } = fakeSeam(manager);
      const deferredDir = manager.getPathResolverForSessionId(session.id)!.getDeferredDir();
      const rename = spyOn(fsPromises, 'rename').mockRejectedValue(new Error('rename refused'));
      try {
        await manager.flushDeferredNotifications(session.id);
      } finally {
        rename.mockRestore();
      }

      expect(fs.existsSync(deferredDir) ? fs.readdirSync(deferredDir) : []).toEqual([]);
      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('does not delete any row when the read-more file cannot be written', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      const { calls } = fakeSeam(manager);
      // A regular file where the deferred directory has to be created.
      const resolver = manager.getPathResolverForSessionId(session.id)!;
      fs.mkdirSync(resolver.getTrustedRoot(), { recursive: true });
      fs.writeFileSync(resolver.getDeferredDir(), 'in the way');

      await manager.flushDeferredNotifications(session.id);

      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('logs a failed delivery at warn with the reason, and the rows stay deleted', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      fakeSeam(manager, { ok: false, error: 'gone', reason: 'not-found' });
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();

      try {
        await manager.flushDeferredNotifications(session.id);

        const warn = warnSpy.mock.calls.find((c) => String(c[1]).startsWith('Failed to deliver the paused-session digest'));
        expect(warn?.[0]).toMatchObject({ reason: 'not-found', workerId: agent.id });
        expect(await rowsOf(session.id)).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns at once when a pause is in flight: no seam call, rows intact', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true });
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      const { calls } = fakeSeam(manager);
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      await manager.flushDeferredNotifications(session.id);

      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(1);
      resolveHook();
      await pause;
    });

    it('with zero rows makes no seam call but still waits for an agent PTY worker to be ready', async () => {
      const { manager } = await setup();
      const { session, inject, output } = await pendingInjectionAgent(manager);
      const { calls } = fakeSeam(manager);
      let done = false;
      const flush = manager.flushDeferredNotifications(session.id).then(() => { done = true; });

      await settle();
      expect(done).toBe(false);

      inject();
      output(TEST_READINESS.minOutputBytes);
      await flush;
      expect(done).toBe(true);
      expect(calls).toHaveLength(0);
      expect(fs.existsSync(manager.getPathResolverForSessionId(session.id)!.getDeferredDir())).toBe(false);
    });

    it('delivers to an agent PTY worker only after it is ready, and does not wait for an embedded-agent worker', async () => {
      const { manager } = await setup();
      const { session, agent, inject, output } = await pendingInjectionAgent(manager);
      const embedded = (await manager.createWorker(session.id, { type: 'embedded-agent', embeddedAgentId: EMBEDDED_DEF.id, name: 'Embedded' }))!;
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, embedded.id, '2026-01-01T00:00:03.000Z');
      const order: string[] = [];
      spyOn(manager, 'deliverWorkerNotification').mockImplementation(async (_s, workerId) => {
        order.push(`deliver:${workerId === agent.id ? 'agent' : 'embedded'}`);
        return { ok: true };
      });
      const flush = manager.flushDeferredNotifications(session.id);

      await settle();
      expect(order).toEqual([]);

      inject();
      output(TEST_READINESS.minOutputBytes);
      order.push('ready');
      await flush;
      expect(order).toEqual(['ready', 'deliver:agent', 'deliver:embedded']);
    });

    it('a session whose only capable worker is an embedded agent needs no activity: the flush completes at once', async () => {
      const { manager } = await setup();
      const session = await createSession(manager, 'embedded');
      await store(session.id, workerOfType(session, 'embedded-agent').id, '2026-01-01T00:00:03.000Z');
      const { calls } = fakeSeam(manager);

      await manager.flushDeferredNotifications(session.id);

      expect(calls).toHaveLength(1);
    });

    it('discards the stored rows of a terminal worker: no digest entry, none in the read-more file, one log line without params', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      await store(session.id, terminal.id, '2026-01-01T00:00:01.000Z');
      await store(session.id, terminal.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:03.000Z');
      const { calls } = fakeSeam(manager);
      const infoSpy = spyOn(rootLogger, 'info');
      infoSpy.mockClear();
      try {
        await manager.flushDeferredNotifications(session.id);

        expect(calls.map((c) => [c.workerId, (c.params.fields as { count: string }).count])).toEqual([[agent.id, '1']]);
        const readMore = fs.readFileSync((calls[0].params.fields as { path: string }).path, 'utf-8');
        expect(readMore).toContain('/messages/2026-01-01T00:00:03.000Z.md');
        expect(readMore).not.toContain('/messages/2026-01-01T00:00:01.000Z.md');
        expect(readMore).not.toContain('/messages/2026-01-01T00:00:02.000Z.md');
        expect(await rowsOf(session.id)).toHaveLength(0);
        const lines = infoSpy.mock.calls.filter((c) => String(c[1]).startsWith('Discarded stored notifications'));
        expect(lines.map((c) => c[0] as unknown)).toEqual([{ sessionId: session.id, count: 2, workerIds: [terminal.id] }]);
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('a terminal-only session: the flush completes without any activity, delivers nothing and removes the row', async () => {
      const { manager } = await setup();
      manager.setGlobalActivityCallback(() => {});
      const session = await createSession(manager);
      await manager.deleteWorker(session.id, workerOfType(session, 'agent').id);
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      await store(session.id, terminal.id, '2026-01-01T00:00:03.000Z');
      const { calls } = fakeSeam(manager);

      await manager.flushDeferredNotifications(session.id);

      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(fs.existsSync(manager.getPathResolverForSessionId(session.id)!.getDeferredDir())).toBe(false);
    });

    it('leaves the rows when a pause begins while it waits for readiness', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true });
      const { session, agent, inject, output } = await pendingInjectionAgent(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      const { calls } = fakeSeam(manager);
      const flush = manager.flushDeferredNotifications(session.id);
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      inject();
      output(TEST_READINESS.minOutputBytes);
      await flush;

      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(1);
      resolveHook();
      await pause;
    });

    it('a flush made stale by a pause + resume during its readiness wait delivers nothing and leaves the rows to the resume flush', async () => {
      const { manager } = await setup();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      // The first readiness wait (the soon-stale flush) and the second (the resume's own flush) are held by hand.
      const gates: Array<() => void> = [];
      spyOn(manager, 'waitForWorkerReady').mockImplementation(
        () => new Promise<void>((resolve) => { gates.push(resolve); }),
      );
      const { calls } = fakeSeam(manager);
      const liveBefore = manager.getWorker(session.id, agent.id);
      const staleFlush = manager.flushDeferredNotifications(session.id);
      await until(() => gates.length === 1);

      await manager.pauseSession(session.id, 'user');
      await manager.resumeSession(session.id);
      await until(() => gates.length === 2);
      // Positive control: the cycle really replaced the in-memory session object.
      expect(manager.getWorker(session.id, agent.id)).not.toBe(liveBefore);

      gates[0]();
      await staleFlush;
      expect(calls).toHaveLength(0);
      expect(await rowsOf(session.id)).toHaveLength(1);

      gates[1]();
      await until(() => calls.length === 1);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(calls).toHaveLength(1);
    });

    it('a corrupt row is skipped with a warn but still deleted; the valid ones are delivered', async () => {
      const { manager } = await setup();
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:03.000Z', { kind: 'not-a-known-kind' as never });
      const { calls } = fakeSeam(manager);

      await manager.flushDeferredNotifications(session.id);

      expect(calls).toHaveLength(1);
      expect((calls[0].params.fields as { count: string }).count).toBe('1');
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('digest race: a pause that begins between the row delete and the digest delivery stores the digest itself as ONE row', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let onDelete: () => Promise<void> = async () => {};
      const racing: DeferredWorkerNotificationRepository = {
        insert: (row, cap) => real.insert(row, cap),
        listBySession: (sessionId) => real.listBySession(sessionId),
        countBySession: (sessionId) => real.countBySession(sessionId),
        deleteByIds: async (ids) => {
          const deleted = await real.deleteByIds(ids);
          await onDelete();
          return deleted;
        },
      };
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true, deferredRepository: racing });
      const { session, agent } = await twoWorkerSession(manager);
      await store(session.id, agent.id, '2026-01-01T00:00:02.000Z');
      await store(session.id, agent.id, '2026-01-01T00:00:03.000Z');
      let pause: Promise<unknown> | undefined;
      onDelete = async () => {
        pause = manager.pauseSession(session.id, 'user');
        await until(() => executeHookCommand.mock.calls.length > 0);
      };

      await manager.flushDeferredNotifications(session.id);

      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].kind).toBe('internal-paused-digest');
      expect(rows[0].sourceId).toContain('/deferred/');
      expect((JSON.parse(rows[0].paramsJson) as { fields: { count: string } }).fields.count).toBe('2');
      resolveHook();
      await pause;
    });

    it('a schedule that came due during the pause fires after the digest (seam sequence: digest, then timer)', async () => {
      const { manager } = await setup();
      spyOn(manager, 'waitForWorkerReady').mockResolvedValue();
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      // A timer whose remaining wait is 0 fires on the next macrotask after its resume.
      manager.registerPauseParticipant('due-timer', {
        suspend: () => {},
        resume: (id) => { setTimeout(() => { void manager.deliverWorkerNotification(id, agent.id, TIMER_PARAMS); }, 0); },
      });
      await manager.pauseSession(session.id, 'user');
      await manager.deliverWorkerNotification(session.id, agent.id, messageParams());
      const sequence: string[] = [];
      const seam = manager.deliverWorkerNotification.bind(manager);
      spyOn(manager, 'deliverWorkerNotification').mockImplementation(async (s, w, params, opts) => {
        const result = await seam(s, w, params, opts);
        sequence.push(params.kind);
        return result;
      });

      await manager.resumeSession(session.id);
      await until(() => sequence.length >= 2);

      expect(sequence).toEqual(['internal-paused-digest', 'internal-timer']);
    });
  });

  // Reach, each change alone:
  // - the pausing branch storing without the outbox: 'delivers it once', 'delivers two notices', 'delivers
  //   the notices of two workers', 'answers queued', 'keeps the row and file'.
  // - recording through `submit` (the worker's chain): 'records the notice while a delivery', 'answers
  //   queued', 'keeps the row and file'.
  // - no kick, answering `paused` after the failed pause, or owning before the insert: 'answers queued',
  //   'keeps the row and file'.
  // - owning whatever `stillOwned` says: 'leaves a notice whose record finished after the pause completed',
  //   'leaves to the digest a notice whose record finished after the session left memory'.
  // - also owning while the pause is still settling: 'leaves to the digest a notice whose record finished
  //   after the session left memory'.
  // - not handing `onSubmitted` over: 'keeps the row and file'.
  describe('notices recorded while a pause is in flight', () => {
    const written = () => ptyFactory.instances.flatMap((p) => p.writtenData).join('');
    const countOf = (needle: string) => written().split(needle).length - 1;
    const outboxOf = (manager: SessionManager): NotificationOutbox => manager['notificationOutbox']!;
    type Send = (workerId: string, file: string) => Promise<void>;

    /** The real repository, with every insert held until `release`. */
    function gatedInsert() {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const state = { started: 0, release };
      const repository: DeferredWorkerNotificationRepository = {
        insert: async (row, cap, neverEvictFrom) => {
          state.started += 1;
          await gate;
          return real.insert(row, cap, neverEvictFrom);
        },
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      return { repository, state };
    }

    /** The pause's own save throws, so the pause fails after its PTYs were killed and the session stays live. */
    async function failingPause(
      during: (send: Send, workerIds: string[], manager: SessionManager, sessionId: string) => Promise<void>,
      workers = 1,
      deferredRepository?: DeferredWorkerNotificationRepository,
    ) {
      const original = SqliteSessionRepository.prototype.save;
      const save = spyOn(SqliteSessionRepository.prototype, 'save').mockImplementation(function (
        this: SqliteSessionRepository, persisted, executor,
      ) {
        if (persisted.pausedAt) return Promise.reject(new Error('save failed'));
        return original.call(this, persisted, executor);
      });
      try {
        const { manager, executeHookCommand, resolveHook } = await setup({
          holdPause: true, deferredRepository, readiness: { minOutputBytes: 0, settleMs: 0 },
        });
        const session = await createSession(manager);
        const workerIds = [workerOfType(session, 'agent').id];
        if (workers > 1) {
          workerIds.push((await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Second' }))!.id);
        }
        const { pause } = await holdPausing(manager, executeHookCommand, session.id);
        await during(async (workerId, file) => {
          expect(await manager.deliverWorkerNotification(session.id, workerId, messageParams(file)))
            .toEqual({ ok: true, deferred: 'paused' });
        }, workerIds, manager, session.id);
        resolveHook();
        await expect(pause).rejects.toThrow('save failed');
        expect(manager.getSession(session.id)).toBeDefined();
        return { manager, sessionId: session.id, workerIds };
      } finally {
        save.mockRestore();
      }
    }

    /** The failed pause killed the terminals: what waited is delivered once they are back. */
    async function restore(manager: SessionManager, sessionId: string, workerIds: string[]) {
      for (const workerId of workerIds) await manager.restoreWorker(sessionId, workerId);
      await until(async () => (await rowsOf(sessionId)).length === 0);
      await settle();
    }

    it('delivers it once the pause has failed, with no resume', async () => {
      const { manager, sessionId, workerIds } = await failingPause(async (send, [worker]) => {
        await send(worker, '/messages/failed.md');
      });
      expect(await rowsOf(sessionId)).toHaveLength(1);

      await restore(manager, sessionId, workerIds);

      expect(countOf('path=/messages/failed.md')).toBe(1);
      expect(countOf('[internal:paused-digest]')).toBe(0);
    });

    it('delivers two notices to one worker in arrival order', async () => {
      const { manager, sessionId, workerIds } = await failingPause(async (send, [worker]) => {
        await send(worker, '/messages/first.md');
        await send(worker, '/messages/second.md');
      });

      await restore(manager, sessionId, workerIds);

      expect(countOf('path=/messages/first.md')).toBe(1);
      expect(countOf('path=/messages/second.md')).toBe(1);
      expect(written().indexOf('path=/messages/first.md')).toBeLessThan(written().indexOf('path=/messages/second.md'));
    });

    it('delivers the notices of two workers', async () => {
      const { manager, sessionId, workerIds } = await failingPause(async (send, [first, second]) => {
        await send(first, '/messages/one.md');
        await send(second, '/messages/two.md');
      }, 2);

      await restore(manager, sessionId, workerIds);

      expect(countOf('path=/messages/one.md')).toBe(1);
      expect(countOf('path=/messages/two.md')).toBe(1);
    });

    it('with no notice during a failed pause, delivers nothing and leaves no retry', async () => {
      const { manager, sessionId, workerIds } = await failingPause(async () => {});

      await restore(manager, sessionId, workerIds);

      expect(written()).not.toContain('[internal:message]');
      expect(await rowsOf(sessionId)).toHaveLength(0);
      expect(outboxOf(manager).pendingRetryCount()).toBe(0);
    });

    it('a completed pause leaves the notice to the resume digest, which carries it once', async () => {
      const { manager, executeHookCommand, resolveHook } = await setup({
        holdPause: true, readiness: { minOutputBytes: 0, settleMs: 0 },
      });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);
      await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/kept.md'));
      resolveHook();
      await pause;

      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();

      expect(countOf('[internal:paused-digest]')).toBe(1);
      expect(countOf('path=/messages/kept.md')).toBe(1);
    });

    // The delivery in flight starts the dormant worker, and the start never gets its memory directory.
    it('records the notice while a delivery to the same worker is still in flight', async () => {
      let finishStart!: () => void;
      const starting = new Promise<undefined>((resolve) => { finishStart = () => resolve(undefined); });
      const ensureMemoryDirFn = mock<EnsureMemoryDirFn>(() => starting);
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true, ensureMemoryDirFn });
      // A start needs an owner to mint its MCP token for.
      const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(9601, 'starting-owner', '/home/starting-owner');
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'owned', embeddedAgentId: EMBEDDED_DEF.id },
        { createdBy: owner.id },
      );
      const embedded = workerOfType(session, 'embedded-agent');
      let bound: ReturnType<typeof setTimeout> | undefined;
      try {
        const first = manager.deliverWorkerNotification(session.id, embedded.id, messageParams('/messages/busy.md'));
        await until(() => ensureMemoryDirFn.mock.calls.length === 1);
        const { pause } = await holdPausing(manager, executeHookCommand, session.id);

        const during = manager.deliverWorkerNotification(session.id, embedded.id, messageParams('/messages/during.md'));
        // The bound only ends a call that is stuck behind the delivery.
        const answered = await Promise.race([
          during,
          new Promise<'blocked'>((resolve) => { bound = setTimeout(() => resolve('blocked'), 1000); }),
        ]);

        expect(answered).toEqual({ ok: true, deferred: 'paused' });
        expect((await rowsOf(session.id)).map((r) => r.paramsJson).join()).toContain('/messages/during.md');
        // Released while the pause is in flight, so the start is refused and nothing is spawned.
        finishStart();
        await first;
        resolveHook();
        await pause;
      } finally {
        clearTimeout(bound);
        finishStart();
        resolveHook();
      }
    });

    it('an embedded start still under way when the server shuts down spawns no process and logs no error', async () => {
      const asked = Promise.withResolvers<void>();
      const memory = Promise.withResolvers<undefined>();
      const spawn = mock<SpawnAsUserFn>(() => {
        throw new Error('a process was spawned');
      });
      const { manager } = await setup({
        spawnAsUserFn: spawn,
        ensureMemoryDirFn: () => {
          asked.resolve();
          return memory.promise;
        },
      });
      const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(9602, 'stopping-owner', '/home/stopping-owner');
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'stopping', embeddedAgentId: EMBEDDED_DEF.id },
        { createdBy: owner.id },
      );
      const embedded = workerOfType(session, 'embedded-agent');
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        const start = manager.activateEmbeddedAgentWorker(session.id, embedded.id);
        start.catch(() => {});
        await asked.promise;
        manager.dispose();
        memory.resolve(undefined);

        await expect(start).rejects.toBeInstanceOf(ServerStoppingError);
        expect(spawn).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('a resume whose embedded start meets the shutdown answers with the shutdown and leaves the session paused', async () => {
      const asked = Promise.withResolvers<void>();
      const memory = Promise.withResolvers<undefined>();
      const spawn = mock<SpawnAsUserFn>(() => {
        throw new Error('a process was spawned');
      });
      const { manager } = await setup({
        spawnAsUserFn: spawn,
        ensureMemoryDirFn: () => {
          asked.resolve();
          return memory.promise;
        },
      });
      const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(9603, 'resuming-owner', '/home/resuming-owner');
      // The prompt is not delivered yet, so the resume starts the embedded agent.
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'resumed', embeddedAgentId: EMBEDDED_DEF.id, initialPrompt: 'begin' },
        { createdBy: owner.id },
      );
      await manager.pauseSession(session.id, 'user');

      const resume = manager.resumeSession(session.id);
      resume.catch(() => {});
      await asked.promise;
      manager.dispose();
      memory.resolve(undefined);

      await expect(resume).rejects.toBeInstanceOf(ServerStoppingError);
      expect(spawn).not.toHaveBeenCalled();
      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('answers deferral-failed when the record during a pause fails', async () => {
      const failing: DeferredWorkerNotificationRepository = {
        insert: async () => { throw new Error('disk full'); },
        listBySession: async () => [],
        countBySession: async () => 0,
        deleteByIds: async () => 0,
      };
      const { manager, executeHookCommand, resolveHook } = await setup({ holdPause: true, deferredRepository: failing });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, messageParams()))
        .toEqual({ ok: false, error: 'disk full', reason: 'deferral-failed' });
      resolveHook();
      await pause;
    });

    it('leaves a notice whose record finished after the pause completed to the digest, once', async () => {
      const { repository, state } = gatedInsert();
      const { manager, executeHookCommand, resolveHook } = await setup({
        holdPause: true, deferredRepository: repository, readiness: { minOutputBytes: 0, settleMs: 0 },
      });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      const { pause } = await holdPausing(manager, executeHookCommand, session.id);
      const sent = manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/inserting.md'));
      await until(() => state.started === 1);
      resolveHook();
      await pause;
      expect(manager.getSession(session.id)).toBeUndefined();
      state.release();

      expect(await sent).toEqual({ ok: true, deferred: 'paused' });
      const [row] = await rowsOf(session.id);
      expect(outboxOf(manager).owns(row.id)).toBe(false);

      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();

      expect(countOf('[internal:paused-digest]')).toBe(1);
      expect(countOf('path=/messages/inserting.md')).toBe(1);
    });

    it('leaves to the digest a notice whose record finished after the session left memory, before the pause settled', async () => {
      const { repository, state } = gatedInsert();
      const { manager, executeHookCommand, resolveHook } = await setup({
        holdPause: true, deferredRepository: repository, readiness: { minOutputBytes: 0, settleMs: 0 },
      });
      const session = await createSession(manager);
      const agent = workerOfType(session, 'agent');
      // The pause service has finished; the manager has not yet been told.
      const service = manager['sessionPauseResumeService'];
      const original = service.pauseSession.bind(service);
      let settlePause!: () => void;
      const settled = new Promise<void>((resolve) => { settlePause = resolve; });
      const held = spyOn(service, 'pauseSession').mockImplementation(async (...args) => {
        const outcome = await original(...args);
        await settled;
        return outcome;
      });
      try {
        const { pause } = await holdPausing(manager, executeHookCommand, session.id);
        const sent = manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/between.md'));
        await until(() => state.started === 1);
        resolveHook();
        await until(() => manager.getSession(session.id) === undefined);
        expect(manager.isPausing(session.id)).toBe(true);
        state.release();

        expect(await sent).toEqual({ ok: true, deferred: 'paused' });
        const [row] = await rowsOf(session.id);
        expect(outboxOf(manager).owns(row.id)).toBe(false);
        settlePause();
        await pause;
      } finally {
        settlePause();
        held.mockRestore();
      }

      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();

      expect(countOf('[internal:paused-digest]')).toBe(1);
      expect(countOf('path=/messages/between.md')).toBe(1);
    });

    it('answers queued for a record that finished after the pause failed, and delivers it once with no resume', async () => {
      const { repository, state } = gatedInsert();
      let sent!: Promise<unknown>;
      const { manager, sessionId, workerIds } = await failingPause(async (_send, [worker], current, id) => {
        sent = current.deliverWorkerNotification(id, worker, messageParams('/messages/slow.md'));
        await until(() => state.started === 1);
      }, 1, repository);
      // The terminal is back before the record is: only the record's own kick can deliver it now.
      await manager.restoreWorker(sessionId, workerIds[0]);
      state.release();

      expect(await sent).toEqual({ ok: true, queued: true });
      await until(async () => (await rowsOf(sessionId)).length === 0);
      await settle();
      expect(countOf('path=/messages/slow.md')).toBe(1);
      expect(countOf('[internal:paused-digest]')).toBe(0);
    });

    it('keeps the row and file of a sender that requires a running session, when the pause failed', async () => {
      const { repository, state } = gatedInsert();
      const removeMessageFile = mock(async (_path: string) => {});
      const onSubmitted = mock(() => {});
      let stored!: Promise<void>;
      const { manager, sessionId, workerIds } = await failingPause(async (_send, [worker], current, id) => {
        stored = sendConversionMessage(
          {
            getLiveResolver: (target) => current.getPathResolverForSessionId(target),
            resolvePausedMessageTarget: (target) => current.resolvePausedMessageTarget(target),
            sendMessage: async () => ({ messageId: 'm1', path: '/messages/conversion.md' }),
            deliverWorkerNotification: current.deliverWorkerNotification.bind(current),
            discardDeferredNotifications: current.discardDeferredNotifications.bind(current),
            removeMessageFile,
          },
          id, worker, 'prepare', { requireRunning: true, onSubmitted },
        ).stored;
        stored.catch(() => {});
        await until(() => state.started === 1);
      }, 1, repository);
      await manager.restoreWorker(sessionId, workerIds[0]);
      state.release();

      await stored;
      await until(async () => (await rowsOf(sessionId)).length === 0);
      await settle();
      expect(countOf('path=/messages/conversion.md')).toBe(1);
      expect(removeMessageFile).not.toHaveBeenCalled();
      await until(() => onSubmitted.mock.calls.length === 1);
    });
  });

  it('keeps one waiting restart instruction however often the agent is started before it can take it', async () => {
    const { manager } = await setup({ readiness: { capMs: 60_000, quietUnderFloorMs: 60_000 } });
    const session = await createSession(manager);
    const agent = workerOfType(session, 'agent');
    const notices = createRestartNotices(manager);

    await notices.deliverRestartNotice(session.id, agent.id, 'watch', 'FIRST', 'server-restart');
    for (const prompt of ['SECOND', 'THIRD', 'FOURTH']) {
      await notices.deliverRestartNotice(session.id, agent.id, 'watch', prompt, 'agent-relaunch');
    }

    const rows = await rowsOf(session.id);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).toContain('FOURTH');
    expect(JSON.stringify(rows[0])).toContain('sent because the agent ended unexpectedly and was started again');
  });
});

/** In-memory stand-in for the boot test, where the session store is the JSON file (no database foreign keys). */
class FakeDeferredRepository implements DeferredWorkerNotificationRepository {
  rows: DeferredWorkerNotificationRecord[] = [];
  async insert(row: NewDeferredWorkerNotification): Promise<void> { this.rows.push(row); }
  async listBySession(sessionId: string) { return this.rows.filter((r) => r.sessionId === sessionId); }
  async deleteByIds(ids: string[]) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !ids.includes(r.id));
    return before - this.rows.length;
  }
  async countBySession(sessionId: string) { return this.rows.filter((r) => r.sessionId === sessionId).length; }
}

describe('SessionManager: auto-resume at server start flushes deferred notifications', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/path/to/worktree/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    ptyFactory.reset();
    fs.writeFileSync(`${TEST_CONFIG_DIR}/agents.json`, JSON.stringify([]));
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  it('delivers one digest to an agent worker of an auto-resumed session and removes the rows', async () => {
    // A server pid that is not alive: the session is picked up for auto-resume.
    fs.writeFileSync(
      `${TEST_CONFIG_DIR}/sessions.json`,
      JSON.stringify([
        buildPersistedWorktreeSession({
          id: 'boot-session',
          locationPath: '/path/to/worktree',
          repositoryId: 'repo-1',
          dataScope: 'repository',
          dataScopeSlug: 'test-repo',
          serverPid: 424242,
          workers: [buildPersistedAgentWorker({ id: 'boot-agent', pid: 1 })],
        }),
      ]),
    );
    const repository = new FakeDeferredRepository();
    await repository.insert({
      id: 'r1',
      sessionId: 'boot-session',
      workerId: 'boot-agent',
      kind: 'internal-message',
      sourceId: '/messages/m.md',
      paramsJson: JSON.stringify(messageParams('/messages/m.md')),
      replyToSessionId: null,
      createdAt: '2026-01-01T00:00:02.000Z',
    });
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));

    await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository: await createTestSessionRepository(),
      deferredNotificationRepository: repository,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({ mapping: () => ({ name: 'test-repo', path: '/test/repo' }) }),
      pathExists: async () => true,
      readiness: { minOutputBytes: 0, settleMs: 0, capMs: 150 },
    });

    // The row predates this server run, so no outbox owns it: it belongs to the startup digest.
    await until(() => repository.rows.length === 0);
    const written = ptyFactory.instances.flatMap((p) => p.writtenData).join('');
    expect(written).toContain('[internal:paused-digest]');
    expect(written).toContain('count=1');
  });
});


/**
 * The queue of a busy embedded worker across pause, deletion, conversion and
 * restart (#2472), over the real service and the real deferred repository.
 *
 * All eight failed with the production files of 66fdf1f1. On behavior:
 * - "a mid-turn pause stores both in order, and the resume digest carries each once"
 * - "an entry that fails to store at a pause is delivered once by the next activation"
 * - "a kind the pause disposition drops is dropped at the hand-over too"
 * - "a restart to another embedded definition delivers the queue once to the new process"
 * Only because `getHeldNotificationCount` did not exist there:
 * - "deleting the worker discards its held notifications"
 * - "deleting the session discards the held notifications"
 * - "force-deleting a paused session discards what was held before the pause"
 * - "restarting the worker as a terminal agent discards its held notifications"
 * Each of those four fails when its own discard call is removed.
 * (The resume case below records its own result.)
 */
describe('SessionManager: a queued notification of an embedded worker across a stop (#2472)', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/path/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    setSystemTime();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  const OTHER_DEF = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model' };

  /** Loop processes that cancel their turn (`turn-error`, `idle`) and exit when told to shut down. */
  function fakeLoops() {
    /** While `holdExit` is true a shutdown is only recorded; `release` then completes it. */
    const stop: { holdExit: boolean; release?: () => void } = { holdExit: false };
    const children: Array<{ texts: string[]; ids: string[]; push: (event: object) => void; exit: () => void }> = [];
    const spawn: SpawnAsUserFn = () => {
      let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
      let stderrController!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutController = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrController = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      const texts: string[] = [];
      const ids: string[] = [];
      const push = (event: object) => stdoutController.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      let gone = false;
      const exit = () => {
        if (gone) return;
        gone = true;
        stdoutController.close();
        stderrController.close();
        resolveExited(0);
      };
      const stdin: FakeFileSink = {
        write: (chunk) => {
          const command = JSON.parse(String(chunk)) as { type: string; id?: string; text?: string };
          if (command.type === 'user-message') {
            texts.push(command.text ?? '');
            ids.push(command.id ?? '');
          }
          if (command.type === 'shutdown') {
            const finish = () => {
              const turnId = ids.at(-1);
              if (turnId !== undefined) push({ v: 1, type: 'turn-error', turnId, message: 'turn canceled' });
              push({ v: 1, type: 'state', state: 'idle' });
              exit();
            };
            if (stop.holdExit) stop.release = finish;
            else finish();
          }
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      children.push({ texts, ids, push, exit });
      const subprocess: FakeSubprocess = { pid: 7000 + children.length, exited, stdin, stdout, stderr, kill: exit };
      return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
    };
    return { children, spawn, stop };
  }

  async function createManager(spawn: SpawnAsUserFn, deferredNotificationRepository?: DeferredWorkerNotificationRepository) {
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const manager: SessionManager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      db: getDatabase(),
      ...(deferredNotificationRepository ? { deferredNotificationRepository } : {}),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      embeddedAgentManager: {
        getEmbeddedAgent: (id: string) => [EMBEDDED_DEF, OTHER_DEF, SDK_DEF].find((d) => d.id === id),
      },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      executeHookCommand: async () => ({ success: true }),
      spawnAsUserFn: spawn,
      ensureMemoryDirFn: async () => undefined,
      jobQueue: new JobQueue(getDatabase()),
    });
    return manager;
  }

  async function busyWorker(
    queued: PtyNotificationParams[],
    deferredNotificationRepository?: DeferredWorkerNotificationRepository,
    embeddedAgentId: string = EMBEDDED_DEF.id,
  ) {
    const loops = fakeLoops();
    const manager = await createManager(loops.spawn, deferredNotificationRepository);
    const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(1000, 'testuser', '/home/testuser');
    const session = await manager.createSession(
      {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'queued-branch',
        embeddedAgentId,
      },
      { createdBy: owner.id },
    );
    const worker = session.workers.find((w) => w.type === 'embedded-agent')!;
    await manager.activateEmbeddedAgentWorker(session.id, worker.id);
    // Only an `idle` after `ready` ends a turn.
    loops.children[0].push({ v: 1, type: 'ready' });
    await until(() => manager['embeddedAgentWorkerService']['runtimes'].get(worker.id)!.readyHandled);
    expect((await manager.sendEmbeddedAgentUserMessage(session.id, worker.id, 'busy')).ok).toBe(true);
    for (const [index, params] of queued.entries()) {
      expect(
        // A stored notice never enters the memory queue, so it is seeded by single-attempt deliveries.
        await manager.deliverWorkerNotification(session.id, worker.id, params, { sourceId: `source-${index}`, immediateOnly: true }),
      ).toEqual({ ok: true });
    }
    const service = manager['embeddedAgentWorkerService'];
    return { manager, loops, service, sessionId: session.id, workerId: worker.id };
  }

  const rowsOf = (sessionId: string) =>
    new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);

  /** The process reports `ready` and ends a turn: what was written to it is taken. */
  function takeAll(child: { push: (event: object) => void }) {
    child.push({ v: 1, type: 'ready' });
    child.push({ v: 1, type: 'state', state: 'idle' });
  }

  /** A stop outside a pause or a deletion, which leaves the queue held. */
  async function heldWorker() {
    const context = await busyWorker([messageParams('/messages/q1.md')]);
    await context.manager.deactivateEmbeddedAgentWorker(context.sessionId, context.workerId);
    expect(context.service.getHeldNotificationCount(context.workerId)).toBe(1);
    return context;
  }

  it('a mid-turn pause stores both in order, and the resume digest carries each once', async () => {
    const { manager, loops, sessionId, workerId } = await busyWorker([
      messageParams('/messages/q1.md'),
      messageParams('/messages/q2.md'),
    ]);

    await manager.pauseSession(sessionId, 'user');

    const rows = await rowsOf(sessionId);
    expect(rows.map((r) => [r.workerId, r.sourceId])).toEqual([[workerId, 'source-0'], [workerId, 'source-1']]);
    expect(rows[0].paramsJson).toContain('/messages/q1.md');
    expect(rows[1].paramsJson).toContain('/messages/q2.md');
    expect(loops.children[0].texts).toEqual(['busy']);

    await manager.resumeSession(sessionId);
    await until(() => (loops.children[1]?.texts.length ?? 0) > 0);
    await settle();

    expect(loops.children[1].texts).toHaveLength(1);
    const readMorePath = `${manager.getPathResolverForSessionId(sessionId)!.getDeferredDir()}/`;
    const [file] = fs.readdirSync(readMorePath);
    const digest = fs.readFileSync(`${readMorePath}${file}`, 'utf-8');
    expect(digest.split('/messages/q1.md')).toHaveLength(2);
    expect(digest.split('/messages/q2.md')).toHaveLength(2);
    takeAll(loops.children[1]);
    await until(async () => (await rowsOf(sessionId)).length === 0);
  });

  // With the production files of 66fdf1f1 this fails at the first assertion:
  // nothing is stored at the pause.
  it('an entry that fails to store at a pause is delivered once by the next activation', async () => {
    const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
    let inserts = 0;
    const failingOnce: DeferredWorkerNotificationRepository = {
      // busyWorker's single-attempt deliveries record nothing; the pause stores the first held entry as insert 0.
      insert: (...args) => (inserts++ === 0 ? Promise.reject(new Error('disk full')) : real.insert(...args)),
      listBySession: (sessionId) => real.listBySession(sessionId),
      countBySession: (sessionId) => real.countBySession(sessionId),
      deleteByIds: (ids) => real.deleteByIds(ids),
    };
    const { manager, loops, service, sessionId, workerId } = await busyWorker(
      [messageParams('/messages/q1.md'), messageParams('/messages/q2.md')],
      failingOnce,
    );

    await manager.pauseSession(sessionId, 'user');

    expect((await rowsOf(sessionId)).map((r) => r.sourceId)).toEqual(['source-1']);
    expect(service.getHeldNotificationCount(workerId)).toBe(1);

    await manager.resumeSession(sessionId);
    // The digest is a stored notice: it is refused behind the inherited entry and keeps its row.
    await until(async () => loops.children.length === 2 && (await rowsOf(sessionId)).some((r) => r.kind === 'internal-paused-digest'));
    await settle();
    expect(loops.children[1].texts).toHaveLength(0);
    loops.children[1].push({ v: 1, type: 'ready' });
    await until(() => loops.children[1].texts.length === 1);
    loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
    await until(() => loops.children[1].texts.length === 2);
    loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
    await until(async () => (await rowsOf(sessionId)).length === 0);

    expect(loops.children[1].texts).toHaveLength(2);
    expect(loops.children[1].texts[0]).toContain('/messages/q1.md');
    expect(loops.children[1].texts[1]).toContain('[internal:paused-digest]');
    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  // The assertions on the replacement process pass with the production files of
  // cbc1197b too; the stored-kinds assertion failed on 66fdf1f1.
  it('a kind the pause disposition drops is dropped at the hand-over too', async () => {
    const { manager, loops, sessionId } = await busyWorker([TIMER_PARAMS, messageParams('/messages/q1.md')]);

    await manager.pauseSession(sessionId, 'user');

    expect((await rowsOf(sessionId)).map((r) => r.kind)).toEqual(['internal-message']);

    await manager.resumeSession(sessionId);
    await until(() => (loops.children[1]?.texts.length ?? 0) > 0);
    await settle();
    // `ready` and a turn's end give the replacement the chance to drain its queue.
    loops.children[1].push({ v: 1, type: 'ready' });
    await settle();
    loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
    await until(async () => (await rowsOf(sessionId)).length === 0);

    expect(loops.children[1].texts).toHaveLength(1);
    expect(loops.children[1].texts[0]).toContain('Message from session sender');
    expect(loops.children[1].texts[0]).not.toContain('timerId=t1');
  });

  /**
   * N1 is queued at 10:00, N2 reaches the pausing session directly at 10:01,
   * and the stopping process exits (handing N1 over) at 10:02.
   */
  async function directArrivalBeforeHandOver(
    beforeExit?: (sessionId: string, workerId: string) => Promise<void>,
    repository?: DeferredWorkerNotificationRepository,
  ) {
    setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
    const context = await busyWorker([messageParams('/messages/queued.md')], repository);
    const { manager, loops, sessionId, workerId } = context;
    loops.stop.holdExit = true;
    const pausing = manager.pauseSession(sessionId, 'user');
    await until(() => loops.stop.release !== undefined);
    setSystemTime(new Date('2026-01-01T10:01:00.000Z'));
    await beforeExit?.(sessionId, workerId);
    await manager.deliverWorkerNotification(sessionId, workerId, messageParams('/messages/direct.md'), {
      sourceId: 'direct',
    });
    setSystemTime(new Date('2026-01-01T10:02:00.000Z'));
    loops.stop.release!();
    await pausing;
    return context;
  }

  // Fails with the production files of 66fdf1f1, and of cbc1197b: the handed-over row got the
  // time of the hand-over (10:02) and sorted after the direct arrival.
  it('a queued notification is listed before a direct arrival that came after it', async () => {
    const { manager, loops, sessionId } = await directArrivalBeforeHandOver();

    expect((await rowsOf(sessionId)).map((r) => [r.sourceId, r.createdAt])).toEqual([
      ['source-0', '2026-01-01T10:00:00.000Z'],
      ['direct', '2026-01-01T10:01:00.000Z'],
    ]);

    await manager.resumeSession(sessionId);
    await until(() => (loops.children[1]?.texts.length ?? 0) > 0);
    await settle();
    const deferredDir = manager.getPathResolverForSessionId(sessionId)!.getDeferredDir();
    const [file] = fs.readdirSync(deferredDir);
    const digest = fs.readFileSync(`${deferredDir}/${file}`, 'utf-8');
    expect(digest).toContain('/messages/queued.md');
    expect(digest.indexOf('/messages/queued.md')).toBeLessThan(digest.indexOf('/messages/direct.md'));
  });

  // Fails with the production files of cbc1197b: the handed-over row was the
  // newest, so a row queued after it (`filler-0`) was evicted in its place.
  // Fails with the production files of 66fdf1f1 too: nothing is handed over.
  it('with the cap reached, the row evicted is the one queued first', async () => {
    const repository = new SqliteDeferredWorkerNotificationRepository(getDatabase());
    const inserted: Array<string | null> = [];
    const recording: DeferredWorkerNotificationRepository = {
      insert: (...args) => {
        inserted.push(args[0].sourceId);
        return repository.insert(...args);
      },
      listBySession: (id) => repository.listBySession(id),
      countBySession: (id) => repository.countBySession(id),
      deleteByIds: (ids) => repository.deleteByIds(ids),
    };
    const { sessionId } = await directArrivalBeforeHandOver(async (id, workerId) => {
      // One below the cap, so the direct arrival fills it.
      for (let i = 0; i < MAX_DEFERRED_NOTIFICATIONS_PER_SESSION - 1; i++) {
        await repository.insert(
          {
            id: `filler-${i}`,
            sessionId: id,
            workerId,
            kind: 'internal-message',
            sourceId: `filler-${i}`,
            paramsJson: JSON.stringify(messageParams()),
            replyToSessionId: null,
            createdAt: '2026-01-01T10:00:30.000Z',
          },
          MAX_DEFERRED_NOTIFICATIONS_PER_SESSION,
        );
      }
    }, recording);

    // The queued entry was stored, then evicted.
    expect(inserted).toContain('source-0');
    const sources = (await rowsOf(sessionId)).map((r) => r.sourceId);
    expect(sources).toHaveLength(MAX_DEFERRED_NOTIFICATIONS_PER_SESSION);
    expect(sources).not.toContain('source-0');
    expect(sources).toContain('filler-0');
    expect(sources).toContain('direct');
  });

  // The notification is sent past the seam's pausing check, standing for a
  // caller that was already past it when the pause began.
  it('R1: a notification reaching an idle worker after the pause asked it to stop is stored (#2478)', async () => {
    const { manager, loops, sessionId, workerId } = await busyWorker([]);
    loops.children[0].push({ v: 1, type: 'state', state: 'idle' });
    await settle();
    loops.stop.holdExit = true;
    const pausing = manager.pauseSession(sessionId, 'user');
    await until(() => loops.stop.release !== undefined);

    const result = await manager.sendEmbeddedAgentSystemNotification(sessionId, workerId, messageParams('/messages/late.md'), {
      sourceId: 'late',
    });
    loops.stop.release!();
    await pausing;

    expect(result).toEqual({ ok: true, queued: true });
    expect(loops.children[0].texts).toEqual(['busy']);
    expect((await rowsOf(sessionId)).map((r) => [r.workerId, r.sourceId])).toEqual([[workerId, 'late']]);
  });

  it('a restart to another embedded definition delivers the queue once to the new process', async () => {
    const { manager, loops, service, sessionId, workerId } = await busyWorker([messageParams('/messages/q1.md')]);

    await manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    loops.children[1].push({ v: 1, type: 'ready' });
    await until(() => loops.children[1].texts.length > 0);
    loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
    await settle();

    expect(loops.children[1].texts).toHaveLength(1);
    expect(loops.children[1].texts[0]).toContain('/messages/q1.md');
    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  it('deleting the worker discards its held notifications', async () => {
    const { manager, service, sessionId, workerId } = await heldWorker();

    expect(await manager.deleteWorker(sessionId, workerId)).toBe(true);

    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  it('deleting the session discards the held notifications', async () => {
    const { manager, service, sessionId, workerId } = await heldWorker();

    expect(await manager.deleteSession(sessionId)).toBe(true);

    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  it('force-deleting a paused session discards what was held before the pause', async () => {
    const { manager, service, sessionId, workerId } = await heldWorker();
    await manager.pauseSession(sessionId, 'user');
    expect(service.getHeldNotificationCount(workerId)).toBe(1);

    expect(await manager.forceDeleteSession(sessionId)).toBe(true);

    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  // Failed on 66fdf1f1 only because `getHeldNotificationCount` did not exist there.
  it('what was held before a pause is delivered once, on the worker activation after the resume', async () => {
    const { manager, loops, service, sessionId, workerId } = await heldWorker();
    await manager.pauseSession(sessionId, 'user');
    expect(service.getHeldNotificationCount(workerId)).toBe(1);

    await manager.resumeSession(sessionId);
    await manager.activateEmbeddedAgentWorker(sessionId, workerId);
    loops.children[1].push({ v: 1, type: 'ready' });
    await until(() => loops.children[1].texts.length > 0);
    loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
    await settle();

    expect(loops.children[1].texts).toHaveLength(1);
    expect(loops.children[1].texts[0]).toContain('/messages/q1.md');
    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  it('restarting the worker as a terminal agent discards its held notifications', async () => {
    const { manager, service, sessionId, workerId } = await heldWorker();

    const restarted = await manager.restartAgentWorker(sessionId, workerId, 'fresh', agentManager.getDefaultAgent().id);

    expect(restarted?.type).toBe('agent');
    expect(service.getHeldNotificationCount(workerId)).toBe(0);
  });

  describe('a stored notice and a busy worker: the row is the queue', () => {
    const IDLE = { v: 1, type: 'state', state: 'idle' };

    type Context = Awaited<ReturnType<typeof busyWorker>>;

    const send = (c: Context, path: string) =>
      c.manager.deliverWorkerNotification(c.sessionId, c.workerId, messageParams(path));
    const memoryQueue = (c: Context) => c.service['runtimes'].get(c.workerId)!.pendingNotifications;
    const written = (c: Context, path: string, child = 0) =>
      c.loops.children[child]?.texts.filter((t) => t.includes(path)).length ?? 0;
    const activityOf = (c: Context) => {
      const worker = c.manager['sessions'].get(c.sessionId)!.workers.get(c.workerId);
      return worker?.type === 'embedded-agent' ? worker.activityState : undefined;
    };
    /** Lines are handled in order: once this `active` is seen, everything pushed before it was handled. */
    async function handled(c: Context) {
      c.loops.children[0].push({ v: 1, type: 'state', state: 'active' });
      await until(() => activityOf(c) === 'active');
    }

    it('is stored, not queued in memory, and is written once at the end of the turn', async () => {
      const c = await busyWorker([]);

      expect(await send(c, '/messages/kept.md')).toEqual({ ok: true, queued: true });
      expect(await rowsOf(c.sessionId)).toHaveLength(1);
      expect(memoryQueue(c)).toHaveLength(0);
      expect(written(c, '/messages/kept.md')).toBe(0);

      c.loops.children[0].push(IDLE);
      await until(() => written(c, '/messages/kept.md') === 1);
      c.loops.children[0].push(IDLE);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      expect(written(c, '/messages/kept.md')).toBe(1);
    });

    it('writes three waiting notices one per end of turn, in order', async () => {
      const c = await busyWorker([]);
      const paths = ['/messages/n1.md', '/messages/n2.md', '/messages/n3.md'];
      for (const path of paths) expect(await send(c, path)).toEqual({ ok: true, queued: true });

      for (let turn = 0; turn < paths.length; turn++) {
        c.loops.children[0].push(IDLE);
        await until(async () => c.loops.children[0].texts.length === turn + 2 && (await rowsOf(c.sessionId)).length === paths.length - turn);
        // 'busy' plus one notice per ended turn.
        expect(c.loops.children[0].texts[turn + 1]).toContain(paths[turn]);
      }
      c.loops.children[0].push(IDLE);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      expect(c.loops.children[0].texts).toHaveLength(paths.length + 1);
    });

    it('keeps the row, still owned, when the process exits while the notice waits', async () => {
      const c = await busyWorker([]);
      await send(c, '/messages/crash.md');

      c.loops.children[0].exit();
      await until(() => !c.service.isServing(c.sessionId, c.workerId));
      await settle();

      const rows = await rowsOf(c.sessionId);
      expect(rows.map((r) => r.workerId)).toEqual([c.workerId]);
      expect(c.manager['notificationOutbox']!.owns(rows[0].id)).toBe(true);
    });

    it('is carried once by the resume digest of the next server run', async () => {
      const c = await busyWorker([]);
      await send(c, '/messages/restart.md');
      // The first server is gone: nothing of its retry state survives, only the row and a dead server pid.
      c.manager['notificationOutbox']!.dispose();
      await new SqliteSessionRepository(getDatabase()).update(c.sessionId, { serverPid: 424242 });

      const next = fakeLoops();
      await createManager(next.spawn);
      await until(() => (next.children[0]?.texts.length ?? 0) > 0);
      takeAll(next.children[0]);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      await settle();

      const texts = next.children.flatMap((child) => child.texts);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('[internal:paused-digest]');
      expect(texts[0].split('/messages/restart.md')).toHaveLength(2);
    });

    it('has exactly one row after a pause, and the resume digest delivers it once', async () => {
      const c = await busyWorker([]);
      await send(c, '/messages/paused.md');

      await c.manager.pauseSession(c.sessionId, 'user');
      expect(await rowsOf(c.sessionId)).toHaveLength(1);
      expect(c.service.getHeldNotificationCount(c.workerId)).toBe(0);

      await c.manager.resumeSession(c.sessionId);
      await until(() => (c.loops.children[1]?.texts.length ?? 0) > 0);
      takeAll(c.loops.children[1]);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      await settle();

      expect(c.loops.children[1].texts).toHaveLength(1);
      expect(c.loops.children[1].texts[0].split('/messages/paused.md')).toHaveLength(2);
    });

    it('is kept while the worker stops, and delivered after the next activation is ready', async () => {
      const c = await busyWorker([]);
      c.loops.stop.holdExit = true;
      const stopped = c.manager.deactivateEmbeddedAgentWorker(c.sessionId, c.workerId);
      await until(() => c.loops.stop.release !== undefined);

      expect(await send(c, '/messages/stopping.md')).toEqual({ ok: true, queued: true });
      expect(memoryQueue(c)).toHaveLength(0);
      expect(await rowsOf(c.sessionId)).toHaveLength(1);

      c.loops.stop.release!();
      await stopped;
      expect(written(c, '/messages/stopping.md')).toBe(0);

      await c.manager.activateEmbeddedAgentWorker(c.sessionId, c.workerId);
      c.loops.children[1].push({ v: 1, type: 'ready' });
      await until(() => written(c, '/messages/stopping.md', 1) === 1);
      c.loops.children[1].push(IDLE);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      expect(written(c, '/messages/stopping.md', 1)).toBe(1);
    });

    for (const [name, params, opts] of [
      ['a single-attempt delivery', messageParams('/messages/once.md'), { immediateOnly: true as const }],
      ['a kind that is not kept', REVIEW_COMMENT_PARAMS, {}],
    ] as const) {
      it(`still queues ${name} in memory and records no row`, async () => {
        const c = await busyWorker([]);

        expect(await c.manager.deliverWorkerNotification(c.sessionId, c.workerId, params, opts)).toEqual({ ok: true });

        expect(memoryQueue(c)).toHaveLength(1);
        expect(await rowsOf(c.sessionId)).toHaveLength(0);
      });
    }

    it('does not drain at the end of a turn when nothing is waiting', async () => {
      const c = await busyWorker([]);
      const kick = spyOn(c.manager['notificationOutbox']!, 'kick');

      c.loops.children[0].push(IDLE);
      await handled(c);

      expect(kick).not.toHaveBeenCalled();
    });

    it('does not kick at an end of turn whose memory-queue flush started the next turn', async () => {
      const c = await busyWorker([messageParams('/messages/memory.md')]);
      await send(c, '/messages/stored.md');
      const kick = spyOn(c.manager['notificationOutbox']!, 'kick');

      c.loops.children[0].push(IDLE);
      await handled(c);
      expect(written(c, '/messages/memory.md')).toBe(1);
      expect(written(c, '/messages/stored.md')).toBe(0);
      expect(kick).not.toHaveBeenCalled();

      c.loops.children[0].push(IDLE);
      await until(() => written(c, '/messages/stored.md') === 1);
      c.loops.children[0].push(IDLE);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      expect(written(c, '/messages/stored.md')).toBe(1);
    });

    it("waits for the next end of turn when a person's message gets there before the kick", async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let gate: Promise<void> | null = null;
      let heldReads = 0;
      const gated: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: async (sessionId) => {
          if (gate) {
            heldReads++;
            await gate;
          }
          return real.listBySession(sessionId);
        },
        countBySession: (sessionId) => real.countBySession(sessionId),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      const c = await busyWorker([], gated);
      await send(c, '/messages/raced.md');

      let open!: () => void;
      gate = new Promise<void>((resolve) => { open = resolve; });
      c.loops.children[0].push(IDLE);
      await until(() => heldReads === 1);
      expect((await c.manager.sendEmbeddedAgentUserMessage(c.sessionId, c.workerId, 'person')).ok).toBe(true);
      gate = null;
      open();
      await settle();
      expect(written(c, '/messages/raced.md')).toBe(0);
      expect(await rowsOf(c.sessionId)).toHaveLength(1);

      c.loops.children[0].push(IDLE);
      await until(() => written(c, '/messages/raced.md') === 1);
      c.loops.children[0].push(IDLE);
      await until(async () => (await rowsOf(c.sessionId)).length === 0);
      expect(written(c, '/messages/raced.md')).toBe(1);
    });

    describe('a written notice stays stored until the process takes it', () => {
      const pendingRetries = (c: Context) => c.manager['notificationOutbox']!.pendingRetryCount();
      const owns = async (c: Context) => c.manager['notificationOutbox']!.owns((await rowsOf(c.sessionId))[0].id);
      const gone = (c: Context) => until(() => !c.service.isServing(c.sessionId, c.workerId));
      const ready = (c: Context, child: number) =>
        until(() => c.service['runtimes'].get(c.workerId)!.readyHandled && c.loops.children.length === child + 1);

      /** A worker whose turn has ended: a notice is written to it at once. */
      async function freeWorker(embeddedAgentId?: string) {
        const c = await busyWorker([], undefined, embeddedAgentId);
        c.loops.children[0].push(IDLE);
        await handled(c);
        return c;
      }

      /** Start the process again (the kick of its activation or `ready` writes the stored notice). */
      async function restart(c: Context, child: number) {
        await c.manager.activateEmbeddedAgentWorker(c.sessionId, c.workerId);
        c.loops.children[child].push({ v: 1, type: 'ready' });
        await until(() => c.loops.children[child].texts.length > 0);
        await ready(c, child);
      }

      it('answers delivered at the write; the first event of the turn deletes the row', async () => {
        const c = await freeWorker();

        expect(await send(c, '/messages/taken.md')).toEqual({ ok: true });
        expect(written(c, '/messages/taken.md')).toBe(1);
        expect(await rowsOf(c.sessionId)).toHaveLength(1);

        c.loops.children[0].push({ v: 1, type: 'assistant-delta', turnId: c.loops.children[0].ids[1], text: 'x' });
        await until(async () => (await rowsOf(c.sessionId)).length === 0);
        expect(written(c, '/messages/taken.md')).toBe(1);
      });

      // Mutation: an `idle` after `ready` not settling the notice fails this test.
      it('deletes the row at an idle after ready that no event of the turn came before', async () => {
        const c = await freeWorker();
        await send(c, '/messages/thrown.md');

        c.loops.children[0].push(IDLE);

        await until(async () => (await rowsOf(c.sessionId)).length === 0);
      });

      it('keeps the row through an exit, arms a retry and writes it again marked redelivered', async () => {
        const c = await freeWorker();
        await send(c, '/messages/crash.md');
        expect(c.loops.children[0].texts[1]).not.toContain('redelivered=true');

        c.loops.children[0].exit();
        await gone(c);
        await settle();

        expect(await rowsOf(c.sessionId)).toHaveLength(1);
        expect(await owns(c)).toBe(true);
        expect(pendingRetries(c)).toBe(1);

        await restart(c, 1);
        expect(c.loops.children[1].texts).toHaveLength(1);
        expect(c.loops.children[1].texts[0]).toContain('/messages/crash.md');
        expect(c.loops.children[1].texts[0]).toContain('redelivered=true');
        c.loops.children[1].push(IDLE);
        await until(async () => (await rowsOf(c.sessionId)).length === 0);
      });

      it('does not take an idle before ready for taken', async () => {
        const c = await freeWorker();
        c.loops.children[0].exit();
        await gone(c);
        // Activates the worker and is written before its `ready`.
        expect(await send(c, '/messages/early.md')).toEqual({ ok: true });
        const child = c.loops.children[1];

        child.push(IDLE);
        child.push({ v: 1, type: 'state', state: 'active' });
        await until(() => activityOf(c) === 'active');
        await settle();
        expect(await rowsOf(c.sessionId)).toHaveLength(1);

        child.push({ v: 1, type: 'ready' });
        child.push({ v: 1, type: 'assistant-message', turnId: child.ids[0], text: '' });
        await until(async () => (await rowsOf(c.sessionId)).length === 0);
        expect(written(c, '/messages/early.md', 1)).toBe(1);
      });

      it('does not take state active for taken', async () => {
        const c = await freeWorker();
        await send(c, '/messages/active.md');

        await handled(c);
        c.loops.children[0].exit();
        await gone(c);
        await settle();

        expect(await rowsOf(c.sessionId)).toHaveLength(1);
      });

      it('gives the row up after three exits; the resume digest then carries it once', async () => {
        const c = await freeWorker();
        await send(c, '/messages/loop.md');
        for (let child = 0; child < 3; child++) {
          if (child > 0) await restart(c, child);
          expect(written(c, '/messages/loop.md', child)).toBe(1);
          c.loops.children[child].exit();
          await gone(c);
          await settle();
        }

        expect(await rowsOf(c.sessionId)).toHaveLength(1);
        expect(await owns(c)).toBe(false);
        expect(pendingRetries(c)).toBe(0);
        await c.manager.activateEmbeddedAgentWorker(c.sessionId, c.workerId);
        c.loops.children[3].push({ v: 1, type: 'ready' });
        await ready(c, 3);
        await settle();
        expect(c.loops.children[3].texts).toHaveLength(0);

        await c.manager.pauseSession(c.sessionId, 'user');
        await c.manager.resumeSession(c.sessionId);
        await until(() => (c.loops.children[4]?.texts.length ?? 0) > 0);
        takeAll(c.loops.children[4]);
        await until(async () => (await rowsOf(c.sessionId)).length === 0);
        await settle();
        expect(c.loops.children[4].texts).toHaveLength(1);
        expect(c.loops.children[4].texts[0]).toContain('[internal:paused-digest]');
        expect(c.loops.children[4].texts[0].split('/messages/loop.md')).toHaveLength(2);
      });

      it('counts an engine fatal as an exit and gives the row up after three', async () => {
        const c = await freeWorker(SDK_DEF.id);
        await send(c, '/messages/fatal.md');
        const exits = async () => c.manager['notificationOutbox']!['owned'].get((await rowsOf(c.sessionId))[0].id)?.exits;
        const fatal = async (child: number) => {
          expect(written(c, '/messages/fatal.md', child)).toBe(1);
          c.loops.children[child].push({ v: 1, type: 'fatal', message: 'SDK transport error' });
        };

        await fatal(0);
        // The first fatal of a chain is replaced by the server.
        await until(() => c.loops.children.length === 2);
        expect(await exits()).toBe(1);
        c.loops.children[1].push({ v: 1, type: 'ready' });
        await until(() => c.loops.children[1].texts.length > 0);

        await fatal(1);
        await gone(c);
        await settle();
        expect(await exits()).toBe(2);

        await restart(c, 2);
        await fatal(2);
        await gone(c);
        await settle();

        expect(await rowsOf(c.sessionId)).toHaveLength(1);
        expect(await owns(c)).toBe(false);
        expect(pendingRetries(c)).toBe(0);
      });

      it('has exactly one row when the session pauses during the turn of the notice, and the digest carries it once', async () => {
        const c = await freeWorker();
        await send(c, '/messages/paused-written.md');

        await c.manager.pauseSession(c.sessionId, 'user');
        expect(await rowsOf(c.sessionId)).toHaveLength(1);
        expect(pendingRetries(c)).toBe(0);

        await c.manager.resumeSession(c.sessionId);
        await until(() => (c.loops.children[1]?.texts.length ?? 0) > 0);
        takeAll(c.loops.children[1]);
        await until(async () => (await rowsOf(c.sessionId)).length === 0);
        await settle();
        expect(c.loops.children[1].texts).toHaveLength(1);
        expect(c.loops.children[1].texts[0].split('/messages/paused-written.md')).toHaveLength(2);
      });

      it('keeps the row through a requested stop and writes it again marked redelivered', async () => {
        const c = await freeWorker();
        await send(c, '/messages/stopped.md');
        const child = c.loops.children[0];
        c.loops.stop.holdExit = true;
        const stopped = c.manager.deactivateEmbeddedAgentWorker(c.sessionId, c.workerId);
        await until(() => c.loops.stop.release !== undefined);

        // What the stopping loop answers for the turn it cuts, handled while the process still runs.
        child.push({ v: 1, type: 'turn-error', turnId: child.ids[1], message: 'turn canceled' });
        child.push(IDLE);
        await handled(c);
        expect(c.manager['notificationOutbox']!['typingHolds'].size).toBe(1);
        expect(await rowsOf(c.sessionId)).toHaveLength(1);

        c.loops.stop.release!();
        await stopped;
        await settle();
        const [row] = await rowsOf(c.sessionId);
        expect(await owns(c)).toBe(true);
        expect(c.manager['notificationOutbox']!['owned'].get(row.id)!.exits).toBeUndefined();
        expect(pendingRetries(c)).toBe(1);

        await restart(c, 1);
        expect(c.loops.children[1].texts[0]).toContain('/messages/stopped.md');
        expect(c.loops.children[1].texts[0]).toContain('redelivered=true');
      });

      it('deletes the row of a notice taken before the stop was requested', async () => {
        const c = await freeWorker();
        await send(c, '/messages/taken-then-stopped.md');
        c.loops.children[0].push({ v: 1, type: 'assistant-delta', turnId: c.loops.children[0].ids[1], text: 'x' });
        await handled(c);

        await c.manager.deactivateEmbeddedAgentWorker(c.sessionId, c.workerId);

        await until(async () => (await rowsOf(c.sessionId)).length === 0);
        expect(pendingRetries(c)).toBe(0);
      });
    });
  });
});
