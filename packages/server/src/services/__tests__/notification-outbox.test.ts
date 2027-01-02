import { describe, it, expect, beforeEach, afterEach, mock, spyOn, setSystemTime, jest } from 'bun:test';
import * as fs from 'fs';
import type { Worker } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type {
  DeferredWorkerNotificationRecord,
  DeferredWorkerNotificationRepository,
} from '../../repositories/deferred-worker-notification-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { SessionManager, WorkerReadinessConfig } from '../session-manager.js';
import type { WrittenNoticeOutcome } from '../worker-types.js';
import type { NotificationEnterTiming } from '../../lib/enter-after-text-settled.js';
import { NotificationOutbox } from '../notification-outbox.js';
import { SUBMIT_SETTLE_MS } from '../conversion-trust-hold.js';
import { toOnceDeliveryOutcome } from '../../lib/timer-delivery-outcome.js';
import { NOTIFICATION_ENTER_DEFAULTS } from '../pause-disposition.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

/**
 * The notification outbox (Issue #2516, docs/design/session-pause-resume.md "Notification outbox"):
 * the live path of `SessionManager.deliverWorkerNotification` records a notice, delivers it, removes it
 * on success and retries a refusal itself. Every test goes through the seam on a real SQLite database
 * (the production foreign keys); the retry timers are shortened through the manager's
 * `notificationRetry` option and the production values are pinned in the last describe.
 */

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

const SHORT_RETRY = { ptyMs: 25, embeddedOffsetsMs: [20, 60, 120] };

function timerParams(action: string, extraFields: Record<string, string> = {}): PtyNotificationParams {
  return {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: { timerId: 't1', action, fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z', ...extraFields },
    intent: 'inform',
  } as PtyNotificationParams;
}

function messageParams(path: string): PtyNotificationParams {
  return {
    kind: 'internal-message',
    tag: 'internal:message',
    fields: { source: 'session', from: 'sender', summary: 'Message from session sender', path },
    intent: 'triage',
  };
}

const REVIEW_PARAMS: PtyNotificationParams = {
  kind: 'internal-review-comment',
  tag: 'internal:review-comment',
  fields: { session: 's', file: 'a.ts', line: '1', body: 'nit' },
  intent: 'triage',
};

const ptyFactory = createMockPtyFactory(20000);
let importCounter = 0;
let agentManager: AgentManager;
/** Every write to any terminal of the fixture, in order; tests may add their own markers. */
let writeLog: Array<{ data: string; at: number }> = [];
const typedAt = (needle: string): number => writeLog.find((w) => w.data.includes(needle))!.at;
/** A timer may fire a few milliseconds early by `Date.now()`. */
const TIMER_ROUNDING_MS = 5;
/** Private, and read by bracket access so that it stays type-checked. */
const outboxOf = (manager: SessionManager): NotificationOutbox => manager['notificationOutbox']!;

async function until(condition: () => boolean | Promise<boolean>, attempts = 400): Promise<void> {
  for (let i = 0; i < attempts && !(await condition()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await condition()).toBe(true);
}

const settle = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The spied lines about one session. A spy on the root logger also receives what earlier tests left running,
 * in this file or another; every line of the outbox carries its session id.
 */
const linesOf = (spy: { mock: { calls: unknown[][] } }, sessionId: string) =>
  spy.mock.calls.filter((call) => (call[0] as { sessionId?: string } | undefined)?.sessionId === sessionId);

function fakeLoops(options: { failSpawn: boolean }) {
  const children: Array<{ texts: string[]; push: (event: object) => void }> = [];
  let spawns = 0;
  let failing = options.failSpawn;
  const spawn: SpawnAsUserFn = () => {
    spawns += 1;
    if (failing) throw new Error('spawn failed');
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutController = c; } });
    const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrController = c; } });
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
    const texts: string[] = [];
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
        const command = JSON.parse(String(chunk)) as { type: string; text?: string };
        if (command.type === 'user-message') texts.push(command.text ?? '');
        if (command.type === 'shutdown') {
          push({ v: 1, type: 'state', state: 'idle' });
          exit();
        }
        return 0;
      },
      end: () => 0,
      flush: () => 0,
    };
    children.push({ texts, push });
    const subprocess: FakeSubprocess = { pid: 7000 + children.length, exited, stdin, stdout, stderr, kill: exit };
    return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  };
  return { children, spawn, spawns: () => spawns, failSpawn: (value: boolean) => { failing = value; } };
}

describe('notification outbox: the live path of the delivery seam', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/path/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    writeLog = [];
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    setSystemTime();
    jest.useRealTimers();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });


  async function setup(
    opts: { submitSettleMs?: number; idleGate?: { maxWaitMs?: number; quietMs?: number; answerQuietMs?: number } | 'production'; repository?: DeferredWorkerNotificationRepository; readiness?: Partial<WorkerReadinessConfig>; loops?: ReturnType<typeof fakeLoops>; wrapPty?: (pty: MockPty) => void; retry?: { ptyMs: number; embeddedOffsetsMs: number[] }; enter?: Partial<NotificationEnterTiming> } = {},
  ) {
    const loops = opts.loops ?? fakeLoops({ failSpawn: false });
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const manager: SessionManager = await module.SessionManager.create({
      notificationEnter: opts.enter ?? TEST_NOTIFICATION_ENTER,
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      db: getDatabase(),
      // No test here is about the orphan sweep, and the real one scans the host's /proc for every session in
      // the database, which is slow enough to time these tests out.
      sweepOrphanProcessesImpl: async () => ({ killedCount: 0, raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false } }),
      ...(opts.repository ? { deferredNotificationRepository: opts.repository } : {}),
      userMode: new SingleUserMode(
        {
          ...ptyFactory.provider,
          spawn: (...args: Parameters<typeof ptyFactory.provider.spawn>) => {
            const pty = ptyFactory.provider.spawn(...args);
            const mockPty = pty as unknown as MockPty;
            const write = mockPty.write.bind(mockPty);
            mockPty.write = (data: string) => {
              writeLog.push({ data, at: Date.now() });
              write(data);
            };
            opts.wrapPty?.(mockPty);
            return pty;
          },
        },
        { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' },
      ),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      embeddedAgentManager: {
        getEmbeddedAgent: (id: string) => (id === EMBEDDED_DEF.id ? EMBEDDED_DEF : undefined),
      },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      executeHookCommand: async () => ({ success: true }),
      readiness: opts.readiness ?? { minOutputBytes: 100, settleMs: 20, capMs: 150 },
      spawnAsUserFn: loops.spawn,
      ensureMemoryDirFn: async () => undefined,
      jobQueue: new JobQueue(getDatabase()),
      notificationRetry: opts.retry ?? SHORT_RETRY,
      // No quiet wait unless a test asks for one: the fixtures print and deliver at once.
      ...(opts.idleGate === 'production' ? {} : { notificationIdleGate: { quietMs: 0, answerQuietMs: 0, ...opts.idleGate } }),
      ...(opts.submitSettleMs !== undefined ? { conversionTrustHold: { submitSettleMs: opts.submitSettleMs } } : {}),
    });
    return { manager, loops };
  }

  const rowsOf = (sessionId: string): Promise<DeferredWorkerNotificationRecord[]> =>
    new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);

  /** The agent started on its terminal: enough output to pass the readiness floor, then quiet. */
  async function startAgentPty(manager: SessionManager, sessionId: string, workerId: string): Promise<void> {
    const internal = manager.getWorker(sessionId, workerId);
    const pty = ptyFactory.instances.find((p) => internal && 'pty' in internal && p === internal.pty);
    if (!pty) throw new Error('the worker has no terminal made by the fixture');
    pty.simulateData('x'.repeat(200));
    await manager.waitForWorkerReady(sessionId, workerId);
  }

  /** A started agent worker whose terminal can be taken away; `attach()` brings one back with the agent started. */
  async function startedAgentControl(manager: SessionManager, sessionId: string, workerId: string) {
    await startAgentPty(manager, sessionId, workerId);
    const control = terminalControl(manager, sessionId, workerId);
    return {
      ...control,
      attach: async () => {
        await control.attach();
        await startAgentPty(manager, sessionId, workerId);
      },
    };
  }

  /** A worktree session (it also holds a git-diff worker) with a started agent worker. */
  async function sessionWithPtyAgent(manager: SessionManager) {
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
      agentId: 'claude-code',
    });
    const agent = session.workers.find((w) => w.type === 'agent')!;
    return { session, agent, terminalControl: await startedAgentControl(manager, session.id, agent.id) };
  }

  /** `lose()` takes the terminal away (the shell exited); `giveBack()` puts the same one back without an attach. */
  function terminalControl(manager: SessionManager, sessionId: string, workerId: string) {
    const internal = manager.getWorker(sessionId, workerId);
    if (!internal || !('pty' in internal)) throw new Error('not a PTY worker');
    const original = internal.pty as unknown as MockPty;
    return {
      original,
      lose: () => { internal.pty = null; },
      giveBack: () => { internal.pty = original as never; },
      attach: async () => manager.restoreWorker(sessionId, workerId),
    };
  }

  /**
   * Holds a terminal worker's deletion before its terminal is told to end, so the terminal stays attached
   * until `release()`.
   */
  function holdWorkerKill(manager: SessionManager) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    manager['workerManager']['listDescendantPidsImpl'] = async () => {
      await gate;
      return [];
    };
    return { release };
  }

  const allWrites = (): string => ptyFactory.instances.map((p) => p.writtenData.join('')).join('');
  const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

  describe('a row stored for a plain terminal worker', () => {
    /** A terminal worker and a row for it, written straight to the table as a delivery to a terminal once did. */
    async function terminalWithStoredRow(manager: SessionManager) {
      const { session } = await sessionWithPtyAgent(manager);
      const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      const row = {
        id: 'old-terminal-row',
        sessionId: session.id,
        workerId: terminal.id,
        kind: 'internal-timer' as const,
        sourceId: null,
        paramsJson: JSON.stringify(timerParams('OLD_TERMINAL_ROW')),
        replyToSessionId: null,
        createdAt: new Date().toISOString(),
      };
      await new SqliteDeferredWorkerNotificationRepository(getDatabase()).insert(row, 100);
      const outbox = (manager as unknown as { notificationOutbox: NotificationOutbox }).notificationOutbox;
      return { session, terminal, row, outbox };
    }

    // Mutations: letting the drain take rows the outbox does not own fails this test at the "left in
    // the table" line, and at the first "never typed" line when the delivery seam also types into
    // terminals; removing the resume flush's discard fails it at the read-more line.
    it('is left alone by kick and attach, then discarded by the resume flush, and is never typed', async () => {
      const { manager } = await setup();
      const { session, terminal, outbox } = await terminalWithStoredRow(manager);

      outbox.kick(session.id, terminal.id);
      await manager.restoreWorker(session.id, terminal.id);
      await settle(SHORT_RETRY.ptyMs * 4);

      expect(allWrites()).not.toContain('OLD_TERMINAL_ROW');
      expect(await rowsOf(session.id)).toHaveLength(1);

      await manager.pauseSession(session.id, 'user');
      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(SHORT_RETRY.ptyMs * 4);

      expect(allWrites()).not.toContain('OLD_TERMINAL_ROW');
      expect(allWrites()).not.toContain('[internal:paused-digest]');
      const deferredDir = manager.getPathResolverForSessionId(session.id)!.getDeferredDir();
      expect(fs.existsSync(deferredDir)).toBe(false);
    });

    // No path records such a row as the outbox's own, so ownership is set by hand here. Mutation:
    // answering 'pty' for a terminal worker fails this test (the row would wait for a terminal).
    it('is dropped without a write even if the outbox owned it and the terminal is gone', async () => {
      const { manager } = await setup();
      const { session, terminal, row, outbox } = await terminalWithStoredRow(manager);
      (outbox as unknown as { owned: Map<string, unknown> }).owned.set(row.id, { sessionId: session.id, workerId: terminal.id });
      const internal = manager.getWorker(session.id, terminal.id);
      if (!internal || !('pty' in internal)) throw new Error('not a PTY worker');
      internal.pty = null;

      outbox.kick(session.id, terminal.id);

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(allWrites()).not.toContain('OLD_TERMINAL_ROW');
      expect(outbox.pendingRetryCount()).toBe(0);
    });
  });

  describe('record before delivery', () => {
    it('live path records before delivering: the row exists when the terminal is written and is deleted only after it was accepted', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const events: string[] = [];
      const recording: DeferredWorkerNotificationRepository = {
        insert: async (...args) => { events.push('insert'); await real.insert(...args); },
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: async (ids) => { events.push('delete'); return real.deleteByIds(ids); },
      };
      const { manager } = await setup({ repository: recording });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const write = control.original.write.bind(control.original);
      control.original.write = (data: string) => {
        if (data.includes('action=ORDER')) events.push('write');
        if (data === '\r') events.push('enter');
        return write(data);
      };
      events.length = 0;

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('ORDER'));

      expect(result).toEqual({ ok: true });
      expect(events).toEqual(['insert', 'write']);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(events).toEqual(['insert', 'write', 'enter', 'delete']);
    });

    it('live path: a refused delivery (pty-inactive) keeps one row and reports { ok: true, queued: true }', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('KEPT'), {
        sourceId: 'source-1',
      });

      expect(result).toEqual({ ok: true, queued: true });
      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ workerId: agent.id, kind: 'internal-timer', sourceId: 'source-1' });
      expect(JSON.parse(rows[0].paramsJson)).toEqual(timerParams('KEPT'));
    });

    it('a kind that is not queued (REFUSAL_DISPOSITION fail) is refused with today\'s result and records no row', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();

      const result = await manager.deliverWorkerNotification(session.id, agent.id, REVIEW_PARAMS);

      expect(result).toMatchObject({ ok: false, reason: 'pty-inactive' });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('unsupported-worker records no row (passes on main: the boundary of the record step)', async () => {
      // Still worth having: the outbox must reject a git-diff worker BEFORE it inserts, otherwise a
      // row for a worker that can never take it would wait forever.
      const { manager } = await setup();
      const { session } = await sessionWithPtyAgent(manager);
      const gitDiff = session.workers.find((w: Worker) => w.type === 'git-diff');
      expect(gitDiff).toBeDefined();

      const result = await manager.deliverWorkerNotification(session.id, gitDiff!.id, timerParams('X'));

      expect(result).toMatchObject({ ok: false, reason: 'unsupported-worker' });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('not-found at the attempt deletes that worker\'s rows and reports not-found', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let manager!: SessionManager;
      let sessionId = '';
      let workerId = '';
      const vanishing: DeferredWorkerNotificationRepository = {
        // The worker leaves the in-memory session between the record and the attempt.
        insert: async (...args) => {
          await real.insert(...args);
          (manager['sessions'].get(sessionId)!.workers as Map<string, unknown>).delete(workerId);
        },
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      ({ manager } = await setup({ repository: vanishing }));
      const { session, agent } = await sessionWithPtyAgent(manager);
      sessionId = session.id;
      workerId = agent.id;

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('GONE'));

      expect(result).toMatchObject({ ok: false, reason: 'not-found' });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('cap: the 101st row of a session drops the oldest with the existing warn (kind and ids only, no params)', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        for (let i = 0; i < 101; i++) {
          await manager.deliverWorkerNotification(session.id, agent.id, timerParams(`N${i}`), { sourceId: `s${i}` });
        }
        const rows = await rowsOf(session.id);
        expect(rows).toHaveLength(100);
        expect(rows[0].sourceId).toBe('s1');
        const dropWarns = warnSpy.mock.calls.filter((c) => (c[0] as { droppedKind?: string })?.droppedKind === 'internal-timer');
        expect(dropWarns.length).toBeGreaterThan(0);
        expect(JSON.stringify(dropWarns[0][0])).not.toContain('action=');
        expect(JSON.stringify(dropWarns[0][0])).not.toContain('N0');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('review follow-ups', () => {
    it('onSubmitted of a notice that waited is called when the retry that delivers it writes its Enter', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      let submitted = 0;
      expect(
        await manager.deliverWorkerNotification(session.id, agent.id, timerParams('SUBMITTED'), { onSubmitted: () => { submitted += 1; } }),
      ).toEqual({ ok: true, queued: true });
      expect(submitted).toBe(0);

      await control.attach();

      await until(() => submitted === 1);
      await settle(300);
      expect(submitted).toBe(1);
    });

    it('a notice the worker accepted is not sent again when deleting its row fails: the deletion is retried alone', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let failDeletes = 1;
      const flaky: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: async (ids) => {
          if (failDeletes > 0) {
            failDeletes -= 1;
            throw new Error('database is locked');
          }
          return real.deleteByIds(ids);
        },
      };
      const { manager } = await setup({ repository: flaky });
      const { session, agent } = await sessionWithPtyAgent(manager);

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('ACCEPTED_ONCE'));

      // The worker took it: the caller is told so, and the row waits for its deletion.
      expect(result).toEqual({ ok: true });
      await until(async () => (await rowsOf(session.id)).length === 0);
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NEXT'));
      await until(() => allWrites().includes('action=NEXT'));
      expect(countOf(allWrites(), 'action=ACCEPTED_ONCE')).toBe(1);
      expect(countOf(allWrites(), 'action=NEXT')).toBe(1);
    });

    it('a failed storage read during a timed retry does not end the retries', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let failNextList = false;
      const flaky: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: async (id) => {
          if (failNextList) {
            failNextList = false;
            throw new Error('database is locked');
          }
          return real.listBySession(id);
        },
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      const { manager } = await setup({ repository: flaky });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AFTER_READ_FAILURE'));
      failNextList = true;
      // The armed timed check reads the table and fails; the terminal comes back without an attach.
      await until(() => !failNextList);
      control.giveBack();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=AFTER_READ_FAILURE')).toBe(1);
    });

    it('a replacement whose insert fails keeps the previous waiting tick', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let failInserts = false;
      const flaky: DeferredWorkerNotificationRepository = {
        insert: (...args) => (failInserts ? Promise.reject(new Error('disk full')) : real.insert(...args)),
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      const { manager } = await setup({ repository: flaky });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('FIRST_TICK'), { sourceId: 'timer:t1', replaceSourceId: true });
      failInserts = true;

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('SECOND_TICK'), { sourceId: 'timer:t1', replaceSourceId: true });

      expect(result).toMatchObject({ ok: false, reason: 'deferral-failed' });
      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].paramsJson).fields.action).toBe('FIRST_TICK');
    });
  });

  describe('a failed read after the notice was recorded', () => {
    /** A repository whose next `listBySession` rejects once, after the flag is raised. */
    function failingRead() {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const flag = { failNext: false };
      const repository: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: async (id) => {
          if (flag.failNext) {
            flag.failNext = false;
            throw new Error('database is locked');
          }
          return real.listBySession(id);
        },
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      return { repository, flag };
    }

    it('a failed read right after the insert returns queued and a retry delivers it once', async () => {
      const { repository, flag } = failingRead();
      const { manager } = await setup({ repository });
      const { session, agent } = await sessionWithPtyAgent(manager);
      flag.failNext = true;

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('READ_FAILED_ONCE'));

      expect(result).toEqual({ ok: true, queued: true });
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(SHORT_RETRY.ptyMs * 3);
      expect(countOf(allWrites(), 'action=READ_FAILED_ONCE')).toBe(1);
    });

    it('a one-shot timer whose notice was recorded before the read failed ends as delivered, with one row and not two', async () => {
      const { repository, flag } = failingRead();
      const { manager } = await setup({ repository });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      flag.failNext = true;

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('ONE_SHOT'));

      // The mapping the timer's tick applies to this result: anything but 'delivered' fires the timer again.
      expect(toOnceDeliveryOutcome(result)).toBe('delivered');
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('a failed read during an attach kick re-arms the retry and the notice is delivered once', async () => {
      const { repository, flag } = failingRead();
      const { manager } = await setup({ repository });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('KICK_READ_FAILED'));
      flag.failNext = true;

      await control.attach();

      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(SHORT_RETRY.ptyMs * 3);
      expect(countOf(allWrites(), 'action=KICK_READ_FAILED')).toBe(1);
    });
  });

  describe('a failed read while waiting for the Enter of the notice before', () => {
    it('re-arms like a refusal: the second notice is delivered once', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const flag = { failNext: false, failed: 0 };
      const repository: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: async (id) => {
          if (flag.failNext) {
            flag.failNext = false;
            flag.failed += 1;
            throw new Error('database is locked');
          }
          return real.listBySession(id);
        },
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      const { manager } = await setup({
        repository,
        wrapPty: (pty) => {
          const write = pty.write.bind(pty);
          pty.write = (data: string) => {
            // The next read after the first notice's text is the one inside the wait for its Enter.
            if (data.includes('action=HELD_A')) flag.failNext = true;
            return write(data);
          };
        },
      });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('HELD_A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('HELD_B'));

      await control.attach();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(flag.failed).toBe(1);
      expect(countOf(allWrites(), 'action=HELD_A')).toBe(1);
      expect(countOf(allWrites(), 'action=HELD_B')).toBe(1);
    });
  });

  describe('drain boundaries', () => {
    it('no waiting rows: an attach writes no notification (passes on main: the boundary of the drain)', async () => {
      // Still worth having: a drain that runs on every attach must be a silent no-op on an empty table.
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      const before = allWrites();

      await control.attach();
      await settle();

      expect(allWrites().slice(before.length)).not.toContain('[internal:');
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(agent.id).toBeDefined();
    });

    it('several rows for one worker are delivered oldest first by the attach kick, and the table is empty afterwards', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      for (const action of ['FIRST', 'SECOND', 'THIRD']) {
        expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams(action))).toEqual({ ok: true, queued: true });
      }

      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);

      const written = allWrites();
      expect(written.indexOf('action=FIRST')).toBeGreaterThan(-1);
      expect(written.indexOf('action=FIRST')).toBeLessThan(written.indexOf('action=SECOND'));
      expect(written.indexOf('action=SECOND')).toBeLessThan(written.indexOf('action=THIRD'));
    });

    it('a row the outbox did not record (a conversion hold keeps its own, a restart leaves some) is never drained on its own', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await real.insert(
        {
          id: 'foreign-row',
          sessionId: session.id,
          workerId: agent.id,
          kind: 'internal-timer',
          sourceId: 'foreign',
          paramsJson: JSON.stringify(timerParams('FOREIGN')),
          replyToSessionId: null,
          createdAt: new Date().toISOString(),
        },
        100,
      );
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('OWN'))).toEqual({ ok: true, queued: true });

      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 1);
      await settle(SHORT_RETRY.ptyMs * 3);

      expect(allWrites()).toContain('action=OWN');
      expect(allWrites()).not.toContain('action=FOREIGN');
      expect((await rowsOf(session.id)).map((r) => r.id)).toEqual(['foreign-row']);
    });

    it('a refused head blocks later rows: nothing behind it is attempted, and order is kept once it clears', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      let failHead = true;
      const write = control.original.write.bind(control.original);
      control.original.write = (data: string) => {
        if (failHead && data.includes('action=HEAD')) throw new Error('write failed');
        return write(data);
      };
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('HEAD'))).toEqual({ ok: true, queued: true });

      const behind = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BEHIND'));

      expect(behind).toEqual({ ok: true, queued: true });
      expect(control.original.writtenData.join('')).not.toContain('action=BEHIND');
      expect(await rowsOf(session.id)).toHaveLength(2);

      failHead = false;
      await until(async () => (await rowsOf(session.id)).length === 0);
      const written = control.original.writtenData.join('');
      expect(written.indexOf('action=HEAD')).toBeLessThan(written.indexOf('action=BEHIND'));
    });

    it('two workers of one session drain independently: a refusing worker does not hold back the other', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: first } = await sessionWithPtyAgent(manager);
      const other = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Other' }))!;
      await startAgentPty(manager, session.id, other.id);
      first.lose();

      const toOther = await manager.deliverWorkerNotification(session.id, other.id, timerParams('OTHER'));
      const toFirst = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('FIRST'));

      expect(toOther).toEqual({ ok: true });
      expect(toFirst).toEqual({ ok: true, queued: true });
      // The other worker's row goes once its Enter has been written.
      await until(async () => (await rowsOf(session.id)).length === 1);
      expect((await rowsOf(session.id)).map((r) => r.workerId)).toEqual([agent.id]);

      await first.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(allWrites()).toContain('action=FIRST');
    });
  });

  describe('retry', () => {
    it('PTY retry: a terminal that is not there costs no write and no warn per tick, and the attach kick delivers at once', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      const writesBefore = control.original.writtenData.length;
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('WAIT'))).toEqual({ ok: true, queued: true });
      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        warnSpy.mockClear();
        await settle(SHORT_RETRY.ptyMs * 6);

        expect(control.original.writtenData.length).toBe(writesBefore);
        expect(warnSpy.mock.calls.filter((c) => String(c[1]).includes('Cannot write input'))).toHaveLength(0);
        expect(await rowsOf(session.id)).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }

      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(allWrites()).toContain('action=WAIT');
    });

    it('the attach kick alone delivers: with the timed check an hour away, a re-attached terminal still receives the notice at once', async () => {
      const { manager } = await setup({ retry: { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] } });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('KICKED'))).toEqual({ ok: true, queued: true });
      await settle(100);
      expect(await rowsOf(session.id)).toHaveLength(1);

      await control.attach();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(allWrites()).toContain('action=KICKED');
    });

    it('PTY retry: the timed check delivers once the terminal is back, with no attach', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('TICK'))).toEqual({ ok: true, queued: true });

      control.giveBack();
      await until(async () => (await rowsOf(session.id)).length === 0);

      expect(control.original.writtenData.join('')).toContain('action=TICK');
    });

    it('embedded retry: with activation failing, at most 4 activation attempts (first, then three timed), none after that until the activation-success kick delivers', async () => {
      const loops = fakeLoops({ failSpawn: true });
      const { manager } = await setup({ loops });
      const session = await createEmbeddedSession(manager);
      const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent')!;

      const first = await manager.deliverWorkerNotification(session.id, worker.id, timerParams('EMBEDDED'));
      expect(first).toEqual({ ok: true, queued: true });
      expect(loops.spawns()).toBe(1);

      await until(() => loops.spawns() === 4);
      await settle(400);
      expect(loops.spawns()).toBe(4);
      expect(await rowsOf(session.id)).toHaveLength(1);

      loops.failSpawn(false);
      await manager.activateEmbeddedAgentWorker(session.id, worker.id);
      loops.children[0].push({ v: 1, type: 'ready' });
      await until(() => loops.children[0].texts.length > 0);
      // The turn of the written notice ended: the process took it.
      loops.children[0].push({ v: 1, type: 'state', state: 'idle' });
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(loops.children[0].texts.join('')).toContain('action=EMBEDDED');
      expect(loops.spawns()).toBe(5);
    });

    async function createEmbeddedSession(manager: SessionManager) {
      const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(1000, 'testuser', '/home/testuser');
      return manager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'embedded-branch', embeddedAgentId: EMBEDDED_DEF.id },
        { createdBy: owner.id },
      );
    }
  });

  describe('lifecycle: no retry timer outlives its worker, session, pause or server', () => {
    const pending = (manager: SessionManager): number =>
      (manager as unknown as { notificationOutbox: { pendingRetryCount(): number } }).notificationOutbox.pendingRetryCount();

    // Long timers: with the short ones a timer that fires during a slow deletion clears the state by itself,
    // which would hide a missing explicit clear.
    async function refusedWorker(retry: { ptyMs: number; embeddedOffsetsMs: number[] } = { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] }) {
      const { manager } = await setup({ retry });
      const fixture = await sessionWithPtyAgent(manager);
      fixture.terminalControl.lose();
      expect(await manager.deliverWorkerNotification(fixture.session.id, fixture.agent.id, timerParams('W'))).toEqual({ ok: true, queued: true });
      expect(pending(manager)).toBe(1);
      return { manager, ...fixture };
    }

    it('deleting the worker clears its retry state', async () => {
      const { manager, session, agent } = await refusedWorker();
      await manager.deleteWorker(session.id, agent.id);
      expect(pending(manager)).toBe(0);
    });

    it('deleting the session clears its retry state', async () => {
      const { manager, session } = await refusedWorker();
      await manager.deleteSession(session.id);
      expect(pending(manager)).toBe(0);
    });

    it('pausing the session clears its retry state and keeps the row for the resume digest', async () => {
      const { manager, session } = await refusedWorker();
      await manager.pauseSession(session.id, 'user');
      expect(pending(manager)).toBe(0);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('server shutdown clears every retry state, and nothing is delivered afterwards', async () => {
      const { manager, session, terminalControl: control } = await refusedWorker(SHORT_RETRY);
      manager.disposeNotificationOutbox();
      expect(pending(manager)).toBe(0);

      control.giveBack();
      await settle(SHORT_RETRY.ptyMs * 4);

      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(allWrites()).not.toContain('action=W');
    });
  });

  describe('a worker being deleted', () => {
    const NO_TIMED_RETRY = { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] };

    it('answers queued to a notice sent while the deletion runs, and no row of it is left afterwards', async () => {
      const { manager } = await setup({ retry: NO_TIMED_RETRY });
      const { session, agent } = await sessionWithPtyAgent(manager);
      const deletion = holdWorkerKill(manager);
      const deleted = manager.deleteWorker(session.id, agent.id);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('DURING'))).toEqual({ ok: true, queued: true });
      expect(allWrites()).not.toContain('action=DURING');
      expect(await rowsOf(session.id)).toHaveLength(1);
      deletion.release();
      expect(await deleted).toBe(true);

      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(allWrites()).not.toContain('action=DURING');
    });

    // An embedded worker's subprocess is ended first, so the failed deletion leaves it without one and the
    // delivery afterwards starts it again.
    it('keeps the notice of an embedded agent through a failed deletion and delivers it afterwards', async () => {
      const { manager, loops } = await setup({ retry: NO_TIMED_RETRY });
      const owner = await new SqliteUserRepository(getDatabase()).upsertByOsUid(1000, 'testuser', '/home/testuser');
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'embedded-deleted', embeddedAgentId: EMBEDDED_DEF.id },
        { createdBy: owner.id },
      );
      const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent')!;
      await manager.activateEmbeddedAgentWorker(session.id, worker.id);
      loops.children[0].push({ v: 1, type: 'ready' });
      let fail!: () => void;
      const gate = new Promise<void>((_, reject) => { fail = () => reject(new Error('save failed')); });
      const save = spyOn(manager['sessionRepository'], 'save').mockImplementation(() => gate);

      const deleted = manager.deleteWorker(session.id, worker.id);
      await until(() => save.mock.calls.length > 0);
      expect(await manager.deliverWorkerNotification(session.id, worker.id, timerParams('EMBEDDED_HELD'))).toEqual({ ok: true, queued: true });
      expect(loops.spawns()).toBe(1);
      fail();
      await expect(deleted).rejects.toThrow('save failed');
      save.mockRestore();

      await until(() => loops.spawns() === 2);
      loops.children[1].push({ v: 1, type: 'ready' });
      await until(() => loops.children[1].texts.join('').includes('action=EMBEDDED_HELD'));
      // The row goes once the process shows it took the notice.
      expect(await rowsOf(session.id)).toHaveLength(1);
      loops.children[1].push({ v: 1, type: 'state', state: 'idle' });
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(loops.children.map((c) => c.texts.join('')).join(''), 'action=EMBEDDED_HELD')).toBe(1);
    });
  });

  // Without the ownership check in the re-arm after a failure these fail: 'arms none for a worker the
  // outbox has cleared' and 'arms none for a live worker with nothing owned'.
  describe('a failed read arms a retry only while the outbox owns something of the worker', () => {
    async function unreadable() {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const reads = { fail: false, rejected: 0 };
      const repository: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: async (id) => {
          if (reads.fail) {
            reads.rejected += 1;
            throw new Error('database is locked');
          }
          return real.listBySession(id);
        },
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      const { manager } = await setup({ repository, retry: { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] } });
      const fixture = await sessionWithPtyAgent(manager);
      /** Kick with every read rejected, and report the retry state once the drain has failed. */
      const kickUnreadable = async (): Promise<number> => {
        reads.fail = true;
        outboxOf(manager).kick(fixture.session.id, fixture.agent.id);
        await until(() => reads.rejected > 0);
        await settle();
        return outboxOf(manager).pendingRetryCount();
      };
      return { manager, kickUnreadable, ...fixture };
    }

    async function refuse(context: Awaited<ReturnType<typeof unreadable>>) {
      context.terminalControl.lose();
      expect(await context.manager.deliverWorkerNotification(context.session.id, context.agent.id, timerParams('OWNED')))
        .toEqual({ ok: true, queued: true });
    }

    it('arms none for a worker the outbox has cleared', async () => {
      const context = await unreadable();
      await refuse(context);
      outboxOf(context.manager).clearWorker(context.session.id, context.agent.id);

      expect(await context.kickUnreadable()).toBe(0);
    });

    it('arms one while a row of the worker is owned', async () => {
      const context = await unreadable();
      await refuse(context);

      expect(await context.kickUnreadable()).toBe(1);
    });

    it('arms none for a live worker with nothing owned', async () => {
      const context = await unreadable();

      expect(await context.kickUnreadable()).toBe(0);
    });
  });

  describe('shutdown', () => {
    it('after the outbox is disposed a drain starts no further attempt', async () => {
      let dispose: () => void = () => undefined;
      const { manager } = await setup({
        wrapPty: (pty) => {
          const write = pty.write.bind(pty);
          pty.write = (data: string) => {
            const accepted = write(data);
            if (data.includes('action=SHUT_ONE')) dispose();
            return accepted;
          };
        },
      });
      dispose = () => manager.disposeNotificationOutbox();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      await settle(250);
      control.lose();
      for (const name of ['SHUT_ONE', 'SHUT_TWO', 'SHUT_THREE']) {
        await manager.deliverWorkerNotification(session.id, agent.id, timerParams(name));
      }

      await control.attach();
      await until(() => allWrites().includes('action=SHUT_ONE'));
      await settle(SHORT_RETRY.ptyMs * 4);

      expect(allWrites()).not.toContain('action=SHUT_TWO');
      expect(allWrites()).not.toContain('action=SHUT_THREE');
      expect((await rowsOf(session.id)).length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('an attempt by the outbox', () => {
    // Mutation: the drain not setting `whenBusy` fails this test.
    it('tells the worker to refuse while busy instead of keeping its own copy: the row is the queue', async () => {
      const attempts: Array<string | undefined> = [];
      const rows: DeferredWorkerNotificationRecord[] = [];
      const outbox = new NotificationOutbox({
        repository: {
          insert: async (row) => { rows.push(row); },
          listBySession: async () => rows,
          countBySession: async () => rows.length,
          deleteByIds: async () => 0,
        },
        attempt: async (_sessionId, _workerId, _params, opts) => {
          attempts.push(opts.whenBusy);
          return { ok: true };
        },
        canDrain: () => true,
        workerKind: () => 'embedded',
        isPtyAttached: () => false,
        typingGate: () => 'go',
        lastActivityAt: () => null,
        lastLeftAskingAt: () => null,
        answerQuietUntil: () => null,
        submitSettleMs: 0,
      });
      expect(await outbox.submit({ sessionId: 's', workerId: 'w', params: timerParams('BUSY') })).toEqual({ ok: true });

      expect(attempts).toEqual(['refuse']);
      outbox.clearSession('s');
    });

    // The end of a turn can be reported while the attempt it refused has not returned yet.
    it('writes the notice once when the worker is reported free before the refused attempt returns', async () => {
      const rows: DeferredWorkerNotificationRecord[] = [];
      let attempts = 0;
      let refuseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => { refuseFirst = resolve; });
      const outbox = new NotificationOutbox({
        repository: {
          insert: async (row) => { rows.push(row); },
          listBySession: async () => [...rows],
          countBySession: async () => rows.length,
          deleteByIds: async (ids) => {
            const before = rows.length;
            rows.splice(0, rows.length, ...rows.filter((r) => !ids.includes(r.id)));
            return before - rows.length;
          },
        },
        attempt: async () => {
          attempts += 1;
          if (attempts > 1) return { ok: true };
          await firstHeld;
          return { ok: false, error: 'turn in progress', reason: 'embedded-delivery-failed' };
        },
        canDrain: () => true,
        workerKind: () => 'embedded',
        isPtyAttached: () => false,
        typingGate: () => 'go',
        lastActivityAt: () => null,
        lastLeftAskingAt: () => null,
        answerQuietUntil: () => null,
        submitSettleMs: 0,
      });

      const submitted = outbox.submit({ sessionId: 's', workerId: 'w', params: timerParams('RACE') });
      await until(() => attempts === 1);
      outbox.kickIfWaiting('s', 'w');
      refuseFirst();

      expect(await submitted).toEqual({ ok: true, queued: true });
      await until(() => rows.length === 0);
      expect(attempts).toBe(2);
      outbox.clearSession('s');
    });
  });

  describe('a notice written to an embedded worker stays stored until its process takes it', () => {
    /** An outbox over an in-memory table; every attempt "writes" and hands out its own `taken`. */
    function writingOutbox() {
      const rows: DeferredWorkerNotificationRecord[] = [];
      const deleted: string[] = [];
      const writes: Array<{ rowId: string; params: PtyNotificationParams; take: (outcome: WrittenNoticeOutcome) => void }> = [];
      const repositoryCalls: string[] = [];
      const outbox = new NotificationOutbox({
        repository: {
          insert: async (row) => { repositoryCalls.push('insert'); rows.push(row); },
          listBySession: async () => { repositoryCalls.push('list'); return [...rows]; },
          countBySession: async () => rows.length,
          deleteByIds: async (ids) => {
            repositoryCalls.push('delete');
            const before = rows.length;
            deleted.push(...ids);
            rows.splice(0, rows.length, ...rows.filter((r) => !ids.includes(r.id)));
            return before - rows.length;
          },
        },
        attempt: async (_sessionId, _workerId, params, opts) => {
          let take!: (outcome: WrittenNoticeOutcome) => void;
          opts.onTakenPending?.(new Promise<WrittenNoticeOutcome>((resolve) => { take = resolve; }));
          writes.push({ rowId: opts.rowId!, params, take });
          return { ok: true };
        },
        canDrain: () => true,
        workerKind: () => 'embedded',
        isPtyAttached: () => false,
        typingGate: () => 'go',
        lastActivityAt: () => null,
        lastLeftAskingAt: () => null,
        answerQuietUntil: () => null,
        submitSettleMs: 600_000,
        retry: { ptyMs: 600_000, embeddedOffsetsMs: [600_000] },
      });
      const submit = (action: string, extra: Record<string, string> = {}) =>
        outbox.submit({ sessionId: 's', workerId: 'w', params: timerParams(action, extra) });
      const fieldsOf = (index: number) => writes[index].params.fields as Record<string, string>;
      /** The outcome of `take` is handled in promise callbacks only. */
      const take = async (index: number, outcome: WrittenNoticeOutcome) => {
        writes[index].take(outcome);
        await settle(5);
      };
      /** Another trigger for the worker (its next `ready`, say). */
      const trigger = async () => {
        outbox.kick('s', 'w');
        await settle(5);
      };
      return { outbox, rows, deleted, writes, repositoryCalls, submit, fieldsOf, take, trigger };
    }

    it('answers delivered at the write and keeps the row; taken deletes it once, with no settle time', async () => {
      const c = writingOutbox();

      expect(await c.submit('A')).toEqual({ ok: true });
      expect(c.rows).toHaveLength(1);
      // Nothing is written again while the hold stands.
      await c.trigger();
      expect(c.writes).toHaveLength(1);

      await c.take(0, 'taken');
      expect(c.rows).toHaveLength(0);
      expect(c.deleted).toEqual([c.writes[0].rowId]);
      expect(c.outbox.pendingRetryCount()).toBe(0);
      c.outbox.dispose();
    });

    it('writes the next waiting notice only after the one before it was taken', async () => {
      const c = writingOutbox();
      await c.submit('A');
      expect(await c.submit('B')).toEqual({ ok: true, queued: true });
      expect(c.writes).toHaveLength(1);

      await c.take(0, 'taken');
      expect(c.writes).toHaveLength(2);
      expect(c.fieldsOf(1).action).toBe('B');
      c.outbox.dispose();
    });

    it('not taken: the row stays, a retry is armed, no write at once even when one was asked for, and the next says redelivered', async () => {
      const c = writingOutbox();
      await c.submit('A');
      await c.trigger();

      await c.take(0, 'exited');

      expect(c.rows).toHaveLength(1);
      expect(c.outbox.owns(c.rows[0].id)).toBe(true);
      expect(c.outbox.pendingRetryCount()).toBe(1);
      expect(c.writes).toHaveLength(1);
      expect(c.fieldsOf(0)).not.toHaveProperty('redelivered');
      await c.trigger();
      expect(c.fieldsOf(1).redelivered).toBe('true');
      c.outbox.dispose();
    });

    it('keeps a redelivered field the notice already has', async () => {
      const c = writingOutbox();
      await c.submit('A', { redelivered: 'earlier' });
      await c.take(0, 'exited');
      await c.trigger();

      expect(c.fieldsOf(1).redelivered).toBe('earlier');
      c.outbox.dispose();
    });

    it('a row taken on its third write is deleted', async () => {
      const c = writingOutbox();
      await c.submit('A');
      for (const index of [0, 1]) {
        await c.take(index, 'exited');
        await c.trigger();
      }
      expect(c.writes).toHaveLength(3);

      await c.take(2, 'taken');

      expect(c.rows).toHaveLength(0);
      c.outbox.dispose();
    });

    it('gives up a row not taken three times: one error log without the text, the row stays, the next one gets a retry', async () => {
      const c = writingOutbox();
      const errorSpy = spyOn(rootLogger, 'error');
      errorSpy.mockClear();
      try {
        await c.submit('GIVEN_UP');
        await c.submit('BEHIND');
        const rowId = c.writes[0].rowId;
        for (const index of [0, 1]) {
          await c.take(index, 'exited');
          expect(c.outbox.owns(rowId)).toBe(true);
          expect(linesOf(errorSpy, 's')).toEqual([]);
          await c.trigger();
        }

        await c.take(2, 'exited');

        expect(c.outbox.owns(rowId)).toBe(false);
        expect(c.rows.map((r) => r.id)).toContain(rowId);
        expect(c.deleted).toEqual([]);
        expect(linesOf(errorSpy, 's')).toHaveLength(1);
        expect(linesOf(errorSpy, 's')[0][0]).toEqual({ sessionId: 's', workerId: 'w', rowId, kind: 'internal-timer', count: 3 });
        expect(c.outbox.pendingRetryCount()).toBe(1);
        await c.trigger();
        expect(c.writes).toHaveLength(4);
        expect(c.fieldsOf(3).action).toBe('BEHIND');
        expect(c.fieldsOf(3)).not.toHaveProperty('redelivered');
      } finally {
        errorSpy.mockRestore();
        c.outbox.dispose();
      }
    });

    it('a newer tick replaces a written one: the late answer of the old hold changes nothing', async () => {
      for (const outcome of ['taken', 'exited', 'stopped'] as const) {
        const c = writingOutbox();
        const tick = (action: string) =>
          c.outbox.submit({ sessionId: 's', workerId: 'w', params: timerParams(action), sourceId: 'timer:t1', replaceSourceId: true });
        await tick('OLD');
        const oldId = c.writes[0].rowId;
        expect(await tick('NEW')).toEqual({ ok: true, queued: true });
        expect(c.rows.map((r) => r.id)).not.toContain(oldId);

        await c.take(0, outcome);
        if (outcome !== 'taken') await c.trigger();

        expect(c.deleted).toEqual([oldId]);
        expect(c.writes).toHaveLength(2);
        expect(c.fieldsOf(1).action).toBe('NEW');
        expect(c.fieldsOf(1)).not.toHaveProperty('redelivered');
        expect(c.rows).toHaveLength(1);
        c.outbox.dispose();
      }
    });

    it('stopped: the row stays, a retry is armed, nothing counts toward giving up, and every later write says redelivered', async () => {
      const c = writingOutbox();
      const errorSpy = spyOn(rootLogger, 'error');
      errorSpy.mockClear();
      try {
        await c.submit('A');
        for (const index of [0, 1, 2]) {
          await c.take(index, 'stopped');
          expect(c.outbox.pendingRetryCount()).toBe(1);
          await c.trigger();
        }

        expect(c.outbox.owns(c.writes[0].rowId)).toBe(true);
        expect(c.writes).toHaveLength(4);
        expect(c.fieldsOf(3).redelivered).toBe('true');
        expect(linesOf(errorSpy, 's')).toEqual([]);
      } finally {
        errorSpy.mockRestore();
        c.outbox.dispose();
      }
    });

    it('counts only the exits nobody asked for toward giving up', async () => {
      const c = writingOutbox();
      await c.submit('A');
      const rowId = c.writes[0].rowId;
      for (const [index, outcome] of (['exited', 'stopped', 'exited'] as const).entries()) {
        await c.take(index, outcome);
        await c.trigger();
      }
      expect(c.outbox.owns(rowId)).toBe(true);

      await c.take(3, 'exited');

      expect(c.outbox.owns(rowId)).toBe(false);
      c.outbox.dispose();
    });

    for (const [name, clear] of [
      ['the worker is cleared', (o: NotificationOutbox) => o.clearWorker('s', 'w')],
      ['the session is cleared', (o: NotificationOutbox) => o.clearSession('s')],
      ['the server shuts down', (o: NotificationOutbox) => o.dispose()],
    ] as const) {
      for (const outcome of ['taken', 'exited', 'stopped'] as const) {
        it(`does nothing with a '${outcome}' answered after ${name}`, async () => {
          const c = writingOutbox();
          await c.submit('A');
          // A drain was asked for while the hold stood: the end of the hold would start one.
          await c.trigger();

          clear(c.outbox);
          expect(c.outbox['typingHolds'].size).toBe(0);
          const calls = c.repositoryCalls.length;
          const kick = spyOn(c.outbox, 'kick');
          await c.take(0, outcome);

          expect(c.repositoryCalls).toHaveLength(calls);
          expect(kick).not.toHaveBeenCalled();
          expect(c.outbox.pendingRetryCount()).toBe(0);
          c.outbox.dispose();
        });
      }
    }
  });

  describe('ownership', () => {
    /** An outbox that may not drain, over a repository whose insert can be made to fail. */
    function heldOutbox(failInsert: boolean) {
      const seen: Array<{ id: string; ownedDuringInsert: boolean }> = [];
      const outbox: NotificationOutbox = new NotificationOutbox({
        repository: {
          insert: async (row) => {
            seen.push({ id: row.id, ownedDuringInsert: outbox.owns(row.id) });
            if (failInsert) throw new Error('disk full');
          },
          listBySession: async () => [],
          countBySession: async () => 0,
          deleteByIds: async () => 0,
        },
        attempt: async () => ({ ok: true }),
        canDrain: () => false,
        workerKind: () => 'pty',
        isPtyAttached: () => true,
        typingGate: () => 'go',
        lastActivityAt: () => null,
        lastLeftAskingAt: () => null,
        answerQuietUntil: () => null,
        submitSettleMs: 0,
      });
      const submit = () => outbox.submit({ sessionId: 's', workerId: 'w', params: timerParams('OWNS') });
      return { outbox, seen, submit };
    }

    it('owns a row from before its insert until the session is cleared, and no other row', async () => {
      const { outbox, seen, submit } = heldOutbox(false);

      expect(await submit()).toEqual({ ok: true, queued: true });

      expect(seen).toHaveLength(1);
      expect(seen[0].ownedDuringInsert).toBe(true);
      expect(outbox.owns(seen[0].id)).toBe(true);
      expect(outbox.owns('another-row')).toBe(false);
      outbox.clearSession('s');
      expect(outbox.owns(seen[0].id)).toBe(false);
    });

    // Mutation: not releasing the ownership in the failed-insert path fails this test.
    it('releases the ownership of a row whose insert failed', async () => {
      const { outbox, seen, submit } = heldOutbox(true);

      expect(await submit()).toMatchObject({ ok: false, reason: 'deferral-failed' });

      expect(seen).toHaveLength(1);
      expect(outbox.owns(seen[0].id)).toBe(false);
    });
  });

  describe('options', () => {
    it('replaceSourceId keeps one waiting notice per source: the newer tick replaces the older, other sources stay', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      const tick = (action: string) =>
        manager.deliverWorkerNotification(session.id, agent.id, timerParams(action), { sourceId: 'timer:a', replaceSourceId: true });
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('OTHER-SOURCE'), { sourceId: 'timer:b', replaceSourceId: true });

      expect(await tick('OLD')).toEqual({ ok: true, queued: true });
      expect(await tick('NEW')).toEqual({ ok: true, queued: true });

      const rows = await rowsOf(session.id);
      expect(rows.map((r) => r.sourceId).sort()).toEqual(['timer:a', 'timer:b']);
      expect(rows.find((r) => r.sourceId === 'timer:a')!.paramsJson).toContain('NEW');
      expect(rows.find((r) => r.sourceId === 'timer:a')!.paramsJson).not.toContain('OLD');
    });

    it('immediateOnly attempts once and records nothing: a refusal is today\'s result', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NOW'), { immediateOnly: true });

      expect(result).toMatchObject({ ok: false, reason: 'pty-inactive' });
      expect(await rowsOf(session.id)).toHaveLength(0);
    });
  });

  describe('an agent worker is not attached until its agent is ready', () => {
    // The cap is far longer than any test: readiness comes only from the terminal's own output, so no
    // assertion below depends on how fast the runner is. `startAgent` is what a started agent does: the
    // login shell prints its sentinel (the command is typed) and the agent draws its first frame.
    const SLOW_CAP = { minOutputBytes: 100, settleMs: 5, capMs: 600_000 };

    /** The fixture's own mock of the worker's current terminal: a terminal the fixture did not create fails here. */
    function agentPty(manager: SessionManager, sessionId: string, workerId: string): MockPty {
      const internal = manager.getWorker(sessionId, workerId);
      const current = internal && 'pty' in internal ? internal.pty : null;
      const mock = ptyFactory.instances.find((p) => p === current);
      if (!mock) throw new Error('the worker has no terminal made by the fixture');
      return mock;
    }

    async function sessionWithAgent(manager: SessionManager) {
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
        agentId: 'claude-code',
      });
      const agent = session.workers.find((w) => w.type === 'agent')!;
      const startAgent = () => {
        agentPty(manager, session.id, agent.id).simulateData('x'.repeat(200));
      };
      return { session, agent, startAgent, control: terminalControl(manager, session.id, agent.id) };
    }

    it('a waiting row is not typed into the login shell at attach: nothing is written until the agent is ready, then once', async () => {
      const { manager } = await setup({ readiness: SLOW_CAP });
      const { session, agent, startAgent, control } = await sessionWithAgent(manager);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AGENT_A'))).toEqual({ ok: true, queued: true });

      await control.attach();
      await settle(30);
      expect(allWrites()).not.toContain('action=AGENT_A');
      expect(await rowsOf(session.id)).toHaveLength(1);

      startAgent();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=AGENT_A')).toBe(1);
    });

    it('a cap that expires before the agent command was typed does not open the terminal', async () => {
      // The login shell never prints its sentinel, so the command is never typed and the readiness wait
      // can only end at its cap. A cap is not readiness: the row stays, and each later check costs a
      // wait of its own, with the cap warn as its only log.
      ptyFactory.setAutoEmitSentinel(false);
      const { manager } = await setup({ readiness: { minOutputBytes: 100, settleMs: 5, capMs: 40 } });
      const { session, agent } = await sessionWithAgent(manager);
      const warns = spyOn(rootLogger, 'warn');
      try {
        expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NEVER_TYPED'))).toEqual({ ok: true, queued: true });

        await settle(300);

        expect(allWrites()).not.toContain('action=NEVER_TYPED');
        expect(await rowsOf(session.id)).toHaveLength(1);
        const messages = linesOf(warns, session.id).map((c) => String(c[1]));
        expect(messages.length).toBeGreaterThan(0);
        expect(messages.filter((m) => !m.includes('was not ready'))).toEqual([]);

        const pty = agentPty(manager, session.id, agent.id);
        pty.emitRaw(`${pty.loginShellSentinel}\n`);
        pty.simulateData('x'.repeat(200));

        await until(async () => (await rowsOf(session.id)).length === 0);
        expect(countOf(allWrites(), 'action=NEVER_TYPED')).toBe(1);
      } finally {
        warns.mockRestore();
      }
    });

    it('a re-activated terminal whose command was not typed yet is not opened by a cap, whatever the previous one did', async () => {
      const { manager } = await setup({ readiness: { minOutputBytes: 100, settleMs: 5, capMs: 40 } });
      const { session, agent, startAgent, control } = await sessionWithAgent(manager);
      startAgent();
      await settle(30);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('SECOND_TERMINAL'))).toEqual({ ok: true, queued: true });
      ptyFactory.setAutoEmitSentinel(false);

      await control.attach();
      await settle(300);

      expect(allWrites()).not.toContain('action=SECOND_TERMINAL');
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('a notice sent between attach and ready comes back queued, and is delivered once after ready', async () => {
      const { manager } = await setup({ readiness: SLOW_CAP });
      const { session, agent, startAgent } = await sessionWithAgent(manager);

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AGENT_C'));

      expect(result).toEqual({ ok: true, queued: true });
      await settle(30);
      expect(allWrites()).not.toContain('action=AGENT_C');
      startAgent();
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=AGENT_C')).toBe(1);
    });

    // The quiet path: the floor is far above what these terminals print and the cap far beyond the test.
    const QUIET = { minOutputBytes: 1000, settleMs: 5, quietUnderFloorMs: 200, capMs: 600_000 };

    it('output under the floor then quiet: the notice is typed at the quiet time', async () => {
      const { manager } = await setup({ readiness: QUIET });
      const { session, agent } = await sessionWithAgent(manager);
      agentPty(manager, session.id, agent.id).simulateData('x'.repeat(200));
      const lastChunkAt = Date.now();

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('UNDER_FLOOR'))).toEqual({ ok: true, queued: true });
      await settle(40);
      expect(allWrites()).not.toContain('action=UNDER_FLOOR');

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=UNDER_FLOOR')).toBe(1);
      const typed = writeLog.find((w) => w.data.includes('action=UNDER_FLOOR'))!;
      expect(typed.at - lastChunkAt).toBeGreaterThanOrEqual(QUIET.quietUnderFloorMs - 5);
    });

    it('no output at all after the injection: the notice is typed at the quiet time', async () => {
      const { manager } = await setup({ readiness: QUIET });
      const startedAt = Date.now();
      const { session, agent } = await sessionWithAgent(manager);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('SILENT'))).toEqual({ ok: true, queued: true });
      await settle(40);
      expect(allWrites()).not.toContain('action=SILENT');

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=SILENT')).toBe(1);
      const typed = writeLog.find((w) => w.data.includes('action=SILENT'))!;
      expect(typed.at - startedAt).toBeGreaterThanOrEqual(QUIET.quietUnderFloorMs - 5);
    });

    it('under the floor with a chunk before the quiet time ends: the quiet time starts again', async () => {
      const { manager } = await setup({ readiness: { ...QUIET, quietUnderFloorMs: 400 } });
      const { session, agent } = await sessionWithAgent(manager);
      const pty = agentPty(manager, session.id, agent.id);
      pty.simulateData('x'.repeat(100));
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('RESTARTED'))).toEqual({ ok: true, queued: true });

      await settle(250);
      pty.simulateData('x'.repeat(100));
      const lastChunkAt = Date.now();
      await settle(250); // past the first quiet time, inside the second
      expect(allWrites()).not.toContain('action=RESTARTED');
      expect(await rowsOf(session.id)).toHaveLength(1);

      await until(async () => (await rowsOf(session.id)).length === 0);
      const typed = writeLog.find((w) => w.data.includes('action=RESTARTED'))!;
      expect(typed.at - lastChunkAt).toBeGreaterThanOrEqual(400 - 5);
    });

    it('a command that was never typed is not opened by the quiet time', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const { manager } = await setup({ readiness: { ...QUIET, quietUnderFloorMs: 20 } });
      const { session, agent } = await sessionWithAgent(manager);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NOT_TYPED'))).toEqual({ ok: true, queued: true });
      await settle(200);

      expect(allWrites()).not.toContain('action=NOT_TYPED');
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('a terminal that was replaced while the wait ran does not open the newer one', async () => {
      // Fake timers drive the readiness caps of two terminals of one worker: the first terminal's cap
      // expires while the second is still waiting.
      const { manager } = await setup({ readiness: { minOutputBytes: 100, settleMs: 5, capMs: 1000 } });
      const { session, agent, control } = await sessionWithAgent(manager);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AGENT_D'))).toEqual({ ok: true, queued: true });
      jest.useFakeTimers();
      try {
        await control.attach();
        jest.advanceTimersByTime(600);
        control.lose();
        await control.attach();
        // Fake timers also stop Bun.sleep; microtasks are enough for the in-memory drain.
        const flush = async () => { for (let i = 0; i < 300; i++) await Promise.resolve(); };

        jest.advanceTimersByTime(500);
        await flush();
        // The first terminal's wait has ended (it began 1100 ms ago); the second began 500 ms ago.
        expect(allWrites()).not.toContain('action=AGENT_D');
        expect(await rowsOf(session.id)).toHaveLength(1);

        jest.advanceTimersByTime(600);
        await flush();
        // The Enter of the notice just typed, before the fake timers are dropped with it.
        jest.advanceTimersByTime(TEST_NOTIFICATION_ENTER.noEchoMs);
        await flush();
        jest.useRealTimers();
        await until(async () => (await rowsOf(session.id)).length === 0);
        expect(countOf(allWrites(), 'action=AGENT_D')).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('pause, resume and the digest', () => {
    const messageToQueue = () => messageParams('/messages/waiting.md');

    // A resume spawns a new agent terminal; the flush waits for that agent to start, so the fixture's
    // agent draws its first frame shortly after every spawn.
    const agentStartsOnSpawn = (pty: MockPty) => { setTimeout(() => pty.simulateData('x'.repeat(200)), 30); };

    it('no drain while the session is paused or resuming: a waiting row arrives once, inside the digest, not also singly', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, messageToQueue())).toEqual({ ok: true, queued: true });

      await manager.pauseSession(session.id, 'user');
      expect(await rowsOf(session.id)).toHaveLength(1);
      await manager.resumeSession(session.id);
      await until(async () => allWrites().includes('[internal:paused-digest]'));
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(SHORT_RETRY.ptyMs * 4);

      const written = allWrites();
      expect(countOf(written, '[internal:paused-digest]')).toBe(1);
      // The digest lists the notice once; a second occurrence would be a single delivery of the same row.
      expect(countOf(written, '[internal:message]')).toBe(1);
      expect(countOf(written, 'path=/messages/waiting.md')).toBe(1);
      expect(written.indexOf('[internal:message]')).toBeGreaterThan(written.indexOf('[internal:paused-digest]'));
    });

    it('the resume flush settles only after its digest text was written (the hold ends before the digests, not after the flush)', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, messageToQueue());
      await manager.pauseSession(session.id, 'user');
      const original = manager.flushDeferredNotifications.bind(manager);
      let digestWrittenWhenFlushSettled = null as boolean | null;
      manager.flushDeferredNotifications = async (...args: Parameters<typeof original>) => {
        await original(...args);
        digestWrittenWhenFlushSettled = allWrites().includes('[internal:paused-digest]');
      };

      await manager.resumeSession(session.id);
      await until(() => digestWrittenWhenFlushSettled !== null);

      expect(digestWrittenWhenFlushSettled).toBe(true);
    });

    it('a notice sent while the resume flush is still running is delivered once as itself, ahead of the digest', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      await settle(250);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, messageToQueue());
      await manager.pauseSession(session.id, 'user');

      await manager.resumeSession(session.id);
      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('DURING_FLUSH'));

      expect(result).toEqual({ ok: true, queued: true });
      await until(async () => allWrites().includes('action=DURING_FLUSH'));
      await until(async () => allWrites().includes('[internal:paused-digest]'));
      const all = allWrites();
      // Its row is older than the digest's own, and the outbox delivers oldest first.
      expect(all.indexOf('action=DURING_FLUSH')).toBeLessThan(all.indexOf('[internal:paused-digest]'));
      expect(countOf(all, 'action=DURING_FLUSH')).toBe(1);
      expect(countOf(all, 'count=1')).toBe(1);
    });

    it('a notice for a worker without a digest that arrives after the flush listed its rows is delivered when the flush settles, with no other trigger', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      let duringFlush: (() => Promise<unknown>) | null = null;
      const hooked: DeferredWorkerNotificationRepository = {
        insert: (...args) => real.insert(...args),
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        // The flush removes the rows it listed before it releases the resume hold: a notice recorded here
        // arrived after the listing and is in no digest.
        deleteByIds: async (ids) => {
          const hook = duringFlush;
          duringFlush = null;
          await hook?.();
          return real.deleteByIds(ids);
        },
      };
      const { manager } = await setup({ repository: hooked, wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const other = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Other' }))!;
      await startAgentPty(manager, session.id, other.id);
      await settle(250);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, messageToQueue());
      await manager.pauseSession(session.id, 'user');
      let hookResult: unknown = null;
      duringFlush = async () => {
        hookResult = await manager.deliverWorkerNotification(session.id, other.id, timerParams('OTHER_AFTER_LISTING'));
      };

      await manager.resumeSession(session.id);
      await until(() => hookResult !== null);

      expect(hookResult).toEqual({ ok: true, queued: true });
      await until(async () => !(await rowsOf(session.id)).some((r) => r.workerId === other.id));
      expect(countOf(allWrites(), 'action=OTHER_AFTER_LISTING')).toBe(1);
    });

    it('a pause whose save throws leaves the session live and its waiting row is still delivered once the worker is reachable', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      await settle(250);
      control.lose();
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('PAUSE_FAILED'))).toEqual({ ok: true, queued: true });
      const save = spyOn(SqliteSessionRepository.prototype, 'save').mockRejectedValueOnce(new Error('disk full'));
      try {
        await expect(manager.pauseSession(session.id, 'user')).rejects.toThrow('disk full');
      } finally {
        save.mockRestore();
      }
      expect(manager.getSession(session.id)).toBeDefined();
      expect(await rowsOf(session.id)).toHaveLength(1);

      await control.attach();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=PAUSE_FAILED')).toBe(1);
    });

    it('a pause whose save throws re-arms the retry: a worker that becomes reachable without an attach still receives it', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      await settle(250);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('PAUSE_RETRY'));
      const save = spyOn(SqliteSessionRepository.prototype, 'save').mockRejectedValueOnce(new Error('disk full'));
      try {
        await expect(manager.pauseSession(session.id, 'user')).rejects.toThrow('disk full');
      } finally {
        save.mockRestore();
      }
      const internal = manager.getWorker(session.id, agent.id);
      if (!internal || !('pty' in internal)) throw new Error('not a PTY worker');
      await settle(SHORT_RETRY.ptyMs * 3);
      internal.pty = control.original as never;

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=PAUSE_RETRY')).toBe(1);
    });

    it('a resume that fails after the session was saved does not keep the hold: a later notice is delivered', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent } = await sessionWithPtyAgent(manager);
      await settle(250);
      await manager.pauseSession(session.id, 'user');
      await manager.setBranchWatcherCallbacks({
        startWatching: async () => { throw new Error('watcher failed'); },
        stopWatching: () => undefined,
      });
      await expect(manager.resumeSession(session.id)).rejects.toThrow('watcher failed');
      expect(manager.getSession(session.id)).toBeDefined();
      await startAgentPty(manager, session.id, agent.id);

      const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AFTER_FAILED_RESUME'));

      expect(result).toEqual({ ok: true });
      expect(countOf(allWrites(), 'action=AFTER_FAILED_RESUME')).toBe(1);
    });

    it('a second resume that returns the already-live session does not release the first resume\'s hold', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session, agent } = await sessionWithPtyAgent(manager);
      await settle(250);
      await manager.pauseSession(session.id, 'user');
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await manager.setBranchWatcherCallbacks({ startWatching: async () => { await gate; }, stopWatching: () => undefined });
      const first = manager.resumeSession(session.id);
      try {
        await until(() => manager.getSession(session.id) !== undefined);

        await manager.resumeSession(session.id);
        const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BEHIND_THE_HOLD'));

        expect(result).toEqual({ ok: true, queued: true });
        await settle(60);
        expect(allWrites()).not.toContain('action=BEHIND_THE_HOLD');
      } finally {
        release();
        await first;
      }
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(countOf(allWrites(), 'action=BEHIND_THE_HOLD')).toBe(1);
    });

    it('a resume of a session that is live and holds nothing releases nothing and kicks nobody', async () => {
      const { manager } = await setup({ wrapPty: agentStartsOnSpawn });
      const { session } = await sessionWithPtyAgent(manager);
      const kicks = spyOn(NotificationOutbox.prototype, 'kickSession');
      try {
        await manager.resumeSession(session.id);

        expect(kicks).not.toHaveBeenCalled();
      } finally {
        kicks.mockRestore();
      }
    });

    describe('a failed delete in the resume flush', () => {
      /** Fails the delete of every row of the given workers, once each (the flush's first try). */
      function failingDeletes(failFor: () => Set<string>) {
        const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
        const repository: DeferredWorkerNotificationRepository = {
          insert: (...args) => real.insert(...args),
          listBySession: (id) => real.listBySession(id),
          countBySession: (id) => real.countBySession(id),
          deleteByIds: async (ids) => {
            if (ids.some((id) => failFor().has(id))) throw new Error('database is locked');
            return real.deleteByIds(ids);
          },
        };
        return repository;
      }

      it('its rows stay, it gets no digest, the hold is released and a later live notice is delivered', async () => {
        let failing = new Set<string>();
        const { manager } = await setup({ repository: failingDeletes(() => failing), wrapPty: agentStartsOnSpawn });
        const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
        control.lose();
        await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/stuck.md'));
        await manager.pauseSession(session.id, 'user');
        failing = new Set((await rowsOf(session.id)).map((r) => r.id));
        const original = manager.flushDeferredNotifications.bind(manager);
        let settled = false;
        manager.flushDeferredNotifications = async (...args: Parameters<typeof original>) => {
          try { await original(...args); } finally { settled = true; }
        };

        await manager.resumeSession(session.id);
        await until(() => settled);

        expect(allWrites()).not.toContain('[internal:paused-digest]');
        expect(await rowsOf(session.id)).toHaveLength(1);
        const live = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AFTER_FAILED_DELETE'));
        expect(live).toEqual({ ok: true });
        expect(countOf(allWrites(), 'action=AFTER_FAILED_DELETE')).toBe(1);
      });

      it('the first worker\'s failed delete does not stop the second worker\'s digest', async () => {
        let failing = new Set<string>();
        const { manager } = await setup({ repository: failingDeletes(() => failing), wrapPty: agentStartsOnSpawn });
        const { session, agent: first, terminalControl: firstControl } = await sessionWithPtyAgent(manager);
        const second = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Second' }))!;
        const secondControl = await startedAgentControl(manager, session.id, second.id);
        firstControl.lose();
        secondControl.lose();
        await manager.deliverWorkerNotification(session.id, first.id, messageParams('/messages/first.md'));
        await manager.deliverWorkerNotification(session.id, second.id, messageParams('/messages/second.md'));
        await manager.pauseSession(session.id, 'user');
        failing = new Set((await rowsOf(session.id)).filter((r) => r.workerId === first.id).map((r) => r.id));

        await manager.resumeSession(session.id);
        await until(() => allWrites().includes('path=/messages/second.md'));

        const written = allWrites();
        expect(written).not.toContain('path=/messages/first.md');
        expect(countOf(written, '[internal:paused-digest]')).toBe(1);
        await until(async () => (await rowsOf(session.id)).length === 1);
        expect((await rowsOf(session.id)).map((r) => r.workerId)).toEqual([first.id]);
      });
    });

    it('the digest is itself recorded; a refused digest stays as a row and is retried', async () => {
      const real = new SqliteDeferredWorkerNotificationRepository(getDatabase());
      const insertedKinds: string[] = [];
      const recording: DeferredWorkerNotificationRepository = {
        insert: async (row, ...rest) => { insertedKinds.push(row.kind); await real.insert(row, ...rest); },
        listBySession: (id) => real.listBySession(id),
        countBySession: (id) => real.countBySession(id),
        deleteByIds: (ids) => real.deleteByIds(ids),
      };
      let failDigest = true;
      const { manager } = await setup({
        repository: recording,
        wrapPty: (pty) => {
          agentStartsOnSpawn(pty);
          const write = pty.write.bind(pty);
          pty.write = (data: string) => {
            if (failDigest && data.includes('[internal:paused-digest]')) throw new Error('write failed');
            return write(data);
          };
        },
      });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, messageToQueue());
      await manager.pauseSession(session.id, 'user');
      insertedKinds.length = 0;

      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).some((r) => r.kind === 'internal-paused-digest'));
      expect(insertedKinds).toContain('internal-paused-digest');
      expect(allWrites()).not.toContain('Some may need action');

      failDigest = false;
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(allWrites()).toContain('Some may need action');
    });
  });

  describe('the late mark', () => {
    const T0 = Date.parse('2026-12-19T00:00:00.000Z');

    async function waitingThenDelivered(waitedMs: number, params: PtyNotificationParams) {
      setSystemTime(new Date(T0));
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, params);
      setSystemTime(new Date(T0 + waitedMs));
      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);
      return ptyFactory.instances.at(-1)!.writtenData.join('');
    }

    it('delivered 59.999 s after it was recorded: no late and no queuedAt', async () => {
      const written = await waitingThenDelivered(59_999, timerParams('FAST'));
      expect(written).toContain('action=FAST');
      expect(written).not.toContain('late=');
      expect(written).not.toContain('queuedAt=');
    });

    it('delivered 60 s after it was recorded: late=true and the time it was recorded', async () => {
      const written = await waitingThenDelivered(60_000, timerParams('SLOW'));
      expect(written).toContain('late=true');
      expect(written).toContain('queuedAt=');
      expect(written).toContain(new Date(T0).toISOString());
    });

    it('an existing late is kept, not overwritten', async () => {
      const written = await waitingThenDelivered(120_000, timerParams('KEEP', { late: 'already' }));
      expect(written).toContain('late=already');
      expect(written).not.toContain('late=true');
      expect(countOf(written, 'late=')).toBe(1);
    });
  });

  describe('reply instructions', () => {
    it('are written by the seam for a PTY target, after the text, exactly once per delivery', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const sender = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });

      const result = await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/r.md'), {
        replyToSessionId: sender.id,
      });

      expect(result).toEqual({ ok: true });
      const written = control.original.writtenData.join('');
      expect(countOf(written, '[Reply Instructions]')).toBe(1);
      expect(written.indexOf('[internal:message]')).toBeLessThan(written.indexOf('[Reply Instructions]'));
      expect(written).toContain(`toSessionId: ${sender.id}`);
    });

    it('arrive with a retried delivery too, once, and not with the refusal', async () => {
      const { manager } = await setup();
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const sender = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/r.md'), {
        replyToSessionId: sender.id,
      });
      expect(allWrites()).not.toContain('[Reply Instructions]');

      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);

      expect(countOf(allWrites(), '[Reply Instructions]')).toBe(1);
    });
  });

  describe('the idle gate for agent terminals', () => {
    /** Far beyond the test: only a kick or the bound can deliver. */
    const NO_TIMED_RETRY = { ptyMs: 600_000, embeddedOffsetsMs: [] };
    const T0 = Date.parse('2026-12-26T00:00:00.000Z');

    const stateOf = (manager: SessionManager, sessionId: string, workerId: string) =>
      manager.getWorkerActivityState(sessionId, workerId);

    /** Output matching a permission prompt, analysed by the real detector. */
    async function makeAsking(manager: SessionManager, sessionId: string, workerId: string, pty: MockPty): Promise<void> {
      pty.simulateData('\n❯ 1. Yes\n');
      await until(() => stateOf(manager, sessionId, workerId) === 'asking');
    }

    /**
     * Take the dialog off the screen, as the program does when a key answers it, so that the read after
     * the key finds none however late the test runs. Control sequences only: the worker stays `asking`
     * until the key, and sent before the key this adds no fresher output for the gate to wait out.
     */
    const eraseDialog = (pty: MockPty) => pty.simulateData('\x1b[2J\x1b[H');

    async function started(opts: { idleGate?: { maxWaitMs?: number; quietMs?: number; answerQuietMs?: number } | 'production' } = {}) {
      const { manager } = await setup({ retry: NO_TIMED_RETRY, idleGate: opts.idleGate });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      return { manager, session, agent, control, pty: control.original };
    }

    /** One chunk of output: far below the rate at which the detector reports `active`. */
    const print = (pty: MockPty) => pty.simulateData('a few words\n');

    it('output below the activity rate holds the notice although the state is idle; it is typed 2 s after the last chunk', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: 'production' });
      const printedAt = Date.now();
      print(pty);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('HELD'))).toEqual({ ok: true, queued: true });
      expect(stateOf(manager, session.id, agent.id)).toBe('idle');

      await until(() => allWrites().includes('action=HELD'), 1_000);
      expect(typedAt('action=HELD') - printedAt).toBeGreaterThanOrEqual(2_000);
      expect(stateOf(manager, session.id, agent.id)).toBe('idle');
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(outboxOf(manager).pendingRetryCount()).toBe(0);
    }, 15_000);

    it('output that keeps arriving moves the timer: nothing is typed until it has been quiet', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: { quietMs: 400 } });
      const printMarked = () => {
        writeLog.push({ data: '<output>', at: Date.now() });
        print(pty);
      };
      printMarked();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('MOVED'));
      for (let i = 0; i < 5; i++) {
        await settle(200);
        printMarked();
      }

      await until(() => allWrites().includes('action=MOVED'));
      // Measured from the output that came last before the notice, however late this runner was.
      const typed = writeLog.findIndex((w) => w.data.includes('action=MOVED'));
      const lastOutput = writeLog.slice(0, typed).filter((w) => w.data === '<output>').at(-1)!;
      expect(writeLog[typed].at - lastOutput.at).toBeGreaterThanOrEqual(400);
    });

    it('a human keystroke inside the typing window holds the notice, which goes out soon after the window ends', async () => {
      const { manager, session, agent } = await started({ idleGate: { quietMs: 200 } });
      await settle(250);
      const pressedAt = Date.now();
      manager.writeWorkerInput(session.id, agent.id, 'h');

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('TYPING'))).toEqual({ ok: true, queued: true });
      // The typing window is 5 s; the timed retry of this fixture is far beyond the test.
      await until(() => allWrites().includes('action=TYPING'), 2_000);
      expect(typedAt('action=TYPING') - pressedAt).toBeGreaterThanOrEqual(5_000 - TIMER_ROUNDING_MS);
    }, 15_000);

    it('a busy agent is not typed into at 119 s and is at 120 s, with late=true', async () => {
      setSystemTime(new Date(T0));
      const { manager, session, agent, pty } = await started({ idleGate: { quietMs: 600_000 } });
      print(pty);
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BOUND'));

      setSystemTime(new Date(T0 + 119_000));
      print(pty);
      outboxOf(manager).kick(session.id, agent.id);
      await settle();
      expect(allWrites()).not.toContain('action=BOUND');

      setSystemTime(new Date(T0 + 120_000));
      print(pty);
      outboxOf(manager).kick(session.id, agent.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(pty.writtenData.join('')).toContain('action=BOUND');
      expect(pty.writtenData.join('')).toContain('late=true');
    });

    // Mutation: counting the bound from the row's record time alone fails this test only.
    it('a notice that waited behind a prompt for 130 s is not typed the instant the person answers', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: 'production' });
      await makeAsking(manager, session.id, agent.id, pty);
      const recordedAt = Date.now();
      setSystemTime(new Date(recordedAt));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('LONG_PROMPT'));
      const answeredAt = recordedAt + 130_000;
      setSystemTime(new Date(answeredAt));

      eraseDialog(pty);
      manager.writeWorkerInput(session.id, agent.id, '\r');
      await settle(100);
      expect(allWrites()).not.toContain('action=LONG_PROMPT');

      setSystemTime(new Date(answeredAt + 29_000));
      outboxOf(manager).kick(session.id, agent.id);
      await settle(100);
      expect(allWrites()).not.toContain('action=LONG_PROMPT');

      setSystemTime(new Date(answeredAt + 30_000));
      outboxOf(manager).kick(session.id, agent.id);
      await until(() => allWrites().includes('action=LONG_PROMPT'));
    });

    // Mutation: never setting the window fails the 130 s test above, the Enter and Esc cases, the renewal,
    // the cap, the server-writes test and the window-end timer test.
    /** A prompt answered at `t0` under the production gate, with a notice waiting; the clock stays at `t0`. */
    async function answeredPrompt(action: string, key = '\r') {
      const context = await started({ idleGate: 'production' });
      const { manager, session, agent, pty } = context;
      await makeAsking(manager, session.id, agent.id, pty);
      eraseDialog(pty);
      const t0 = Date.now();
      setSystemTime(new Date(t0));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams(action));
      manager.writeWorkerInput(session.id, agent.id, key);
      /** Move the clock to `t0 + ms` and let the outbox look. */
      const at = async (ms: number) => {
        setSystemTime(new Date(t0 + ms));
        outboxOf(manager).kick(session.id, agent.id);
        await settle(100);
      };
      return { ...context, t0, at };
    }

    it.each([['Enter', '\r'], ['Esc', '\x1b']])(
      '%s on a prompt: nothing is typed at 29 s, and the notice is typed at 30 s',
      async (_name, key) => {
        const { at } = await answeredPrompt('WINDOW', key);
        await at(29_000);
        expect(allWrites()).not.toContain('action=WINDOW');

        await at(30_000);
        await until(() => allWrites().includes('action=WINDOW'));
      },
    );

    it('a further key at 20 s renews the window: nothing is typed until 50 s', async () => {
      const { manager, session, agent, t0, at } = await answeredPrompt('RENEWED');
      setSystemTime(new Date(t0 + 20_000));
      manager.writeWorkerInput(session.id, agent.id, '\r');

      await at(49_999);
      expect(allWrites()).not.toContain('action=RENEWED');

      await at(50_000);
      await until(() => allWrites().includes('action=RENEWED'));
    });

    it('a window that keeps being renewed ends at the bound, 120 s after the worker left asking', async () => {
      const { manager, session, agent, t0, at } = await answeredPrompt('CAPPED');
      for (let ms = 20_000; ms <= 100_000; ms += 20_000) {
        setSystemTime(new Date(t0 + ms));
        manager.writeWorkerInput(session.id, agent.id, '\r');
      }

      await at(119_999);
      expect(allWrites()).not.toContain('action=CAPPED');

      await at(120_000);
      await until(() => allWrites().includes('action=CAPPED'));
    });

    it('a worker that leaves asking by output alone keeps the 2 s rule', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: 'production' });
      await makeAsking(manager, session.id, agent.id, pty);
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BY_OUTPUT'));

      // Enough rows to push the prompt out of the part of the screen that is read.
      pty.simulateData('\r\ny'.repeat(12));
      await until(() => stateOf(manager, session.id, agent.id) === 'idle');

      await until(() => allWrites().includes('action=BY_OUTPUT'), 800);
    }, 15_000);

    it('a key on an agent that was never asking starts no window: the 2 s rule holds', async () => {
      const { manager, session, agent } = await started({ idleGate: 'production' });
      const t0 = Date.now();
      setSystemTime(new Date(t0));
      manager.writeWorkerInput(session.id, agent.id, '\r');
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NO_PROMPT'));
      expect(allWrites()).not.toContain('action=NO_PROMPT');

      setSystemTime(new Date(t0 + 2_000));
      outboxOf(manager).kick(session.id, agent.id);
      await until(() => allWrites().includes('action=NO_PROMPT'));
    });

    it('what the server types neither starts the window nor renews it', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: 'production' });
      const windowEnd = () => {
        const worker = manager.getWorker(session.id, agent.id);
        if (worker?.type !== 'agent') throw new Error('not an agent worker');
        return worker.answerQuietUntil;
      };
      const serverTypes = () => manager.writeWorkerInput(session.id, agent.id, '\r', 'server');

      await makeAsking(manager, session.id, agent.id, pty);
      serverTypes();
      expect(windowEnd()).toBeNull();

      await makeAsking(manager, session.id, agent.id, pty);
      const t0 = Date.now();
      setSystemTime(new Date(t0));
      manager.writeWorkerInput(session.id, agent.id, '\r');
      setSystemTime(new Date(t0 + 20_000));
      serverTypes();
      expect(windowEnd()).toBe(t0 + 30_000);
    });

    // Mutation: leaving the window out of the next check time fails this test only.
    it('the outbox looks again when the window ends, without a kick and without spinning', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: { quietMs: 50, answerQuietMs: 500 } });
      await makeAsking(manager, session.id, agent.id, pty);
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('WINDOW_TIMER'));
      const gateSpy = spyOn(outboxOf(manager)['deps'], 'typingGate');

      eraseDialog(pty);
      const pressedAt = Date.now();
      manager.writeWorkerInput(session.id, agent.id, '\r');
      await until(() => allWrites().includes('action=WINDOW_TIMER'));

      expect(Date.now() - pressedAt).toBeGreaterThanOrEqual(500);
      expect(gateSpy.mock.calls.length).toBeLessThanOrEqual(4);
    });

    it('the timer of a held notice is never later than the bound of the head row', async () => {
      const { manager, session, agent, pty } = await started({ idleGate: { maxWaitMs: 120, quietMs: 600_000 } });
      print(pty);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BY_TIMER'))).toEqual({ ok: true, queued: true });
      expect(allWrites()).not.toContain('action=BY_TIMER');

      await until(() => allWrites().includes('action=BY_TIMER'), 100);
    });

    it('an asking agent is never typed into, however old the notice; leaving asking types it', async () => {
      const { manager, session, agent, pty } = await started();
      await makeAsking(manager, session.id, agent.id, pty);
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('PROMPTED'))).toEqual({ ok: true, queued: true });

      setSystemTime(new Date(Date.now() + 3_600_000));
      outboxOf(manager).kick(session.id, agent.id);
      await settle();
      expect(allWrites()).not.toContain('action=PROMPTED');
      expect(await rowsOf(session.id)).toHaveLength(1);
      setSystemTime();

      // The human answers the prompt: the detector leaves asking for idle.
      eraseDialog(pty);
      manager.writeWorkerInput(session.id, agent.id, '\r');

      await until(() => allWrites().includes('action=PROMPTED'));
    });

    it('a notice to an agent at its start-up question is held past the readiness time and the 120 s bound, and typed once it is answered', async () => {
      const { manager } = await setup({ retry: NO_TIMED_RETRY, readiness: { minOutputBytes: 100, settleMs: 450, capMs: 500 } });
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const agent = session.workers.find((w) => w.type === 'agent')!;
      const pty = ptyFactory.instances.at(-1)!;
      const { chunks }: { chunks: string[] } = await Bun.file(
        `${import.meta.dir}/../agents/__tests__/fixtures/screen-trustfolder-no-120x30.json`,
      ).json();
      for (const chunk of chunks) pty.simulateData(chunk);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('TRUST'))).toEqual({ ok: true, queued: true });
      await manager.waitForWorkerReady(session.id, agent.id);
      await settle(200);
      expect(stateOf(manager, session.id, agent.id)).toBe('asking');

      setSystemTime(new Date(Date.now() + 130_000));
      outboxOf(manager).kick(session.id, agent.id);
      await settle();
      expect(allWrites()).not.toContain('action=TRUST');
      expect(await rowsOf(session.id)).toHaveLength(1);
      setSystemTime();

      eraseDialog(pty);
      manager.writeWorkerInput(session.id, agent.id, '\r');

      await until(() => allWrites().includes('action=TRUST'));
    });

    it('a prompt shown at start is already asking when the first notice could be typed', async () => {
      // The settle window is longer than the detector's pattern analysis, as in production.
      const { manager } = await setup({ retry: NO_TIMED_RETRY, readiness: { minOutputBytes: 100, settleMs: 450, capMs: 5000 } });
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const agent = session.workers.find((w) => w.type === 'agent')!;
      const pty = ptyFactory.instances.at(-1)!;
      pty.simulateData(`${'x'.repeat(200)}\n❯ 1. Yes\n`);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AT_START'))).toEqual({ ok: true, queued: true });
      await manager.waitForWorkerReady(session.id, agent.id);
      await settle(100);

      expect(stateOf(manager, session.id, agent.id)).toBe('asking');
      expect(allWrites()).not.toContain('action=AT_START');
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    const humanInputAtOf = (manager: SessionManager, sessionId: string, workerId: string) => {
      const worker = manager.getWorker(sessionId, workerId);
      if (worker?.type !== 'agent') throw new Error('not an agent worker');
      return worker.lastHumanInputAt;
    };

    // Both keys clear the typing flag and leave `asking` at once, before the next screen is painted.
    it.each([['Enter', '\r'], ['Esc', '\x1b']])(
      '%s in asking with old output types nothing in the same tick, and with no answer window the notice goes out 2 s later',
      async (_name, key) => {
        // The window after an answer is off, so this pins that a person's key counts as activity by itself.
        const { manager, session, agent, pty } = await started({ idleGate: { quietMs: 2_000, answerQuietMs: 0 } });
        await makeAsking(manager, session.id, agent.id, pty);
        await manager.deliverWorkerNotification(session.id, agent.id, timerParams('AFTER_KEY'));
        // Before the wait, so that the output is old when the key is pressed.
        eraseDialog(pty);
        await settle(2_100);

        const gateSpy = spyOn(outboxOf(manager)['deps'], 'typingGate');
        const pressedAt = Date.now();
        manager.writeWorkerInput(session.id, agent.id, key);
        expect(stateOf(manager, session.id, agent.id)).toBe('idle');
        expect(allWrites()).not.toContain('action=AFTER_KEY');

        // The timed retry of this fixture is far beyond the test: the outbox re-checks on its own.
        await until(() => allWrites().includes('action=AFTER_KEY'), 1_000);
        expect(typedAt('action=AFTER_KEY') - pressedAt).toBeGreaterThanOrEqual(2_000);
        // One check at the kick and one when the timer is due (a timer may fire a moment early): no spinning.
        expect(gateSpy.mock.calls.length).toBeLessThanOrEqual(4);
      },
      15_000,
    );

    // These keys do not leave `asking`, so that rule is what holds the notice. What the key adds is the
    // record of a person's input, which Enter or Esc alone would not show for them.
    it.each([['an arrow key', '\x1b[B'], ['a typed character', 'y']])(
      '%s in asking is recorded as a person\'s input, and nothing is typed',
      async (_name, key) => {
        const { manager, session, agent, pty } = await started();
        await makeAsking(manager, session.id, agent.id, pty);
        await manager.deliverWorkerNotification(session.id, agent.id, timerParams('MENU'));
        expect(humanInputAtOf(manager, session.id, agent.id)).toBeNull();

        manager.writeWorkerInput(session.id, agent.id, key);
        outboxOf(manager).kick(session.id, agent.id);
        await settle(100);

        expect(humanInputAtOf(manager, session.id, agent.id)).not.toBeNull();
        expect(stateOf(manager, session.id, agent.id)).toBe('asking');
        expect(allWrites()).not.toContain('action=MENU');
      },
    );

    it('a person\'s Enter holds a busy-bound notice only until 120 s', async () => {
      setSystemTime(new Date(T0));
      const { manager, session, agent, control, pty } = await started({ idleGate: { quietMs: 600_000 } });
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BOUND_INPUT'));
      control.giveBack();

      setSystemTime(new Date(T0 + 120_000));
      manager.writeWorkerInput(session.id, agent.id, '\r');
      outboxOf(manager).kick(session.id, agent.id);

      await until(() => pty.writtenData.join('').includes('action=BOUND_INPUT'));
    });

    it('what the server types is not a person\'s input; a keystroke and a panel message are, a focus event is not', async () => {
      const { manager, session, agent } = await started();

      await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/a.md'), { replyToSessionId: session.id });
      await settle(200);
      manager.writeWorkerInput(session.id, agent.id, '\x1b[I');
      manager.writeWorkerInput(session.id, agent.id, '\x1b[O');
      expect(humanInputAtOf(manager, session.id, agent.id)).toBeNull();

      await manager.sendMessage(session.id, null, agent.id, 'from the panel');
      const afterPanel = humanInputAtOf(manager, session.id, agent.id);
      expect(afterPanel).not.toBeNull();
      // Its delayed Enter is a person's input too.
      await until(() => humanInputAtOf(manager, session.id, agent.id)! > afterPanel!);
    });

    // One case per end, so each starts from a fresh database: a manager restores every session stored in it, and
    // another case's waiting notice would be counted here.
    it.each(['dispose', 'worker', 'session'] as const)(
      'no retry state outlives %s for a held notice',
      async (end) => {
        const { manager, session, agent, pty } = await started({ idleGate: { quietMs: 600_000 } });
        print(pty);
        await manager.deliverWorkerNotification(session.id, agent.id, timerParams('GATED'));
        expect(outboxOf(manager).pendingRetryCount()).toBe(1);

        if (end === 'dispose') manager.dispose();
        else if (end === 'worker') await manager.deleteWorker(session.id, agent.id);
        else await manager.deleteSession(session.id);

        expect({ end, pending: outboxOf(manager).pendingRetryCount() }).toEqual({ end, pending: 0 });
      },
    );
  });

  describe('one notice at a time', () => {
    const NO_TIMED_RETRY = { ptyMs: 600_000, embeddedOffsetsMs: [] };
    const label = (data: string): string => {
      if (data === '\r') return 'ENTER';
      const action = /action=(\w+)/.exec(data);
      if (action) return action[1];
      return data.includes('[internal:message]') ? 'MESSAGE' : data.includes('[Reply Instructions]') ? 'REPLY' : data;
    };
    const labelsFrom = (pty: MockPty, from: number) => pty.writtenData.slice(from).map(label);

    /** `afterText` runs once, right after the text carrying its needle was written to any terminal. */
    /** `submitSettleMs: null` leaves the production value in place. */
    async function started({ submitSettleMs = 20, quietMs }: { submitSettleMs?: number | null; quietMs?: number } = {}) {
      let hook: { needle: string; then: () => void } | null = null;
      const { manager } = await setup({
        retry: NO_TIMED_RETRY,
        submitSettleMs: submitSettleMs ?? undefined,
        idleGate: { quietMs: quietMs ?? 0 },
        wrapPty: (pty) => {
          const write = pty.write.bind(pty);
          pty.write = (data: string) => {
            write(data);
            if (hook && data.includes(hook.needle)) {
              const { then } = hook;
              hook = null;
              then();
            }
          };
        },
      });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const afterText = (needle: string, then: () => void) => { hook = { needle, then }; };
      return { manager, session, agent, control, pty: control.original, afterText };
    }

    it('one row: the caller has its result before the Enter is written', async () => {
      const { manager, session, agent, pty } = await started();
      const from = pty.writtenData.length;

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('ONLY'))).toEqual({ ok: true });

      expect(labelsFrom(pty, from)).toEqual(['ONLY']);
      await until(() => pty.writtenData.length === from + 2);
      expect(labelsFrom(pty, from)).toEqual(['ONLY', 'ENTER']);
    });

    /** `beforeAttach` runs before anything can be typed; `onFirstEnter` runs as the Enter of A is written. */
    async function twoWaitingRows(options: {
      submitSettleMs?: number | null;
      quietMs?: number;
      beforeAttach?: (manager: SessionManager) => void;
      onFirstEnter?: () => void;
    } = {}) {
      const context = await started(options);
      context.control.lose();
      await context.manager.deliverWorkerNotification(context.session.id, context.agent.id, timerParams('A'));
      await context.manager.deliverWorkerNotification(context.session.id, context.agent.id, timerParams('B'));
      options.beforeAttach?.(context.manager);
      const { onFirstEnter } = options;
      if (onFirstEnter) context.afterText('action=A', () => context.afterText('\r', onFirstEnter));
      await context.control.attach();
      const pty = ptyFactory.instances.at(-1)!;
      const fromA = () => {
        const labels = pty.writtenData.map(label);
        return labels.slice(labels.indexOf('A'));
      };
      await until(() => fromA().includes('ENTER'));
      return { ...context, pty, fromA };
    }

    it('the next notice is not typed before the settle time after the Enter has passed', async () => {
      const { fromA } = await twoWaitingRows({ submitSettleMs: null });

      await until(() => fromA().includes('B'), 1_000);

      expect(fromA().slice(0, 3)).toEqual(['A', 'ENTER', 'B']);
      const afterA = writeLog.slice(writeLog.findIndex((w) => w.data.includes('action=A')));
      const enteredAt = afterA.find((w) => w.data === '\r')!.at;
      expect(typedAt('action=B') - enteredAt).toBeGreaterThanOrEqual(SUBMIT_SETTLE_MS - TIMER_ROUNDING_MS);
    });

    it('the gate is asked again after the settle: after output that followed the Enter, the next notice waits for quiet', async () => {
      let printedAt = 0;
      const { manager, session, agent, fromA } = await twoWaitingRows({
        submitSettleMs: 200,
        quietMs: 600,
        onFirstEnter: () => {
          printedAt = Date.now();
          ptyFactory.instances.at(-1)!.simulateData('the answer begins\n');
        },
      });

      await until(() => fromA().includes('B'));
      expect(printedAt).toBeGreaterThan(0);
      expect(typedAt('action=B') - printedAt).toBeGreaterThanOrEqual(600);
      // Below the activity rate: the state is not what held the notice.
      expect(manager.getWorkerActivityState(session.id, agent.id)).toBe('idle');
    });

    it.each(['dispose', 'worker', 'session'] as const)(
      'the settle timer does not survive %s',
      async (end) => {
        const SETTLE = 54_321;
        const setSpy = spyOn(globalThis, 'setTimeout');
        const clearSpy = spyOn(globalThis, 'clearTimeout');
        try {
          const { manager, session, agent, pty } = await started({ submitSettleMs: SETTLE });
          const settleTimer = () => setSpy.mock.calls.findIndex((call) => call[1] === SETTLE);
          await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
          await until(() => settleTimer() >= 0);
          const handle = setSpy.mock.results[settleTimer()].value;
          expect(clearSpy.mock.calls.some((call) => call[0] === handle)).toBe(false);

          if (end === 'dispose') manager.dispose();
          else if (end === 'worker') await manager.deleteWorker(session.id, agent.id);
          else await manager.deleteSession(session.id);

          expect(clearSpy.mock.calls.some((call) => call[0] === handle)).toBe(true);
          expect(pty.writtenData.map(label).filter((l) => l === 'A')).toHaveLength(1);
        } finally {
          setSpy.mockRestore();
          clearSpy.mockRestore();
        }
      },
    );

    it('the Enter of a notice is not a person\'s input: the next notice is not held for the quiet time', async () => {
      const answers: string[] = [];
      let askedBeforeEnter = 0;
      const { manager, session, agent, fromA } = await twoWaitingRows({
        submitSettleMs: 20,
        quietMs: 600,
        beforeAttach: (m) => {
          const deps = outboxOf(m)['deps'];
          const typingGate = deps.typingGate;
          spyOn(deps, 'typingGate').mockImplementation((sessionId, workerId) => {
            const answer = typingGate(sessionId, workerId);
            answers.push(answer);
            return answer;
          });
        },
        onFirstEnter: () => { askedBeforeEnter = answers.length; },
      });

      await until(() => fromA().includes('B'));

      // Asked once for B, after the settle, and not told to wait.
      expect(answers.slice(askedBeforeEnter)).toEqual(['go']);
      const worker = manager.getWorker(session.id, agent.id);
      expect(worker?.type === 'agent' && worker.lastHumanInputAt).toBeNull();
    });

    it('two waiting rows are written text, Enter, text, Enter', async () => {
      const { manager, session, agent, control } = await started();
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'));

      await control.attach();
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(200);

      const pty = ptyFactory.instances.at(-1)!;
      const labels = pty.writtenData.map(label);
      expect(labels.slice(labels.indexOf('A'))).toEqual(['A', 'ENTER', 'B', 'ENTER']);
    });

    it('separate submits of different kinds keep the same order', async () => {
      const { manager, session, agent, pty } = await started();
      const from = pty.writtenData.length;

      await Promise.all([
        manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/a.md'), { replyToSessionId: session.id }),
        manager.deliverWorkerNotification(session.id, agent.id, timerParams('TICK')),
      ]);
      await until(async () => (await rowsOf(session.id)).length === 0);

      expect(labelsFrom(pty, from)).toEqual(['MESSAGE', 'REPLY', 'ENTER', 'TICK', 'ENTER']);
    });

    it('an Enter that throws does not hold the next notice: its own notice is typed again first', async () => {
      const { manager, session, agent, pty } = await started();
      const write = pty.write.bind(pty);
      let failing = true;
      pty.write = (data: string) => {
        if (data === '\r' && failing) {
          failing = false;
          throw new Error('disposed');
        }
        write(data);
      };
      const from = pty.writtenData.length;

      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'))).toEqual({ ok: true, queued: true });
      await until(async () => (await rowsOf(session.id)).length === 0);

      expect(labelsFrom(pty, from)).toEqual(['A', 'A', 'ENTER', 'B', 'ENTER']);
    });

    // Both rows wait, so one drain takes them: the gate stays open after the first Enter failed.
    it('one drain stops at a notice whose Enter was not written: the later one is not typed before it', async () => {
      const { manager, session, agent, control } = await started();
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'));
      let failing = true;
      await control.attach();
      const pty = ptyFactory.instances.at(-1)!;
      const write = pty.write.bind(pty);
      pty.write = (data: string) => {
        if (data === '\r' && failing) {
          failing = false;
          throw new Error('disposed');
        }
        write(data);
      };
      const labels = () => pty.writtenData.map(label).filter((l) => l === 'A' || l === 'B' || l === 'ENTER');

      await until(() => !failing);
      await settle(200);

      expect(labels()).toEqual(['A']);
      expect(await rowsOf(session.id)).toHaveLength(2);
      expect(outboxOf(manager).pendingRetryCount()).toBe(1);

      outboxOf(manager).kick(session.id, agent.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(labels()).toEqual(['A', 'A', 'ENTER', 'B', 'ENTER']);
    });

    // A failed text write has no Enter coming to end a typing window.
    it('a text write that throws does not leave the terminal looking like a human is typing', async () => {
      const { manager, session, agent, pty } = await started();
      const write = pty.write.bind(pty);
      pty.write = (data: string) => {
        if (data.includes('action=BROKEN')) throw new Error('write failed');
        write(data);
      };
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('BROKEN'));

      pty.write = write;
      const internal = manager.getWorker(session.id, agent.id);
      if (internal?.type !== 'agent') throw new Error('not an agent worker');
      expect(internal.activityDetector!.isUserTyping()).toBe(false);
    });

    it('a terminal replaced between text and Enter: no Enter reaches the new one and the next notice is typed there', async () => {
      const { manager, session, agent, control, pty } = await started();

      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('OLD'));
      control.lose();
      await control.attach();
      const replacement = ptyFactory.instances.at(-1)!;
      expect(replacement).not.toBe(pty);

      expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('NEW'))).toEqual({ ok: true, queued: true });
      await until(async () => (await rowsOf(session.id)).length === 0);

      // The notice whose Enter was not written is typed again on the new terminal, then the next one.
      const labels = replacement.writtenData.map(label);
      expect(labels.slice(labels.indexOf('OLD'))).toEqual(['OLD', 'ENTER', 'NEW', 'ENTER']);
      expect(pty.writtenData.map(label).at(-1)).toBe('OLD');
    });

    it('a row removed while waiting for the Enter is not typed', async () => {
      const { manager, session, agent, control, afterText } = await started();
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'), { sourceId: 'timer:b' });
      let discarded: Promise<void> | undefined;
      afterText('action=A', () => { discarded = manager.discardDeferredNotifications(session.id, 'timer:b'); });
      await control.attach();

      await until(() => discarded !== undefined);
      await discarded;
      await settle(300);

      expect(allWrites()).not.toContain('action=B');
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('a worker deleted while waiting for the Enter gets nothing further', async () => {
      const { manager, session, agent, control, afterText } = await started();
      const deletion = holdWorkerKill(manager);
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'));
      const outbox = outboxOf(manager);
      let deleted: Promise<boolean> | undefined;
      afterText('action=A', () => { deleted = Promise.resolve().then(() => manager.deleteWorker(session.id, agent.id)); });
      await control.attach();

      await until(() => deleted !== undefined);
      // The Enter of the notice already typed is written as usual, which removes its row.
      await until(async () => (await rowsOf(session.id)).length === 1);
      // The deletion is still held with the terminal attached, past the wait after that Enter (20 ms here).
      await settle(100);
      expect(allWrites()).not.toContain('action=B');
      deletion.release();
      expect(await deleted).toBe(true);

      expect(allWrites()).not.toContain('action=B');
      expect(outbox.pendingRetryCount()).toBe(0);
      expect(outbox['typingHolds'].size).toBe(0);
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('a session pausing while waiting for the Enter keeps both rows and types nothing further', async () => {
      const { manager, session, agent, control, afterText } = await started();
      control.lose();
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'));
      let paused: Promise<unknown> | undefined;
      afterText('action=A', () => { paused = Promise.resolve().then(() => manager.pauseSession(session.id, 'user')); });
      await control.attach();

      await until(() => paused !== undefined);
      await paused;
      await settle(300);

      expect(allWrites()).not.toContain('action=B');
      const rows = await rowsOf(session.id);
      // A too: its Enter was not written.
      expect(rows.map((r) => /"action":"(\w+)"/.exec(r.paramsJson)![1]).sort()).toEqual(['A', 'B']);
    });
  });

  describe('Enter after the text has settled', () => {
    /** Far beyond the test: only a kick can deliver again. */
    const NO_TIMED_RETRY = { ptyMs: 600_000, embeddedOffsetsMs: [] };
    const QUIET_MS = 100;
    /** Values no other timer has, to find these timers by their delay. */
    const NO_ECHO_MS = 34_321;
    const ECHO_CAP_MS = 43_210;
    const TIMING = { minMs: 20, quietMs: QUIET_MS, noEchoMs: NO_ECHO_MS, echoCapMs: ECHO_CAP_MS };

    async function started(enter: Partial<NotificationEnterTiming> = TIMING) {
      const { manager } = await setup({ retry: NO_TIMED_RETRY, enter, submitSettleMs: 20 });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const pty = control.original;
      const worker = manager.getWorker(session.id, agent.id);
      if (worker?.type !== 'agent') throw new Error('not an agent worker');
      const from = pty.writtenData.length;
      const textsOf = (action: string) => pty.writtenData.slice(from).filter((d) => d.includes(`action=${action}`)).length;
      const enters = () => pty.writtenData.slice(from).filter((d) => d === '\r').length;
      const rows = async () => (await rowsOf(session.id)).length;
      return { manager, session, agent, control, pty, worker, textsOf, enters, rows };
    }

    it('writes no Enter until visible output after the text has gone quiet, then removes the row', async () => {
      const t = await started();
      const onSubmitted = mock(() => {});

      expect(await t.manager.deliverWorkerNotification(t.session.id, t.agent.id, timerParams('WAIT'), { onSubmitted })).toEqual({ ok: true });
      // Longer than the old fixed delay, with nothing but escape sequences printed.
      await settle(200);
      t.pty.simulateData('\x0f\x1b(B\x1b[0m');
      await settle(2 * QUIET_MS);
      expect(t.enters()).toBe(0);
      expect(await t.rows()).toBe(1);
      expect(onSubmitted).not.toHaveBeenCalled();

      const shownAt = Date.now();
      t.pty.simulateData('the text');
      await until(() => t.enters() === 1);

      expect(Date.now() - shownAt).toBeGreaterThanOrEqual(QUIET_MS - TIMER_ROUNDING_MS);
      await until(async () => (await t.rows()) === 0);
      expect(onSubmitted).toHaveBeenCalledTimes(1);
      expect([t.textsOf('WAIT'), t.enters()]).toEqual([1, 1]);
    });

    it('writes no Enter into a question, keeps the row, and delivers it again after the answer', async () => {
      // Quiet for longer than the detector takes to read the question, so that `asking` is in first.
      const t = await started({ ...TIMING, quietMs: 1_000 });
      const onSubmitted = mock(() => {});

      await t.manager.deliverWorkerNotification(t.session.id, t.agent.id, timerParams('ASKED'), { onSubmitted });
      t.pty.simulateData('\n❯ 1. Yes\n');
      await until(() => t.manager.getWorkerActivityState(t.session.id, t.agent.id) === 'asking');
      await until(() => t.worker.postInjectionOutputWaiters.size === 0);

      expect([t.textsOf('ASKED'), t.enters()]).toEqual([1, 0]);
      expect(await t.rows()).toBe(1);
      expect(onSubmitted).not.toHaveBeenCalled();
      expect(t.worker.postInjectionOutputWaiters.size).toBe(0);

      // A person dismisses it: the worker leaves `asking`, which kicks the outbox.
      // The question leaves the screen, by control sequences only.
      t.pty.simulateData('\x1b[2J\x1b[H');
      t.manager.writeWorkerInput(t.session.id, t.agent.id, '\x1b');
      await until(() => t.textsOf('ASKED') === 2);
      t.pty.simulateData('the text');
      await until(async () => (await t.rows()) === 0);

      expect(onSubmitted).toHaveBeenCalledTimes(1);
      expect(t.enters()).toBe(1);
    });

    it('a single attempt waits the same way and records nothing', async () => {
      const t = await started();

      await t.manager.deliverWorkerNotification(t.session.id, t.agent.id, timerParams('ONCE'), { immediateOnly: true });
      await settle(200);
      expect(t.enters()).toBe(0);
      t.pty.simulateData('the text');
      await until(() => t.enters() === 1);

      expect(await t.rows()).toBe(0);
    });

    it('a refused text write starts no wait', async () => {
      const t = await started();
      t.pty.write = () => { throw new Error('write failed'); };

      await t.manager.deliverWorkerNotification(t.session.id, t.agent.id, timerParams('REFUSED'));

      expect(t.worker.postInjectionOutputWaiters.size).toBe(0);
      expect(await t.rows()).toBe(1);
    });

    it.each(['dispose', 'worker', 'session', 'pause', 'process exit'] as const)(
      'no timer and no waiter is left after %s during the wait',
      async (end) => {
        const setSpy = spyOn(globalThis, 'setTimeout');
        const clearSpy = spyOn(globalThis, 'clearTimeout');
        try {
          const t = await started();
          await t.manager.deliverWorkerNotification(t.session.id, t.agent.id, timerParams('ENDED'));
          const timerOf = (ms: number) => setSpy.mock.results[setSpy.mock.calls.findIndex((call) => call[1] === ms)].value;
          const noEcho = timerOf(NO_ECHO_MS);
          expect(t.worker.postInjectionOutputWaiters.size).toBe(1);

          if (end === 'dispose') t.manager.dispose();
          else if (end === 'worker') await t.manager.deleteWorker(t.session.id, t.agent.id);
          else if (end === 'session') await t.manager.deleteSession(t.session.id);
          else if (end === 'pause') await t.manager.pauseSession(t.session.id, 'user');
          else t.pty.simulateExit(1);
          await until(() => t.worker.postInjectionOutputWaiters.size === 0);

          expect(clearSpy.mock.calls.some((call) => call[0] === noEcho)).toBe(true);
          expect(t.enters()).toBe(0);
        } finally {
          setSpy.mockRestore();
          clearSpy.mockRestore();
        }
      },
    );

    it('a row whose Enter a pause cancelled is delivered once, in the resume digest', async () => {
      const { manager } = await setup({
        retry: NO_TIMED_RETRY,
        enter: { ...TIMING, noEchoMs: 300 },
        wrapPty: (pty) => { setTimeout(() => pty.simulateData('x'.repeat(200)), 30); },
      });
      const { session, agent } = await sessionWithPtyAgent(manager);
      await manager.deliverWorkerNotification(session.id, agent.id, messageParams('/messages/paused.md'));

      await manager.pauseSession(session.id, 'user');
      expect(await rowsOf(session.id)).toHaveLength(1);
      const writesBeforeResume = writeLog.length;
      await manager.resumeSession(session.id);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle(600);

      const after = writeLog.slice(writesBeforeResume).map((w) => w.data);
      expect(after.filter((d) => d.includes('/messages/paused.md') || d.includes('[internal:paused-digest]'))).toHaveLength(1);
      expect(after.filter((d) => d === '\r' )).toHaveLength(1);
    });
  });

  describe('a sender never waits for the Enter of an earlier notice', () => {
    it('three notices to a terminal that prints nothing: the callers return at once, and each gets its own Enter in turn', async () => {
      // The production times. The terminal prints nothing, so each Enter comes at the no-echo limit.
      const { manager } = await setup({ retry: { ptyMs: 600_000, embeddedOffsetsMs: [] }, enter: NOTIFICATION_ENTER_DEFAULTS, submitSettleMs: 500 });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      const pty = control.original;
      const from = pty.writtenData.length;
      const written = () =>
        pty.writtenData.slice(from).map((d) => (d === '\r' ? 'ENTER' : /action=(\w+)/.exec(d)?.[1] ?? d));
      // Fake timers also stop Bun.sleep; microtasks are enough for the in-memory database.
      const flush = async () => { for (let i = 0; i < 300; i++) await Promise.resolve(); };
      jest.useFakeTimers();
      try {
        const startedAt = Date.now();
        const results: unknown[] = [];
        for (const action of ['A', 'B', 'C']) {
          void manager.deliverWorkerNotification(session.id, agent.id, timerParams(action)).then((r) => results.push(r));
        }
        await flush();

        expect(results).toEqual([{ ok: true }, { ok: true, queued: true }, { ok: true, queued: true }]);
        expect(Date.now() - startedAt).toBeLessThan(NOTIFICATION_ENTER_DEFAULTS.noEchoMs);
        expect(written()).toEqual(['A']);

        for (let elapsed = 0; elapsed < 60_000; elapsed += 500) {
          jest.advanceTimersByTime(500);
          await flush();
        }

        expect(written()).toEqual(['A', 'ENTER', 'B', 'ENTER', 'C', 'ENTER']);
        expect(await rowsOf(session.id)).toHaveLength(0);
        expect(outboxOf(manager).pendingRetryCount()).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(['worker deletion', 'dispose'] as const)('an Enter result that arrives after %s starts no retry and no drain', async (end) => {
      const { manager } = await setup({ retry: { ptyMs: 600_000, embeddedOffsetsMs: [] } });
      const { session, agent, terminalControl: control } = await sessionWithPtyAgent(manager);
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('A'));
      await manager.deliverWorkerNotification(session.id, agent.id, timerParams('B'));
      const from = control.original.writtenData.length;

      // Both end the pending Enter as "not written" after the outbox has let go of the worker.
      if (end === 'dispose') manager.dispose();
      else await manager.deleteWorker(session.id, agent.id);
      await settle(100);

      expect(outboxOf(manager).pendingRetryCount()).toBe(0);
      expect(control.original.writtenData.slice(from)).toEqual([]);
    });
  });
});
