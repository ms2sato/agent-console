/**
 * Holding the completion message of a converted session: the look at the CLI's
 * record, the release, and the todo. The gate's wiring into SessionManager is in
 * `session-manager-conversion-hold.test.ts`.
 */
import { describe, it, expect, mock, spyOn } from 'bun:test';
import { NOTIFICATION_ENTER_DELAY_MS } from '../../lib/pty-notification.js';
import { SUBMIT_SETTLE_MS } from '../conversion-trust-hold.js';
import {
  h,
  installConversionHoldHarness,
  readLive,
  readConfigDir,
  canLook,
  LIVE,
  NONE,
  QUIET_MS,
  timerParams,
  sleep,
  settle,
  until,
  rowsOf,
  openTodos,
  allTodos,
  internalAgent,
  listeners,
  typed,
  resumed,
  held,
  answer,
  createSession,
  workerOfType,
  conversionParams,
  ptyOf,
  ready,
} from './conversion-hold-harness.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { readLiveConversation, type LiveConversation } from '../claude-live-session.js';
import { rootLogger } from '../../lib/logger.js';

describe('holding the completion message of a converted session', () => {
  installConversionHoldHarness();

  describe('the first look at the record', () => {
    it('delivers when the record is live, and tells the user nothing', async () => {
      h.record = LIVE;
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
        h.record = result;
        const { session, pty, from } = await held();

        expect(typed(pty, from)).toEqual([]);
        expect(await rowsOf(session.id)).toHaveLength(1);
      });
    }

    const UNREAD = 'The server could not check the terminal';
    const bodyOf = async (sessionId: string) => (await openTodos(sessionId))[0].body;
    const lastLine = (kind: string) => `\n${UNREAD} (${kind}). It checks again when the terminal shows new output.`;

    const failures: Array<[string, string, () => void]> = [
      ['the config directory read times out', 'timeout', () => readConfigDir.mockImplementation(async () => ({ ok: false, reason: 'timed out' }))],
      ['the config directory read errors', 'error', () => readConfigDir.mockImplementation(async () => ({ ok: false, reason: 'no such /secret/dir' }))],
      ['the record read times out', 'timeout', () => (h.record = { kind: 'none', unreadable: 'timed out' })],
      ['the record is unreadable', 'unreadable', () => (h.record = { kind: 'none', unreadable: 'exit code 3: cannot read /secret/dir' })],
      ['the record read throws', 'error', () => readLive.mockImplementation(async () => { throw new Error('/secret/dir'); })],
    ];
    for (const [what, kind, arrange] of failures) {
      it(`holds and says so when ${what}`, async () => {
        arrange();
        const warn = spyOn(rootLogger, 'warn');
        warn.mockClear();
        try {
          const { session, workerId, pty, from } = await held();

          expect(await bodyOf(session.id)).toEndWith(lastLine(kind));
          expect(typed(pty, from)).toEqual([]);
          expect(await rowsOf(session.id)).toHaveLength(1);
          expect(listeners(session.id, workerId)).toBe(1);
          const logged = warn.mock.calls.filter((call) => String(call[1]).startsWith('Could not read'));
          expect(logged[0][0]).toMatchObject({ sessionId: session.id, workerId, kind });
          expect(JSON.stringify(logged)).not.toContain('secret');
        } finally {
          warn.mockRestore();
        }
      });
    }

    it('delivers once, and resolves the todo, when a read after a failed one finds the record live', async () => {
      h.record = { kind: 'none', unreadable: 'timed out' };
      const { session, pty, from } = await held();

      answer(pty);

      await until(async () => (await openTodos(session.id)).length === 0);
      await settle();
      expect(typed(pty, from)).toHaveLength(1);
      expect((await allTodos(session.id)).map((todo) => todo.status)).toEqual(['done']);
    });

    it('removes the line from the todo when a later read succeeds and the hold goes on', async () => {
      h.record = { kind: 'none', unreadable: 'timed out' };
      const { session, pty, from } = await held();
      expect(await bodyOf(session.id)).toContain(UNREAD);

      h.record = NONE;
      pty.simulateData('still the dialog');

      await until(async () => !(await bodyOf(session.id)).includes(UNREAD));
      expect(await openTodos(session.id)).toHaveLength(1);
      expect(typed(pty, from)).toEqual([]);
    });

    it('does not keep a failed config directory read, and keeps a successful one', async () => {
      readConfigDir.mockImplementation(async () => ({ ok: false, reason: 'timed out' }));
      const { pty } = await held();

      pty.simulateData('a');
      await until(() => readConfigDir.mock.calls.length === 2);
      await settle();
      readConfigDir.mockImplementation(async () => ({ ok: true, dir: '/cfg' }));
      pty.simulateData('b');
      await until(() => readLive.mock.calls.length === 1);
      await settle();
      pty.simulateData('c');
      await until(() => readLive.mock.calls.length === 2);

      expect(readConfigDir).toHaveBeenCalledTimes(3);
    });

    it('delivers with a warn on a host with no /proc: no hold, no todo, no read', async () => {
      canLook.mockImplementation(async () => false);
      const warn = spyOn(rootLogger, 'warn');
      warn.mockClear();
      try {
        const { session, workerId, pty, from } = await resumed();

        await until(() => typed(pty, from).length === 1);
        await until(async () => (await rowsOf(session.id)).length === 0);
        expect(await allTodos(session.id)).toHaveLength(0);
        expect(listeners(session.id, workerId)).toBe(0);
        expect(readConfigDir).not.toHaveBeenCalled();
        expect(readLive).not.toHaveBeenCalled();
        expect(warn.mock.calls.filter((call) => String(call[1]).startsWith('This host has no /proc'))).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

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

  describe('warning about failed reads', () => {
    const READER = "Could not read the CLI's session records";
    const HOLD = "Could not read the CLI's state; holding the message";
    /** What the stubbed elevation answers to the reader's script. */
    let failure: 'timeout' | 'unreadable';

    /** The real reader, with only the run as the session's user stubbed. */
    const useRealReader = () =>
      readLive.mockImplementation((input) =>
        readLiveConversation({
          ...input,
          runAsUserImpl: async () => ({
            stdout: '',
            stderr: 'cannot read /secret/dir',
            exitCode: failure === 'timeout' ? 137 : 3,
            timedOut: failure === 'timeout',
            cwdFailed: false,
          }),
        }),
      );

    it('warns once per kind of failure within a hold, and again in a new hold', async () => {
      failure = 'timeout';
      useRealReader();
      const warn = spyOn(rootLogger, 'warn');
      warn.mockClear();
      const count = (message: string) => warn.mock.calls.filter((call) => call[1] === message).length;
      const counts = () => [count(READER), count(HOLD)];
      try {
        const { session, workerId, pty } = await held();
        const readAgain = async (on: typeof pty) => {
          const before = readLive.mock.calls.length;
          on.simulateData('.');
          await until(() => readLive.mock.calls.length > before);
          await settle();
        };
        await settle();
        await readAgain(pty);
        await readAgain(pty);
        expect(readLive.mock.calls.length).toBe(3);
        expect(counts()).toEqual([1, 1]);

        failure = 'unreadable';
        await readAgain(pty);
        await readAgain(pty);
        expect(counts()).toEqual([2, 2]);

        await h.manager.pauseSession(session.id, 'user');
        const before = readLive.mock.calls.length;
        await h.manager.resumeSession(session.id);
        ready(ptyOf(session.id, workerId));
        await until(() => readLive.mock.calls.length > before);
        await settle();
        expect(counts()).toEqual([3, 3]);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('delivery', () => {
    it('deletes a held row only after its text was written to the PTY', async () => {
      const { session, pty } = await held();
      expect(h.events).toEqual([]);

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(h.events).toEqual(['write', 'delete']);
    });

    it('keeps the rows and the hold when the write is refused, and the next output tries again', async () => {
      const { session, workerId, pty, from } = await held();
      const write = spyOn(h.manager, 'writeWorkerInput').mockReturnValue(false);
      try {
        answer(pty);
        await until(() => write.mock.calls.some((call) => String(call[2]).includes('[internal:paused-digest]')));
        await settle();
        expect(await rowsOf(session.id)).toHaveLength(1);
        expect(listeners(session.id, workerId)).toBe(1);
      } finally {
        write.mockRestore();
      }

      pty.simulateData('still here');

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from)).toHaveLength(1);
    });

    it('does not type again when only the deletion of the typed rows failed', async () => {
      const { session, pty, from } = await held();
      h.failDeletes = 1;

      answer(pty);
      await until(() => h.failDeletes === 0);
      await settle();
      expect(await rowsOf(session.id)).toHaveLength(1);
      pty.simulateData('still here');

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from)).toHaveLength(1);
    });

    it('says the entries arrived while the agent waited at the terminal, and names no pause', async () => {
      const { session, pty, from } = await held();

      answer(pty);
      await until(async () => (await rowsOf(session.id)).length === 0);

      const [digest] = typed(pty, from);
      expect(digest).toContain("summary='1 notifications arrived while the agent was waiting for an answer in the terminal'");
      expect(digest.replace('[internal:paused-digest]', '')).not.toMatch(/paused|resumed/i);
    });

    it('types one digest with the conversion message first, then the rest as they arrived', async () => {
      const { session, workerId, pty, from } = await held();
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('FIRST-TIMER'));
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('SECOND-TIMER'));

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      const texts = typed(pty, from);
      expect(texts).toHaveLength(1);
      const at = ['CONVERSION-NOTICE', 'FIRST-TIMER', 'SECOND-TIMER'].map((needle) => texts[0].indexOf(needle));
      expect(at.every((position) => position > 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    });

    it('types what arrives during a release after it, in a second digest', async () => {
      const { session, workerId, pty, from } = await held();
      const write = pty.write.bind(pty);
      let arrived: Promise<unknown> | undefined;
      pty.write = (data: string) => {
        write(data);
        if (data.includes('CONVERSION-NOTICE')) {
          arrived = h.manager.deliverWorkerNotification(session.id, workerId, timerParams('LATE-TIMER'));
        }
      };

      answer(pty);

      await until(() => typed(pty, from).length === 2);
      expect(await arrived).toEqual({ ok: true, deferred: 'held' });
      expect(typed(pty, from)[1]).toContain('LATE-TIMER');
      // The first digest's Enter went out before the second was typed.
      const written = pty.writtenData.slice(from);
      const second = written.findIndex((data) => data.includes('LATE-TIMER'));
      expect(written.slice(0, second)).toContain('\r');
      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => listeners(session.id, workerId) === 0);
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

    it('an exited PTY ends the hold', async () => {
      const { session, workerId, pty } = await held();
      const worker = internalAgent(session.id, workerId);

      await pty.simulateExit(0);
      // At once, not after a quiet window.
      expect(worker.postInjectionOutputWaiters.size).toBe(0);

      // No PTY is left to take anything.
      expect(await h.manager.sendMessage(session.id, null, workerId, 'x')).toBeNull();
      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(await openTodos(session.id)).toHaveLength(1);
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
        body: 'This session now runs as shared1. Its agent has not received the completion message yet, because the CLI in the terminal is waiting for an answer (for example, whether to trust this folder) or has exited. Open the terminal and answer it. Pressing Enter alone selects "No, exit". If the agent has ended, choose Restart Session in the session settings menu, then Continue (-c). If it ends again at once with "No conversation found", restart with New Session. The message is delivered once the agent is running.',
        sessionId: session.id,
        createdBy: { userId: h.ownerId },
        assigneeUserId: null,
      });
      expect(todos[0].id.startsWith(`conversion-hold:${session.id}:${workerId}:`)).toBe(true);
    });

    it('resolves the todo on delivery, announcing both changes', async () => {
      const broadcast = mock(() => {});
      h.manager.setWebSocketCallbacks({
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

    it('writes no todo while nothing is stored for the worker, and writes it once something is', async () => {
      const session = await createSession({ embedded: true });
      const embedded = workerOfType(session, 'embedded-agent');
      const agent = (await h.manager.createWorker(session.id, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Claude' }))!;
      spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, embedded.id, conversionParams());
      await h.manager.resumeSession(session.id);
      const pty = ptyOf(session.id, agent.id);
      ready(pty);
      await until(() => readLive.mock.calls.length > 0);
      await settle();
      expect(await allTodos(session.id)).toHaveLength(0);

      await h.manager.deliverWorkerNotification(session.id, agent.id, timerParams('LATER'));
      pty.simulateData('a');

      await until(async () => (await openTodos(session.id)).length === 1);
    });
  });
});

describe('SUBMIT_SETTLE_MS', () => {
  it('outlasts the delayed Enter of a notification, so that one is sent before the next digest is typed', () => {
    expect(SUBMIT_SETTLE_MS).toBeGreaterThan(NOTIFICATION_ENTER_DELAY_MS);
  });
});
