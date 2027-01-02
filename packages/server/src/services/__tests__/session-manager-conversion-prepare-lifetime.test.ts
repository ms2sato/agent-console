/**
 * Topic-split test for `SessionManager`: how long a conversion prepare entry
 * lives (only while the prepared worker keeps its id, type and agent), and which
 * terminal the delayed Enter of a live notification is written to.
 */
import { describe, it, expect, mock, spyOn, jest } from 'bun:test';
import {
  h,
  EMBEDDED_DEF,
  registerOtherAgent,
  installConversionHoldHarness,
  timerParams,
  conversionParams,
  sleep,
  settle,
  until,
  rowsOf,
  openTodos,
  listeners,
  ready,
  answer,
  ptyOf,
  createSession,
  workerOfType,
  held,
  beforeClose,
} from './conversion-hold-harness.js';
import { rm } from 'fs/promises';
import type { Session } from '@agent-console/shared';
import { sendConversionMessage } from '../conversion-message-queue.js';
import { CONVERSION_PREPARE_MESSAGE, CONVERSION_REMINDER_MESSAGE } from '../conversion-prompts.js';
import { InterSessionMessageService } from '../inter-session-message-service.js';
import type { EmbeddedAgentWorkerService } from '../embedded-agent-worker-service.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';
import { rootLogger } from '../../lib/logger.js';
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import { ConversionPrepareService } from '../conversion-prepare-service.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import type { WorkerLifecycleManager } from '../worker-lifecycle-manager.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';

const OTHER_EMBEDDED_DEF = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model' };

function lifecycleDeps() {
  const lifecycle = (h.manager as unknown as { workerLifecycleManager: WorkerLifecycleManager }).workerLifecycleManager;
  return (lifecycle as unknown as {
    deps: {
      activateEmbeddedAgentWorker: (sessionId: string, workerId: string) => Promise<void>;
      embeddedAgentManager: { getEmbeddedAgent: (id: string) => typeof EMBEDDED_DEF | undefined };
    };
  }).deps;
}

/** No embedded loop is spawned, and a second definition exists. */
function stubEmbedded() {
  const deps = lifecycleDeps();
  const activate = spyOn(deps, 'activateEmbeddedAgentWorker').mockResolvedValue(undefined);
  spyOn(deps.embeddedAgentManager, 'getEmbeddedAgent').mockImplementation((id) =>
    [EMBEDDED_DEF, OTHER_EMBEDDED_DEF].find((def) => def.id === id),
  );
  return { activate };
}

/** The real prepare state on the real manager, wired as the app context wires it. */
function wirePrepareState() {
  const state: ConversionPrepareState = new ConversionPrepareState({
    countWakeups: () => 0,
    countProcesses: () => 0,
    broadcastSession: (sessionId) => h.manager.broadcastSession(sessionId),
    terminalQuietMs: 40,
    isEmbeddedWorkerServing: () => true,
    findTerminalWorker: (sessionId, workerId) => {
      const worker = h.manager.getWorker(sessionId, workerId);
      return worker?.type === 'agent' ? worker : null;
    },
  });
  h.manager.setConversionPrepare(state);
  return state;
}

/** A session with a published entry for its agent worker; `updates` records what clients are sent from then on. */
async function prepared(options: { embedded?: boolean } = {}) {
  const session = await createSession({ createdBy: h.ownerId, embedded: options.embedded });
  const workerId = workerOfType(session, options.embedded ? 'embedded-agent' : 'agent').id;
  const state = wirePrepareState();
  state.begin(session.id, workerId);
  state.handOffListener(session.id)();
  state.publish(session.id);
  await settle();
  const updates: Session[] = [];
  h.manager.setSessionLifecycleCallbacks({ onSessionUpdated: (updated) => updates.push(updated) });
  return { session, sessionId: session.id, workerId, state, updates };
}

type Prepared = Awaited<ReturnType<typeof prepared>>;

async function expectEnded({ sessionId, state, updates }: Prepared) {
  await settle();
  const cleared = updates.filter((update) => update.prepareForConversion === null);
  expect({
    entry: state.read(sessionId),
    updatesWithoutEntry: cleared.length,
    lastUpdate: updates.at(-1)?.prepareForConversion,
  }).toEqual({ entry: null, updatesWithoutEntry: 1, lastUpdate: null });
}

async function expectKept({ sessionId, workerId, state, updates }: Prepared) {
  await settle();
  expect(state.read(sessionId)).toMatchObject({ workerId });
  expect(updates.filter((update) => update.prepareForConversion === null)).toEqual([]);
}

describe('SessionManager: the lifetime of a conversion prepare entry', () => {
  installConversionHoldHarness();

  describe('ends with its worker', () => {
    it('ends when the prepared worker is deleted', async () => {
      const setup = await prepared();

      expect(await h.manager.deleteWorker(setup.sessionId, setup.workerId)).toBe(true);

      await expectEnded(setup);
    });

    it('ends when the prepared worker is restarted as an embedded agent', async () => {
      const setup = await prepared();
      stubEmbedded();

      await h.manager.restartAgentWorkerAsEmbedded(setup.sessionId, setup.workerId, EMBEDDED_DEF.id);

      await expectEnded(setup);
    });

    it('ends when the prepared worker is restarted to a different agent', async () => {
      const setup = await prepared();
      const other = await registerOtherAgent();

      await h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh', other);

      await expectEnded(setup);
    });

    it('ends when the prepared embedded worker is restarted as a terminal agent', async () => {
      const setup = await prepared({ embedded: true });
      stubEmbedded();

      await h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh', CLAUDE_CODE_AGENT_ID);

      await expectEnded(setup);
    });

    it('ends when the prepared embedded worker is switched to another definition', async () => {
      const setup = await prepared({ embedded: true });
      stubEmbedded();

      await h.manager.restartAgentWorkerAsEmbedded(setup.sessionId, setup.workerId, OTHER_EMBEDDED_DEF.id);

      await expectEnded(setup);
    });

    it('ends when a restart to a different agent fails after the worker was replaced', async () => {
      const setup = await prepared();
      const other = await registerOtherAgent();
      spyOn(h.manager as unknown as { persistSession: () => Promise<void> }, 'persistSession').mockRejectedValueOnce(
        new Error('disk full'),
      );

      await expect(
        h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh', other),
      ).rejects.toThrow('disk full');
      expect(h.manager.getWorker(setup.sessionId, setup.workerId)).toMatchObject({ agentId: other });

      await settle();
      expect(setup.state.read(setup.sessionId)).toBeNull();
      // The old terminal's managed stop broadcasts first; the end of the entry is the one null, and last.
      expect(setup.updates.filter((update) => update.prepareForConversion === null)).toHaveLength(1);
      expect(setup.updates.at(-1)?.prepareForConversion).toBeNull();
    });

    it('ends when the embedded activation fails after the worker was replaced', async () => {
      const setup = await prepared();
      stubEmbedded().activate.mockRejectedValue(new Error('activation failed'));

      await expect(
        h.manager.restartAgentWorkerAsEmbedded(setup.sessionId, setup.workerId, EMBEDDED_DEF.id),
      ).rejects.toThrow('activation failed');
      expect(h.manager.getWorker(setup.sessionId, setup.workerId)!.type).toBe('embedded-agent');

      await expectEnded(setup);
    });
  });

  describe('is kept', () => {
    it('keeps the entry when the prepared worker is restarted with the same agent', async () => {
      const setup = await prepared();

      await h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh');

      await expectKept(setup);
    });

    it('keeps the entry when the same agent is named in the restart', async () => {
      const setup = await prepared();

      await h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh', CLAUDE_CODE_AGENT_ID);

      await expectKept(setup);
    });

    it('keeps the entry when the prepared embedded worker is restarted with the same definition', async () => {
      const setup = await prepared({ embedded: true });
      stubEmbedded();

      await h.manager.restartAgentWorkerAsEmbedded(setup.sessionId, setup.workerId, EMBEDDED_DEF.id);

      await expectKept(setup);
    });

    it('keeps the entry when a restart to a different agent fails before the worker is replaced', async () => {
      const setup = await prepared();
      const other = await registerOtherAgent();
      spyOn(
        h.manager as unknown as { getRepositoryEnvVars: () => Promise<unknown> },
        'getRepositoryEnvVars',
      ).mockRejectedValueOnce(new Error('no env'));

      await expect(
        h.manager.restartAgentWorker(setup.sessionId, setup.workerId, 'fresh', other),
      ).rejects.toThrow('no env');

      await expectKept(setup);
    });

    it('keeps the entry when another worker is deleted or restarted to a different agent', async () => {
      const setup = await prepared();
      const second = (await h.manager.createWorker(setup.sessionId, {
        type: 'agent',
        agentId: CLAUDE_CODE_AGENT_ID,
        name: 'Second',
      }))!;
      const other = await registerOtherAgent();

      await h.manager.restartAgentWorker(setup.sessionId, second.id, 'fresh', other);
      await h.manager.deleteWorker(setup.sessionId, second.id);

      await expectKept(setup);
    });
  });

  describe('a prepare after the prepared worker was deleted', () => {
    function prepareService(state: ConversionPrepareState) {
      const sentTo: string[] = [];
      const service = new ConversionPrepareService({
        state,
        conversion: {
          checkPreparable: async (sessionId) => ({
            recipientWorkerId: h.manager.getSession(sessionId)?.workers.find((w) => w.type === 'agent')?.id ?? null,
          }),
          authorizeOwner: async (sessionId) => ({ id: sessionId, type: 'worktree', locationPath: '/test/path' }),
        },
        isSessionLive: (sessionId) => h.manager.getSession(sessionId) !== undefined,
        holds: h.manager,
        acquireLifecycleLock: (sessionId) => h.manager.acquireSessionLifecycleLock(sessionId, 'prepare'),
        releaseLifecycleLock: (sessionId) => h.manager.releaseSessionLifecycleLock(sessionId),
        sendAgentMessage: (_sessionId, workerId) => {
          sentTo.push(workerId);
          return { stored: Promise.resolve(), discard: async () => {} };
        },
      });
      return { service, sentTo };
    }

    it('leaves no entry on the session when no agent worker is left', async () => {
      const setup = await prepared();
      const { service, sentTo } = prepareService(setup.state);
      await h.manager.deleteWorker(setup.sessionId, setup.workerId);

      const result = await service.prepare(setup.sessionId, { id: h.ownerId, username: 'alice' });

      expect(result).toEqual({ prepareForConversion: null });
      expect(sentTo).toEqual([]);
      expect(h.manager.getSession(setup.sessionId)?.prepareForConversion).toBeNull();
    });

    it('asks the remaining agent worker instead of returning the deleted one', async () => {
      const setup = await prepared();
      const { service, sentTo } = prepareService(setup.state);
      const second = (await h.manager.createWorker(setup.sessionId, {
        type: 'agent',
        agentId: CLAUDE_CODE_AGENT_ID,
        name: 'Second',
      }))!;
      await h.manager.deleteWorker(setup.sessionId, setup.workerId);

      const result = await service.prepare(setup.sessionId, { id: h.ownerId, username: 'alice' });

      expect(result.prepareForConversion).toMatchObject({ workerId: second.id });
      expect(sentTo).toEqual([second.id]);
    });
  });
});

/**
 * The real prepare service and message delivery on the real manager, with a
 * published entry for the session's agent worker.
 */
async function preparing(
  options: {
    embedded?: boolean;
    createdBy?: string;
    wireReminder?: boolean;
    /** Use this session instead of creating one. */
    existing?: { session: Session; workerId: string };
    /** `false`: no prepare has been started yet. */
    entry?: boolean;
  } = {},
) {
  const session =
    options.existing?.session ??
    (await createSession({ createdBy: options.createdBy ?? h.ownerId, embedded: options.embedded }));
  const sessionId = session.id;
  const workerId =
    options.existing?.workerId ?? workerOfType(session, options.embedded ? 'embedded-agent' : 'agent').id;
  const state = wirePrepareState();
  const messages = new InterSessionMessageService();
  const messageDeps = {
    getLiveResolver: (id: string) => h.manager.getPathResolverForSessionId(id),
    resolvePausedMessageTarget: (id: string) => h.manager.resolvePausedMessageTarget(id),
    sendMessage: (params: Parameters<InterSessionMessageService['sendMessage']>[0]) => messages.sendMessage(params),
    deliverWorkerNotification: h.manager.deliverWorkerNotification.bind(h.manager),
    discardDeferredNotifications: h.manager.discardDeferredNotifications.bind(h.manager),
    removeMessageFile: async (path: string) => rm(path, { force: true }),
  };
  /** The content of every message handed to delivery, and a hook run just before one is. */
  const sent: string[] = [];
  const control = { beforeSend: (_content: string) => {} };
  const service = new ConversionPrepareService({
    state,
    conversion: {
      checkPreparable: async () => ({ recipientWorkerId: workerId }),
      authorizeOwner: async () => ({ id: sessionId, type: 'worktree', locationPath: '/test/path' }),
    },
    isSessionLive: (id) => h.manager.getSession(id) !== undefined,
    acquireLifecycleLock: (id) => h.manager.acquireSessionLifecycleLock(id, 'prepare'),
    releaseLifecycleLock: (id) => h.manager.releaseSessionLifecycleLock(id),
    holds: { storesNotifications: (id, wid) => h.manager.storesNotifications(id, wid) },
    sendAgentMessage: (id, wid, content, sendOptions) => {
      sent.push(content);
      control.beforeSend(content);
      return sendConversionMessage(messageDeps, id, wid, content, sendOptions);
    },
  });
  if (options.wireReminder !== false) h.manager.setPrepareReminder(service);
  if (options.entry !== false) {
    state.begin(sessionId, workerId);
    state.handOffListener(sessionId)();
    state.publish(sessionId);
  }
  const reminders = () => sent.filter((content) => content === CONVERSION_REMINDER_MESSAGE).length;
  return { session, sessionId, workerId, state, service, sent, control, reminders, messages };
}

/** The harness's `submitSettleMs`. */
const SUBMIT_SETTLE_IN_TESTS_MS = 200;
/** Writes of a conversion message's notification to a PTY. */
const conversionNotices = (pty: MockPty) => pty.writtenData.filter((data) => data.includes('from=session-conversion'));
/** Longer than the readiness gate, the settle pause and the delayed Enter together. */
const quiet = () => sleep(600);

async function pauseAndResume(sessionId: string, workerId: string) {
  await h.manager.pauseSession(sessionId, 'user');
  await h.manager.resumeSession(sessionId);
  return ptyOf(sessionId, workerId);
}

/** Answer the reminder typed into `pty` once its Enter is in. */
async function replyTo(pty: MockPty) {
  await until(() => conversionNotices(pty).length > 0);
  const at = pty.writtenData.indexOf(conversionNotices(pty)[0]!);
  await until(() => pty.writtenData.slice(at + 1).includes('\r'));
  pty.simulateData('done');
}

describe('SessionManager: the reminder to a prepared worker that came back', () => {
  installConversionHoldHarness();

  const comebacks = {
    'a resume': (sessionId: string, workerId: string) => pauseAndResume(sessionId, workerId),
    'a restart with the same agent': async (sessionId: string, workerId: string) => {
      await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
      return ptyOf(sessionId, workerId);
    },
    'a bulk restart': async (sessionId: string, workerId: string) => {
      await h.manager.restartAllAgentWorkers({ kind: 'all' });
      return ptyOf(sessionId, workerId);
    },
  };

  for (const [name, comeBack] of Object.entries(comebacks)) {
    it(`types it once after ${name}, when the agent is ready, and its reply makes the entry ready`, async () => {
      const { sessionId, workerId, state, reminders } = await preparing();

      const pty = await comeBack(sessionId, workerId);
      await quiet();
      expect(conversionNotices(pty)).toEqual([]);
      ready(pty);
      await replyTo(pty);
      await until(() => state.read(sessionId)?.ready === true);

      expect(reminders()).toBe(1);
      expect(conversionNotices(pty)).toHaveLength(1);
    });
  }

  it('types one after each of two resumes without a reply', async () => {
    const { sessionId, workerId, reminders } = await preparing();

    for (const expected of [1, 2]) {
      const pty = await pauseAndResume(sessionId, workerId);
      ready(pty);
      await until(() => conversionNotices(pty).length === 1);
      await quiet();
      expect(reminders()).toBe(expected);
    }
  });

  it('types one, into the newest terminal, when the worker is restarted again before it was ready', async () => {
    const { sessionId, workerId, reminders } = await preparing();

    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    const replaced = ptyOf(sessionId, workerId);
    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    const pty = ptyOf(sessionId, workerId);
    ready(pty);
    await until(() => conversionNotices(pty).length === 1);
    await quiet();

    expect(conversionNotices(replaced)).toEqual([]);
    expect(reminders()).toBe(1);
  });

  it('types the digest and its Enter, then after the settle pause the reminder and its Enter, and nothing else', async () => {
    const { sessionId, workerId, sent } = await preparing();
    await h.manager.pauseSession(sessionId, 'user');
    await h.manager.deliverWorkerNotification(sessionId, workerId, {
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: 'another', summary: 'WHILE-PAUSED', path: '/m.md' },
      intent: 'triage',
    });
    await h.manager.resumeSession(sessionId);
    const pty = ptyOf(sessionId, workerId);
    const writtenAt: number[] = [];
    const write = pty.write.bind(pty);
    pty.write = (data: string) => {
      writtenAt.push(performance.now());
      write(data);
    };
    const before = pty.writtenData.length;

    ready(pty);
    await until(() => conversionNotices(pty).length === 1);
    await quiet();

    const writes = pty.writtenData.slice(before);
    expect(writes).toEqual([
      expect.stringMatching(/^\n\[internal:paused-digest\] [^]*WHILE-PAUSED/),
      '\r',
      expect.stringMatching(/^\n\[internal:message\] [^\n]* from=session-conversion [^\n]* intent=triage$/),
      '\r',
    ]);
    expect(sent).toEqual([CONVERSION_REMINDER_MESSAGE]);
    const [digestText, , reminder] = writtenAt.slice(-writes.length);
    // Measured from the digest's text: the pause is counted from there, while its Enter has its own
    // timer, so the gap after the Enter shrinks by however late that timer fires. A timer may fire a
    // fraction of a millisecond early.
    expect(reminder! - digestText!).toBeGreaterThanOrEqual(TEST_NOTIFICATION_ENTER.noEchoMs + SUBMIT_SETTLE_IN_TESTS_MS - 2);
  });

  it('counts the settle pause from the digest\'s Enter, however late the terminal\'s output makes it', async () => {
    const { sessionId, workerId } = await preparing();
    await h.manager.pauseSession(sessionId, 'user');
    await h.manager.deliverWorkerNotification(sessionId, workerId, {
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: 'another', summary: 'WHILE-PAUSED', path: '/m.md' },
      intent: 'triage',
    });
    await h.manager.resumeSession(sessionId);
    const pty = ptyOf(sessionId, workerId);
    const writes: Array<{ data: string; at: number }> = [];
    const write = pty.write.bind(pty);
    pty.write = (data: string) => {
      writes.push({ data, at: performance.now() });
      write(data);
    };

    ready(pty);
    await until(() => writes.some((w) => w.data.includes('[internal:paused-digest]')));
    // The terminal keeps showing the digest for longer than the settle pause: the Enter comes after that.
    for (let i = 0; i < 12; i++) {
      pty.simulateData('painting');
      await sleep(50);
    }
    await until(() => conversionNotices(pty).length === 1);

    const enter = writes.find((w) => w.data === '\r')!;
    const reminder = writes.find((w) => w.data.includes('from=session-conversion'))!;
    expect(reminder.at - enter.at).toBeGreaterThanOrEqual(SUBMIT_SETTLE_IN_TESTS_MS - 2);
  });

  it('types it in a conversion\'s resume while the conversion holds the lifecycle lock', async () => {
    const { sessionId, workerId } = await preparing();
    await h.manager.pauseSession(sessionId, 'user');
    expect(h.manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
    try {
      await h.manager.resumeSessionAsConversionContinuation(sessionId);
      const pty = ptyOf(sessionId, workerId);
      ready(pty);

      await until(() => conversionNotices(pty).length === 1);
    } finally {
      h.manager.releaseSessionLifecycleLock(sessionId);
    }
  });

  it('withdraws it and warns when a pause races it, leaving the entry', async () => {
    const { sessionId, workerId, state, control, reminders } = await preparing();
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    try {
      let paused: Promise<unknown> = Promise.resolve();
      control.beforeSend = () => {
        paused = h.manager.pauseSession(sessionId, 'user');
      };
      const pty = await pauseAndResume(sessionId, workerId);
      ready(pty);

      await until(() => warn.mock.calls.some((call) => String(call[1]).includes('remind')));
      await paused;
      expect(reminders()).toBe(1);
      expect(conversionNotices(pty)).toEqual([]);
      expect(await rowsOf(sessionId)).toEqual([]);
      expect(state.recipient(sessionId)).toBe(workerId);
      expect(state.awaitsReply(sessionId, workerId)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('sends nothing to a worker that comes back held, and the user\'s reminder works once it is released', async () => {
    const { sessionId, workerId, state, service, reminders } = await preparing({ createdBy: h.sharedId });
    await h.manager.pauseSession(sessionId, 'user');
    await h.manager.deliverWorkerNotification(sessionId, workerId, conversionParams());
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    try {
      await h.manager.resumeSession(sessionId);
      const pty = ptyOf(sessionId, workerId);
      ready(pty);
      await until(async () => (await openTodos(sessionId)).length === 1);
      await until(() => warn.mock.calls.some((call) => (call[0] as { reason?: string }).reason === 'held'));

      expect(reminders()).toBe(0);
      // Only the conversion's own message waits.
      expect((await rowsOf(sessionId)).map((row) => row.paramsJson.includes('CONVERSION-NOTICE'))).toEqual([true]);
      expect(state.read(sessionId)).toMatchObject({ workerId, ready: false });

      answer(pty);
      await until(() => listeners(sessionId, workerId) === 0);
      await quiet();
      const from = pty.writtenData.length;
      await service.remind(sessionId, { id: h.sharedId, username: 'shared1' });
      await until(() => pty.writtenData.slice(from).includes('\r'));
      pty.simulateData('done');
      await until(() => state.read(sessionId)?.ready === true);
    } finally {
      warn.mockRestore();
    }
  });

  for (const [name, arrange] of [
    ['has replied', (state, sessionId, workerId) => {
      state.submitListener(sessionId)();
      ptyOf(sessionId, workerId).simulateData('done');
      return until(() => state.read(sessionId)?.ready === true);
    }],
    ['was removed', (state, sessionId) => void state.remove(sessionId)],
    ['is not published', (state, sessionId, workerId) => {
      state.remove(sessionId);
      state.begin(sessionId, workerId);
    }],
  ] as Array<[string, (state: ConversionPrepareState, sessionId: string, workerId: string) => unknown]>) {
    it(`sends nothing after a resume or a restart when the entry ${name}`, async () => {
      const { sessionId, workerId, state, sent } = await preparing();
      await arrange(state, sessionId, workerId);

      ready(await pauseAndResume(sessionId, workerId));
      await quiet();
      await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
      ready(ptyOf(sessionId, workerId));
      await quiet();

      expect(sent).toEqual([]);
    });
  }

  it('does not become ready by the output of a new terminal that was sent no reminder', async () => {
    const { sessionId, workerId, state } = await preparing({ wireReminder: false });

    const pty = await pauseAndResume(sessionId, workerId);
    ready(pty);
    await sleep(200);
    pty.simulateData('a late frame of the startup');
    await quiet();

    expect(state.read(sessionId)?.ready).toBe(false);
  });

  it('asks again when the restart came before the Enter of the request, and can still become ready', async () => {
    const { sessionId, workerId, state, service, sent } = await preparing();
    state.remove(sessionId);
    await service.prepare(sessionId, { id: h.ownerId, username: 'alice' });

    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    const pty = ptyOf(sessionId, workerId);
    const from = pty.writtenData.length;
    await sleep(300);
    expect(pty.writtenData.slice(from)).toEqual([]);
    ready(pty);
    await replyTo(pty);
    await until(() => state.read(sessionId)?.ready === true);

    expect(sent).toEqual([CONVERSION_PREPARE_MESSAGE, CONVERSION_REMINDER_MESSAGE]);
  });

  it('is sent to an embedded agent restarted with the same definition', async () => {
    const { sessionId, workerId, reminders } = await preparing({ embedded: true });
    stubEmbedded();
    const notify = spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);

    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id);

    await until(() => notify.mock.calls.length === 1);
    expect(reminders()).toBe(1);
  });

  for (const outcome of ['restarted', 'skipped'] as const) {
    it(`follows a bulk restart of an embedded agent that was ${outcome}`, async () => {
      const { reminders } = await preparing({ embedded: true });
      const service = (h.manager as unknown as { embeddedAgentWorkerService: EmbeddedAgentWorkerService })
        .embeddedAgentWorkerService;
      spyOn(service, 'restartIfActive').mockResolvedValue(outcome);
      spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);

      await h.manager.restartAllAgentWorkers({ kind: 'all' });
      await settle();

      expect(reminders()).toBe(outcome === 'restarted' ? 1 : 0);
    });
  }
});

describe('SessionManager: the delayed Enter of a live notification', () => {
  installConversionHoldHarness();

  async function typedInto() {
    const session = await createSession({ createdBy: h.ownerId });
    const workerId = workerOfType(session, 'agent').id;
    const pty = ptyOf(session.id, workerId);
    // A mock agent never starts; give it the output of one that has, so the notification is typed at once.
    const agent = h.manager.getWorker(session.id, workerId);
    if (agent?.type !== 'agent') throw new Error('expected an agent worker');
    agent.postInjectionOutputBytes = 1_000_000;
    agent.lastOutputAt = 0;
    const onSubmitted = mock(() => {});
    const send = async () => {
      const from = pty.writtenData.length;
      expect(
        await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('LIVE'), { onSubmitted }),
      ).toEqual({ ok: true });
      expect(pty.writtenData.slice(from).join('')).toContain('action=LIVE');
    };
    return { session, workerId, pty, onSubmitted, send };
  }

  it('writes it to the terminal that took the text when that terminal is still the worker\'s', async () => {
    const { pty, onSubmitted, send } = await typedInto();
    jest.useFakeTimers();
    try {
      await send();
      const from = pty.writtenData.length;

      jest.advanceTimersByTime(150);

      expect(pty.writtenData.slice(from)).toEqual(['\r']);
      expect(onSubmitted).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('writes nothing to a terminal the worker was restarted into', async () => {
    const { session, workerId, pty, onSubmitted, send } = await typedInto();
    jest.useFakeTimers();
    try {
      await send();
      await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
      const next = ptyOf(session.id, workerId);
      expect(next).not.toBe(pty);
      const write = spyOn(next, 'write');

      jest.advanceTimersByTime(150);

      expect(write.mock.calls).toEqual([]);
      expect(onSubmitted).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

const HELD_REASON = 'the agent is not ready: answer the prompt in the terminal first';
const CALLER = { id: 'user-1', username: 'alice' };

/** A shared session whose agent worker is held by the trust hold. */
async function heldWorker() {
  return held();
}

/** A shared session whose agent worker is marked: a restart is stopped before its new terminal exists. */
async function restartingWorker() {
  const session = await createSession();
  const workerId = workerOfType(session, 'agent').id;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const manager = h.manager as unknown as { getRepositoryEnvVars: (...args: unknown[]) => Promise<unknown> };
  const original = manager.getRepositoryEnvVars.bind(h.manager);
  spyOn(manager, 'getRepositoryEnvVars').mockImplementationOnce(async (...args: unknown[]) => {
    reached.resolve();
    await gate.promise;
    return original(...args);
  });
  const restart = h.manager.restartAgentWorker(session.id, workerId, 'fresh');
  beforeClose.push(() => {
    gate.resolve();
    return restart;
  });
  await reached.promise;
  return { session, workerId };
}

/** Everything a refusal must leave as it was. */
async function observeStores(setup: Awaited<ReturnType<typeof preparing>>) {
  const insert = spyOn(SqliteDeferredWorkerNotificationRepository.prototype, 'insert');
  // On the prototype, so that a failed test must not leave it to the next one.
  beforeClose.push(async () => insert.mockRestore());
  const write = spyOn(setup.messages, 'sendMessage');
  const rows = (await rowsOf(setup.sessionId)).length;
  const updates: Session[] = [];
  h.manager.setSessionLifecycleCallbacks({ onSessionUpdated: (updated) => updates.push(updated) });
  return async () => {
    await settle();
    expect({
      sent: setup.sent,
      rowsStored: insert.mock.calls.length,
      messageFiles: write.mock.calls.length,
      rows: (await rowsOf(setup.sessionId)).length,
      broadcasts: updates.filter((update) => update.id === setup.sessionId).length,
    }).toEqual({ sent: [], rowsStored: 0, messageFiles: 0, rows, broadcasts: 0 });
  };
}

describe('SessionManager: preparing a worker that stores its notifications', () => {
  installConversionHoldHarness();

  const workers = { held: heldWorker, 'being restarted': restartingWorker };

  for (const [name, make] of Object.entries(workers)) {
    it(`refuses a prepare of a worker that is ${name} before anything is stored`, async () => {
      const setup = await preparing({ existing: await make(), entry: false });
      const assertUntouched = await observeStores(setup);

      await expect(setup.service.prepare(setup.sessionId, CALLER)).rejects.toMatchObject({
        code: 'conversion_prepare_failed',
        statusCode: 409,
        message: expect.stringContaining(HELD_REASON),
      });

      expect(setup.state.has(setup.sessionId)).toBe(false);
      await assertUntouched();
    });

    it(`refuses a reminder to a worker that is ${name}, leaving the entry as it was`, async () => {
      const setup = await preparing({ existing: await make() });
      await settle();
      const before = setup.state.read(setup.sessionId);
      const assertUntouched = await observeStores(setup);

      await expect(setup.service.remind(setup.sessionId, CALLER)).rejects.toMatchObject({
        code: 'conversion_prepare_failed',
        statusCode: 409,
        message: expect.stringContaining(HELD_REASON),
      });

      expect(setup.state.read(setup.sessionId)).toEqual(before);
      await assertUntouched();
    });
  }

  it('prepares as usual once the hold has released', async () => {
    const worker = await heldWorker();
    const setup = await preparing({ existing: worker, entry: false });
    answer(worker.pty);
    const holds = (h.manager as unknown as { conversionHolds: { isHeld(s: string, w: string): boolean } }).conversionHolds;
    await until(() => !holds.isHeld(setup.sessionId, setup.workerId));

    const result = await setup.service.prepare(setup.sessionId, CALLER);

    expect(result.prepareForConversion).toMatchObject({ workerId: setup.workerId });
    expect(setup.sent).toEqual([CONVERSION_PREPARE_MESSAGE]);
  });

  it('cancels during a hold: the entry goes, and the notice is stored and typed once on release', async () => {
    const worker = await heldWorker();
    const setup = await preparing({ existing: worker });

    expect(await setup.service.cancel(setup.sessionId, CALLER)).toEqual({ prepareForConversion: null });

    expect(setup.state.has(setup.sessionId)).toBe(false);
    const rows = await rowsOf(setup.sessionId);
    expect(rows).toHaveLength(2);
    const notice = rows[1]!.sourceId!;
    expect(worker.pty.writtenData.join('')).not.toContain(notice);
    answer(worker.pty);
    await until(async () => (await rowsOf(setup.sessionId)).length === 0);
    await settle();
    expect(worker.pty.writtenData.join('').split(notice)).toHaveLength(2);
  });
});
