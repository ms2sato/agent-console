/**
 * Holding the completion message of a converted session, over the real
 * SessionManager, SQLite repositories and a mock PTY. Only the look at the
 * CLI's record (`canLook`, the config directory, the record) is injected.
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import type { Worker } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import { SqliteTodoRepository } from '../../repositories/sqlite-todo-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SingleUserMode } from '../user-mode.js';
import type { JobQueue } from '../../jobs/index.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { SessionManager } from '../session-manager.js';
import { CONVERSION_HOLD_REFUSAL, type ConversionTrustHoldSeams } from '../conversion-trust-hold.js';
import type { LiveConversation } from '../claude-live-session.js';

const TEST_CONFIG_DIR = '/test/config';
const QUIET_MS = 40;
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

const LIVE: LiveConversation = { kind: 'live', sessionId: 'conversation-1', process: '1:2' };
const NONE: LiveConversation = { kind: 'none' };

const conversionParams = (path = '/messages/conversion.md'): PtyNotificationParams => ({
  kind: 'internal-message',
  tag: 'internal:message',
  fields: { source: 'system', from: 'session-conversion', summary: 'CONVERSION-NOTICE', path },
  intent: 'triage',
});

const timerParams = (action: string): PtyNotificationParams => ({
  kind: 'internal-timer',
  tag: 'internal:timer',
  fields: { timerId: action, action, fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
  intent: 'inform',
});

const ptyFactory = createMockPtyFactory(20000);
let importCounter = 0;
let agentManager: AgentManager;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Long enough for a quiet window, a look and a release. */
const settle = () => sleep(QUIET_MS * 4);

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600 && !(await condition()); i++) await sleep(5);
  expect(await condition()).toBe(true);
}

describe('holding the completion message of a converted session', () => {
  let manager: SessionManager;
  let sharedId: string;
  let ownerId: string;
  let record: LiveConversation;
  const readLive = mock<NonNullable<ConversionTrustHoldSeams['readLive']>>(async () => record);
  const readConfigDir = mock<NonNullable<ConversionTrustHoldSeams['readConfigDir']>>(async () => ({ ok: true, dir: '/cfg' }));
  const canLook = mock(async () => true);
  /** What happened to the PTY and the stored rows, in order. */
  let events: string[];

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
    record = NONE;
    events = [];
    readLive.mockReset();
    readLive.mockImplementation(async () => record);
    readConfigDir.mockReset();
    readConfigDir.mockImplementation(async () => ({ ok: true, dir: '/cfg' }));
    canLook.mockReset();
    canLook.mockImplementation(async () => true);

    const users = new SqliteUserRepository(getDatabase());
    sharedId = (await users.upsertByOsUid(7001, 'shared1', '/home/shared1')).id;
    ownerId = (await users.upsertByOsUid(7002, 'alice', '/home/alice')).id;

    const repository = new SqliteDeferredWorkerNotificationRepository(getDatabase());
    const deleteByIds = repository.deleteByIds.bind(repository);
    repository.deleteByIds = async (ids) => {
      if (ids.length > 0) events.push('delete');
      return deleteByIds(ids);
    };

    const module = await import(`../session-manager.js?v=trust-${++importCounter}`) as typeof import('../session-manager.js');
    manager = await module.SessionManager.create({
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      db: getDatabase(),
      deferredNotificationRepository: repository,
      todoRepository: new SqliteTodoRepository(getDatabase()),
      userRepository: users,
      sharedAccountLookup: { isSharedUserId: (id) => id === sharedId },
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      jobQueue: { enqueue: async () => 'job-id', wake: () => {} } as unknown as JobQueue,
      embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === EMBEDDED_DEF.id ? EMBEDDED_DEF : undefined) },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({ mapping: () => ({ name: 'test-repo', path: '/test/repo' }) }),
      readiness: { minOutputBytes: 100, settleMs: 30, capMs: 10_000 },
      conversionTrustHold: { canLook, readConfigDir, readLive, quietMs: QUIET_MS, submitSettleMs: 200 },
    });
  });

  afterEach(async () => {
    manager.disposeConversionHolds();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  const rowsOf = (sessionId: string) => new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);
  const openTodos = (sessionId: string) => new SqliteTodoRepository(getDatabase()).list({ status: 'open', sessionId });
  const allTodos = (sessionId: string) => new SqliteTodoRepository(getDatabase()).list({ sessionId });

  function internalAgent(sessionId: string, workerId: string) {
    const worker = manager.getWorker(sessionId, workerId);
    if (!worker || worker.type !== 'agent') throw new Error('no agent worker');
    return worker;
  }

  const ptyOf = (sessionId: string, workerId: string) => internalAgent(sessionId, workerId).pty as MockPty;
  const listeners = (sessionId: string, workerId: string) => internalAgent(sessionId, workerId).postInjectionOutputWaiters.size;
  const ready = (pty: MockPty) => pty.simulateData('x'.repeat(200));

  /** Every write of the PTY from `from`, without the delayed Enter. */
  const typed = (pty: MockPty, from: number) => pty.writtenData.slice(from).filter((data) => data !== '\r');

  function watch(pty: MockPty) {
    const write = pty.write.bind(pty);
    pty.write = (data: string) => {
      if (data.includes('[internal:paused-digest]')) events.push('write');
      write(data);
    };
  }

  async function createSession(options: { createdBy?: string; agentId?: string; embedded?: boolean } = {}) {
    const session = await manager.createSession(
      {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
        ...(options.embedded ? { embeddedAgentId: EMBEDDED_DEF.id } : { agentId: options.agentId ?? CLAUDE_CODE_AGENT_ID }),
      },
      { createdBy: options.createdBy ?? sharedId, initiatedBy: ownerId },
    );
    return session;
  }

  const workerOfType = (session: { workers: Worker[] }, type: Worker['type']) => session.workers.find((w) => w.type === type)!;

  /**
   * A converted session as the resume finds it: paused, with the completion
   * message stored, then resumed. The new CLI has printed enough to be flushed.
   */
  async function resumed(options: { createdBy?: string; emit?: boolean; before?: (pty: MockPty) => void } = {}) {
    const session = await createSession({ createdBy: options.createdBy });
    const workerId = workerOfType(session, 'agent').id;
    await manager.pauseSession(session.id);
    await manager.deliverWorkerNotification(session.id, workerId, conversionParams(), { sourceId: '/messages/conversion.md' });
    await manager.resumeSession(session.id);
    const pty = ptyOf(session.id, workerId);
    watch(pty);
    const from = pty.writtenData.length;
    options.before?.(pty);
    if (options.emit !== false) ready(pty);
    return { session, workerId, pty, from };
  }

  /** {@link resumed}, waited until the worker is held and the user was told. */
  async function held(options: { createdBy?: string } = {}) {
    const setup = await resumed(options);
    await until(async () => (await openTodos(setup.session.id)).length === 1);
    return setup;
  }

  /** Answer the prompt: the CLI records its conversation and prints. */
  function answer(pty: MockPty) {
    record = LIVE;
    pty.simulateData('the conversation');
  }

  describe('the first look at the record', () => {
    it('delivers when the record is live, and tells the user nothing', async () => {
      record = LIVE;
      const { session, workerId, pty, from } = await resumed();

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from)).toHaveLength(1);
      expect(typed(pty, from)[0]).toContain('CONVERSION-NOTICE');
      expect(await allTodos(session.id)).toHaveLength(0);
      await until(() => listeners(session.id, workerId) === 0);
    });

    const waiting: Array<[string, LiveConversation]> = [
      ['there is no record', NONE],
      ['a dialog is open', { kind: 'refused', reason: 'a dialog is open in its terminal' }],
      ['the record is in another directory', { kind: 'elsewhere', found: '/a', expected: '/b' }],
    ];
    for (const [what, result] of waiting) {
      it(`holds when ${what}: nothing is typed and the row is kept`, async () => {
        record = result;
        const { session, pty, from } = await held();

        expect(typed(pty, from)).toEqual([]);
        expect(await rowsOf(session.id)).toHaveLength(1);
      });
    }

    const cannotLook: Array<[string, () => void]> = [
      ['the host has no /proc', () => canLook.mockImplementation(async () => false)],
      ['the read is unreadable', () => (record = { kind: 'none', unreadable: 'timed out' })],
      ['the config directory cannot be told', () => readConfigDir.mockImplementation(async () => ({ ok: false, reason: 'timed out' }))],
      ['the read throws', () => readLive.mockImplementation(async () => { throw new Error('boom'); })],
    ];
    for (const [what, arrange] of cannotLook) {
      it(`delivers and warns when ${what}`, async () => {
        arrange();
        const warn = spyOn(rootLogger, 'warn');
        warn.mockClear();
        try {
          const { session, pty, from } = await resumed();

          await until(async () => (await rowsOf(session.id)).length === 0);
          expect(typed(pty, from)).toHaveLength(1);
          expect(await allTodos(session.id)).toHaveLength(0);
          expect(warn.mock.calls.some((call) => String(call[1]).startsWith('Cannot read'))).toBe(true);
        } finally {
          warn.mockRestore();
        }
      });
    }

    it('reads as the session account, in its worktree, with the config directory resolved once per hold', async () => {
      const { pty } = await held();
      pty.simulateData('more');
      await settle();

      expect(readLive.mock.calls.length).toBeGreaterThan(1);
      expect(readLive.mock.calls[0][0]).toMatchObject({ username: 'shared1', ptyPid: pty.pid, cwd: '/test/path', configDir: '/cfg' });
      expect(readConfigDir).toHaveBeenCalledTimes(1);
      expect(readConfigDir.mock.calls[0][0]).toMatchObject({ username: 'shared1', cwd: '/test/path' });
    });
  });

  describe('where the gate does not apply', () => {
    async function expectUngated(options: { createdBy?: string }) {
      const { session, pty, from } = await resumed(options);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => typed(pty, from).length === 1);
      expect(readLive).not.toHaveBeenCalled();
      expect(await allTodos(session.id)).toHaveLength(0);
      // The ordinary flush deletes before it delivers.
      expect(events).toEqual(['delete', 'write']);
    }

    it('a session owned by a person is flushed as before, even with a conversion message', async () => {
      await expectUngated({ createdBy: ownerId });
    });

    it('a shared session without a conversion message is flushed as before', async () => {
      const session = await createSession();
      const workerId = workerOfType(session, 'agent').id;
      await manager.pauseSession(session.id);
      await manager.deliverWorkerNotification(session.id, workerId, {
        kind: 'internal-message',
        tag: 'internal:message',
        fields: { source: 'session', from: 'another', summary: 's', path: '/m.md' },
        intent: 'triage',
      });
      await manager.resumeSession(session.id);
      ready(ptyOf(session.id, workerId));

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(readLive).not.toHaveBeenCalled();
    });

    it('a conversion message for an embedded agent gates the Claude Code terminal of the session', async () => {
      const session = await createSession({ embedded: true });
      const embedded = workerOfType(session, 'embedded-agent');
      const terminalAgent = (await manager.createWorker(session.id, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Claude' }))!;
      spyOn(manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);
      await manager.pauseSession(session.id);
      await manager.deliverWorkerNotification(session.id, embedded.id, conversionParams());
      await manager.resumeSession(session.id);
      ready(ptyOf(session.id, terminalAgent.id));

      await until(async () => (await openTodos(session.id)).length === 1);
      expect(manager.writePtyData(session.id, terminalAgent.id, 'echo')).toBe(false);
    });
  });

  describe('delivery', () => {
    it('deletes a held row only after its text was written to the PTY', async () => {
      const { session, pty } = await held();
      expect(events).toEqual([]);

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(events).toEqual(['write', 'delete']);
    });

    it('keeps the rows and the hold when the write is refused, and the next output tries again', async () => {
      const { session, workerId, pty, from } = await held();
      const write = spyOn(manager, 'writeWorkerInput').mockReturnValue(false);
      answer(pty);
      await settle();
      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(listeners(session.id, workerId)).toBe(1);

      write.mockRestore();
      pty.simulateData('still here');

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from)).toHaveLength(1);
    });

    it('types one digest with the conversion message first, then the rest as they arrived', async () => {
      const { session, workerId, pty, from } = await held();
      await manager.deliverWorkerNotification(session.id, workerId, timerParams('FIRST-TIMER'));
      await manager.deliverWorkerNotification(session.id, workerId, timerParams('SECOND-TIMER'));

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      const texts = typed(pty, from);
      expect(texts).toHaveLength(1);
      const at = ['CONVERSION-NOTICE', 'FIRST-TIMER', 'SECOND-TIMER'].map((needle) => texts[0].indexOf(needle));
      expect(at.every((position) => position > 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    });

    it('delivers a notification that arrived during the wait exactly once, after the live judgement', async () => {
      record = LIVE;
      const { session, workerId, pty, from } = await resumed({ emit: false });
      await until(() => listeners(session.id, workerId) === 2);

      expect(await manager.deliverWorkerNotification(session.id, workerId, timerParams('EARLY-TIMER'))).toEqual({
        ok: true,
        deferred: true,
      });
      expect(typed(pty, from)).toEqual([]);
      expect(readLive).not.toHaveBeenCalled();
      ready(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();
      expect(typed(pty, from).join('').split('action=EARLY-TIMER')).toHaveLength(2);
    });

    it('types what arrives during a release after it, in a second digest', async () => {
      const { session, workerId, pty, from } = await held();
      const write = pty.write.bind(pty);
      let arrived: Promise<unknown> | undefined;
      pty.write = (data: string) => {
        write(data);
        if (data.includes('CONVERSION-NOTICE')) {
          arrived = manager.deliverWorkerNotification(session.id, workerId, timerParams('LATE-TIMER'));
        }
      };

      answer(pty);

      await until(() => typed(pty, from).length === 2);
      expect(await arrived).toEqual({ ok: true, deferred: true });
      expect(typed(pty, from)[1]).toContain('LATE-TIMER');
      // The first digest's Enter went out before the second was typed.
      const written = pty.writtenData.slice(from);
      const second = written.findIndex((data) => data.includes('LATE-TIMER'));
      expect(written.slice(0, second)).toContain('\r');
      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => listeners(session.id, workerId) === 0);
    });

    it('keeps the conversion message when the row cap evicts, and the digest starts with it', async () => {
      const { session, workerId, pty, from } = await held();
      for (let i = 0; i < 100; i++) {
        await manager.deliverWorkerNotification(session.id, workerId, timerParams(`T${i}`));
      }
      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(100);
      expect(rows[0].paramsJson).toContain('CONVERSION-NOTICE');

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      const [digest] = typed(pty, from);
      expect(digest.indexOf('CONVERSION-NOTICE')).toBeGreaterThan(0);
      expect(digest.indexOf('CONVERSION-NOTICE')).toBeLessThan(digest.indexOf('action=T99'));
    });
  });

  describe('while a worker is held', () => {
    it('leaves other workers, user keystrokes, and the same worker after release as before', async () => {
      const { session, workerId, pty, from } = await held();
      const other = (await manager.createWorker(session.id, { type: 'terminal', name: 'Terminal' }))!;
      const otherWorker = manager.getWorker(session.id, other.id)!;
      const otherPty = (otherWorker as unknown as { pty: MockPty }).pty;

      expect(await manager.deliverWorkerNotification(session.id, other.id, timerParams('OTHER'))).toEqual({ ok: true });
      expect(otherPty.writtenData.join('')).toContain('OTHER');
      expect(manager.writeWorkerInput(session.id, workerId, 'y')).toBe(true);
      expect(typed(pty, from)).toEqual(['y']);

      answer(pty);
      await until(() => listeners(session.id, workerId) === 0);
      expect(await manager.deliverWorkerNotification(session.id, workerId, timerParams('AFTER'))).toEqual({ ok: true });
      expect(typed(pty, from).at(-1)).toContain('AFTER');
    });

    it('refuses a composer message, typing and storing nothing; the same send after release is typed', async () => {
      const { session, workerId, pty, from } = await held();

      await expect(manager.sendMessage(session.id, null, workerId, 'hello there')).rejects.toThrow(CONVERSION_HOLD_REFUSAL);
      expect(typed(pty, from)).toEqual([]);
      expect(await rowsOf(session.id)).toHaveLength(1);

      answer(pty);
      await until(() => listeners(session.id, workerId) === 0);
      expect(await manager.sendMessage(session.id, null, workerId, 'hello there')).not.toBeNull();
      await until(() => pty.writtenData.join('').includes('hello there'));
    });

    it('drops a process response echo and warns with its size, not its content', async () => {
      const { session, workerId, pty, from } = await held();
      const warn = spyOn(rootLogger, 'warn');
      warn.mockClear();
      try {
        expect(manager.writePtyData(session.id, workerId, 'secret')).toBe(false);
        expect(manager.injectPtyMessage(session.id, workerId, 'secret')).toBe(false);

        expect(typed(pty, from)).toEqual([]);
        expect(await rowsOf(session.id)).toHaveLength(1);
        expect(warn.mock.calls).toHaveLength(2);
        expect(warn.mock.calls[0][0]).toMatchObject({ sessionId: session.id, workerId, bytes: 6 });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('looking again', () => {
    it('reads once after output followed by silence, and keeps holding on none', async () => {
      const { session, pty, from } = await held();
      const before = readLive.mock.calls.length;

      for (let i = 0; i < 4; i++) {
        pty.simulateData('chunk');
        await sleep(QUIET_MS / 4);
      }
      await settle();

      expect(readLive.mock.calls.length).toBe(before + 1);
      expect(typed(pty, from)).toEqual([]);
      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(await openTodos(session.id)).toHaveLength(1);
    });

    it('never overlaps reads, and runs one more after a read that output arrived during', async () => {
      const { pty } = await held();
      let running = 0;
      let most = 0;
      let started = 0;
      let finish: () => void = () => {};
      readLive.mockImplementation(async () => {
        started += 1;
        most = Math.max(most, ++running);
        if (started === 1) await new Promise<void>((resolve) => (finish = resolve));
        running -= 1;
        return NONE;
      });
      pty.simulateData('a');
      await until(() => started === 1);

      for (const chunk of ['b', 'c']) {
        pty.simulateData(chunk);
        await settle();
      }
      expect(started).toBe(1);
      finish();
      await settle();

      expect(started).toBe(2);
      expect(most).toBe(1);
    });

    it('a pause ends the hold: rows kept, no listener, no further read', async () => {
      const { session, workerId } = await held();
      const worker = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await manager.pauseSession(session.id);
      await settle();

      expect(worker.postInjectionOutputWaiters.size).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('an exited PTY ends the hold', async () => {
      const { session, workerId, pty } = await held();
      const worker = internalAgent(session.id, workerId);

      await pty.simulateExit(0);
      // At once, not after a quiet window.
      expect(worker.postInjectionOutputWaiters.size).toBe(0);

      expect(manager.writePtyData(session.id, workerId, 'x')).toBe(false);
      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(await openTodos(session.id)).toHaveLength(1);
    });

    it('a restart ends the hold and gates the new CLI, keeping one todo', async () => {
      const { session, workerId } = await held();
      const old = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await manager.restartAgentWorker(session.id, workerId, 'fresh');
      const pty = ptyOf(session.id, workerId);
      const from = pty.writtenData.length;
      expect(old.postInjectionOutputWaiters.size).toBe(0);
      ready(pty);
      await until(() => readLive.mock.calls.length > before);
      await settle();
      expect(await openTodos(session.id)).toHaveLength(1);
      expect(typed(pty, from)).toEqual([]);

      answer(pty);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from).join('')).toContain('CONVERSION-NOTICE');
      await until(async () => (await openTodos(session.id)).length === 0);
    });

    it('a restart after the PTY exited still flushes the stored conversion message, gated', async () => {
      const { session, workerId, pty: exited } = await held();
      await exited.simulateExit(0);
      await until(() => internalAgent(session.id, workerId).pty === null);
      record = LIVE;

      await manager.restartAgentWorker(session.id, workerId, 'fresh');
      const pty = ptyOf(session.id, workerId);
      const from = pty.writtenData.length;
      ready(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from).join('')).toContain('CONVERSION-NOTICE');
      await until(async () => (await openTodos(session.id)).length === 0);
    });

    it('deleting the session ends the hold and withdraws the rows and the todo', async () => {
      const { session, workerId } = await held();
      const worker = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await manager.deleteSession(session.id);
      await settle();

      expect(worker.postInjectionOutputWaiters.size).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(await openTodos(session.id)).toHaveLength(0);
    });

    it('server shutdown ends the hold: rows kept, no listener, no timer, no further read', async () => {
      const { session, workerId, pty } = await held();
      const setSpy = spyOn(globalThis, 'setTimeout');
      const clearSpy = spyOn(globalThis, 'clearTimeout');
      const before = readLive.mock.calls.length;
      try {
        pty.simulateData('a');
        const quiet = setSpy.mock.calls.findIndex((call) => call[1] === QUIET_MS);
        expect(quiet).toBeGreaterThanOrEqual(0);

        manager.disposeConversionHolds();

        expect(clearSpy.mock.calls.map((call) => call[0])).toContain(setSpy.mock.results[quiet].value as NodeJS.Timeout);
      } finally {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      }
      await settle();

      expect(listeners(session.id, workerId)).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });
  });

  describe('telling the user', () => {
    it('writes one todo for the person who converted, and does not write a second', async () => {
      const { session, workerId, pty } = await held();
      pty.simulateData('a');
      await settle();

      const todos = await allTodos(session.id);
      expect(todos).toHaveLength(1);
      expect(todos[0]).toMatchObject({
        kind: 'action',
        scope: 'session',
        status: 'open',
        title: 'Answer the prompt in the terminal',
        body: 'This session now runs as shared1. Its agent has not received the completion message yet, because the CLI in the terminal is waiting for an answer (for example, whether to trust this folder) or has exited. Open the terminal and answer it. Pressing Enter alone selects "No, exit". If you see a shell prompt instead of the agent, restart the worker. The message is delivered once the agent is running.',
        sessionId: session.id,
        createdBy: { userId: ownerId },
        assigneeUserId: null,
      });
      expect(todos[0].id.startsWith(`conversion-hold:${session.id}:${workerId}:`)).toBe(true);
    });

    it('resolves the todo on delivery, announcing both changes', async () => {
      const broadcast = mock(() => {});
      manager.setWebSocketCallbacks({
        broadcastToApp: broadcast,
        notifySessionDeleted: () => {},
        notifyWorkerActivated: () => {},
        notifySessionPaused: () => {},
        stopWorkerWatching: () => {},
      } as never);
      const { session, pty } = await held();

      answer(pty);
      await until(async () => (await openTodos(session.id)).length === 0);

      const [todo] = await allTodos(session.id);
      expect(todo).toMatchObject({ status: 'done', resolutionText: 'the message was delivered' });
      expect(broadcast.mock.calls.filter((call) => JSON.stringify(call).includes('todos-updated'))).toHaveLength(2);
    });
  });
});
