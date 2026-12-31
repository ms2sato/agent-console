/**
 * Which `result` ends the pending turn when a background task's results share
 * the stream with it. Message orders follow what a real CLI (2.1.358) sent
 * against a stub API; only their shapes are kept.
 */

import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type { EmbeddedAgentEvent, EmbeddedAgentServerOnlyEvent } from '@agent-console/shared';
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { SdkEngine, type SdkEngineDeps } from '../sdk-engine.js';
import * as attachmentContent from '../attachment-content.js';

/** Long enough that a timer never fires between two fed messages. */
const SILENCE_MS = 200;
const pastSilence = () => Bun.sleep(SILENCE_MS * 2);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const NO_END =
  'turn-error:The agent sent no end for this turn. If its answer is not shown above, send the message again.';
const CANCELED = 'turn-error:turn canceled';

const asMessage = (value: Record<string, unknown>): SDKMessage => value as unknown as SDKMessage;

const init = () =>
  asMessage({
    type: 'system',
    subtype: 'init',
    apiKeySource: 'user',
    claude_code_version: '2.1.358',
    session_id: 's',
    tools: [],
    mcp_servers: [],
  });
const taskNotification = () => asMessage({ type: 'system', subtype: 'task_notification', status: 'stopped' });
const delta = (text: string) =>
  asMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const stop = () => asMessage({ type: 'stream_event', event: { type: 'message_stop' } });

function result(fields: Record<string, unknown> = {}): SDKMessage {
  return asMessage({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: '', ...fields });
}
const TASK = { origin: { kind: 'task-notification' } };
const failed = (fields: Record<string, unknown> = {}) =>
  result({ subtype: 'error_during_execution', is_error: true, errors: ['MARK'], ...fields });

const engines: SdkEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
});

/** An engine over a hand-fed message stream. `timeline` interleaves what was
 * fed (`> name`), what was emitted and when each turn's promise resolved. */
function harness(
  deps: Partial<SdkEngineDeps> = {},
  getContextUsage: () => Promise<unknown> = async () => ({ totalTokens: 1000 }),
) {
  const timeline: string[] = [];
  const pushed: SDKUserMessage[] = [];
  const queued: SDKMessage[] = [];
  let waiter: ((message: SDKMessage) => void) | null = null;

  const queryFn = ((params: { prompt: AsyncIterable<SDKUserMessage> }) => {
    void (async () => {
      for await (const message of params.prompt) pushed.push(message);
    })();
    const stream = (async function* (): AsyncGenerator<SDKMessage, void> {
      for (;;) {
        yield queued.shift() ?? (await new Promise<SDKMessage>((resolve) => (waiter = resolve)));
      }
    })();
    return Object.assign(stream, {
      interrupt: async () => undefined,
      close: () => {},
      accountInfo: async () => ({}),
      getContextUsage,
    }) as unknown as Query;
  }) as unknown as SdkEngineDeps['queryFn'];

  const emit = (event: EmbeddedAgentEvent | EmbeddedAgentServerOnlyEvent) => {
    if (event.type === 'state') timeline.push(`state:${event.state}`);
    else if (event.type === 'assistant-message') timeline.push(`assistant:${event.text}`);
    else if (event.type === 'turn-error') timeline.push(`turn-error:${event.message}`);
  };

  const engine = new SdkEngine({
    cwd: '/tmp/work',
    claudeCodePath: '/opt/test/claude',
    model: 'claude-sonnet-5',
    mcp: { baseUrl: 'http://mcp.local', token: 'tok' },
    emit,
    autoCompaction: false,
    disableClaudeAiConnectors: false,
    ruleActivator: { matchScopedRules: () => [], activate: async () => null },
    discoveredProjectMcpServers: new Map(),
    initialAllowedProjectMcpServers: [],
    expectedMcpServerNames: { userLocal: new Set(), unavailable: false },
    agents: {},
    bashRules: { deny: [], ask: [], allow: [] },
    queryFn,
    ...deps,
  });
  engines.push(engine);

  return {
    engine,
    timeline,
    pushed,
    uuid: (index: number) => pushed[index]?.uuid,
    async send(id: string) {
      void engine.runTurn(id, id).then(() => timeline.push(`settled:${id}`));
      await flush();
    },
    async feed(name: string, message: SDKMessage) {
      timeline.push(`> ${name}`);
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(message);
      } else {
        queued.push(message);
      }
      await flush();
    },
  };
}

const settled = (id: string) => ['state:idle', `settled:${id}`];

const IMAGE = [{ path: '/nonexistent/a.png', mimeType: 'image/png' }];

/** Holds every attachment resolution; `release()` lets the latest one go. */
function holdAttachments() {
  let release = () => {};
  const spy = spyOn(attachmentContent, 'resolveImageAttachments').mockImplementation(
    () => new Promise((resolve) => (release = () => resolve([]))),
  );
  return { release: () => release(), restore: () => spy.mockRestore() };
}

describe('SdkEngine — the uuid of every pushed message', () => {
  it('gives the plain turn and the injected /compact a fresh uuid each, never the turn id', async () => {
    const h = harness();
    await h.send('t1');
    h.engine.reserveCompaction();
    await h.feed('own', result({ user_message_uuid: h.uuid(0) }));

    expect(h.pushed).toHaveLength(2);
    expect(h.uuid(0)).toBeString();
    expect(h.uuid(1)).toBeString();
    expect(h.uuid(1)).not.toBe(h.uuid(0));
    expect(h.uuid(0)).not.toBe('t1');
  });

  it('gives a turn with attachments a uuid', async () => {
    const h = harness();
    void h.engine.runTurn('t1', 'see', IMAGE);
    for (let i = 0; i < 100 && h.pushed.length === 0; i++) await Bun.sleep(5);

    expect(h.uuid(0)).toBeString();
  });
});

describe('SdkEngine — recorded result orders', () => {
  it('resume with one stopped task: the turn ends on its own result', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('notification', taskNotification());
    await h.feed('init', init());
    await h.feed('task-result', result({ ...TASK, num_turns: 0 }));
    await h.feed('init', init());
    await h.feed('delta', delta('ANSWER'));
    await h.feed('stop', stop());
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> notification',
      '> init',
      '> task-result',
      '> init',
      '> delta',
      '> stop',
      'assistant:ANSWER',
      '> own-result',
      ...settled('t1'),
    ]);
  });

  it('resume with two stopped tasks: two notifications, one empty result', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('notification-1', taskNotification());
    await h.feed('notification-2', taskNotification());
    await h.feed('init', init());
    await h.feed('task-result', result({ ...TASK, num_turns: 0 }));
    await h.feed('init', init());
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> notification-1',
      '> notification-2',
      '> init',
      '> task-result',
      '> init',
      '> own-result',
      ...settled('t1'),
    ]);
  });

  it('control with no task: one result, one end', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('init', init());
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual(['state:active', '> init', '> own-result', ...settled('t1')]);
  });

  it('a message sent while the task reply is being written (4c)', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('delta', delta('REPLY'));
    await h.feed('stop', stop());
    await h.feed('task-result', result(TASK));
    await h.feed('init', init());
    await h.feed('delta', delta('ANSWER'));
    await h.feed('stop', stop());
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> delta',
      '> stop',
      'assistant:REPLY',
      '> task-result',
      '> init',
      '> delta',
      '> stop',
      'assistant:ANSWER',
      '> own-result',
      ...settled('t1'),
    ]);
  });

  it('a folded result with the task origin and our uuid (4d) ends the turn', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('folded-result', result({ ...TASK, user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual(['state:active', '> folded-result', ...settled('t1')]);
  });

  it('two task results before ours', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('task-result-1', result(TASK));
    await h.feed('task-result-2', result(TASK));
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> task-result-1',
      '> task-result-2',
      '> own-result',
      ...settled('t1'),
    ]);
  });

  it('a failed task result is ignored without a turn-error', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('failed-task-result', failed(TASK));
    await h.feed('api-error-task-result', result({ ...TASK, is_error: true }));
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> failed-task-result',
      '> api-error-task-result',
      '> own-result',
      ...settled('t1'),
    ]);
  });

  it('our own error result, with no origin, ends the turn with its turn-error', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('own-error', failed());

    expect(h.timeline).toEqual([
      'state:active',
      '> own-error',
      'turn-error:The turn ended in an error. See the server log for details.',
      ...settled('t1'),
    ]);
  });

  it('with no origin and no uuid on any result (old CLI), the first result ends the turn', async () => {
    const h = harness();
    await h.send('t1');
    await h.feed('result', result());

    expect(h.timeline).toEqual(['state:active', '> result', ...settled('t1')]);
  });

  it('a task result, or a foreign uuid, with no pending turn behaves as any result', async () => {
    const h = harness();
    await h.feed('task-result', result(TASK));
    await h.feed('foreign-result', result({ user_message_uuid: 'other' }));

    expect(h.timeline).toEqual(['> task-result', 'state:idle', '> foreign-result', 'state:idle']);
  });

  it('a task result between a turn and its injected /compact result', async () => {
    const h = harness();
    await h.send('t1');
    h.engine.reserveCompaction();
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));
    await h.feed('task-result', result(TASK));
    await h.feed('compact-result', result({ user_message_uuid: h.uuid(1) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> own-result',
      '> task-result',
      '> compact-result',
      ...settled('t1'),
    ]);
  });

  it("after /compact is injected, the original message's uuid still counts as the turn's", async () => {
    const h = harness();
    await h.send('t1');
    h.engine.reserveCompaction();
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));
    await h.feed('original-again', result({ user_message_uuid: h.uuid(0) }));

    expect(h.timeline).toEqual(['state:active', '> own-result', '> original-again', ...settled('t1')]);
  });
});

describe('SdkEngine — cancel and another result', () => {
  it('the next result after cancel() ends the turn even with the task origin, and the flag does not leak', async () => {
    const h = harness();
    await h.send('t1');
    h.engine.cancel();
    await h.feed('canceled-task-reply', failed({ ...TASK, terminal_reason: 'aborted_streaming' }));
    await h.send('t2');
    await h.feed('task-result', result(TASK));
    await h.feed('own-result', result({ user_message_uuid: h.uuid(1) }));

    expect(h.timeline).toEqual([
      'state:active',
      '> canceled-task-reply',
      'turn-error:turn canceled',
      ...settled('t1'),
      'state:active',
      '> task-result',
      '> own-result',
      ...settled('t2'),
    ]);
  });

  it('judges a result as it arrives: a cancel() during its usage poll does not claim it', async () => {
    let release = () => {};
    const poll = new Promise<unknown>((resolve) => (release = () => resolve({ totalTokens: 1000 })));
    const h = harness({}, () => poll);
    await h.send('t1');
    await h.feed('task-result', result(TASK));
    h.engine.cancel();
    release();
    await flush();

    expect(h.timeline).toEqual(['state:active', '> task-result']);
  });

  async function cancelThenSendAtOnce() {
    const h = harness({ silenceTimeoutMs: SILENCE_MS });
    await h.send('t1');
    h.engine.cancel();
    await h.feed('canceled-task-reply', failed(TASK));
    await h.send('t2');
    return h;
  }

  it("ignores the canceled message's result when the next message was sent at once", async () => {
    const h = await cancelThenSendAtOnce();
    await h.feed('canceled-message-result', result({ user_message_uuid: h.uuid(0) }));
    await h.feed('own-result', result({ user_message_uuid: h.uuid(1) }));

    expect(h.timeline.slice(h.timeline.indexOf('settled:t1') + 1)).toEqual([
      'state:active',
      '> canceled-message-result',
      '> own-result',
      ...settled('t2'),
    ]);
  });

  it('ignores it after a second cancel too: the turn ends on its own result', async () => {
    const h = await cancelThenSendAtOnce();
    h.engine.cancel();
    await h.feed('canceled-message-result', result({ user_message_uuid: h.uuid(0) }));
    await h.feed('own-result', result({ user_message_uuid: h.uuid(1) }));

    expect(h.timeline.slice(h.timeline.indexOf('settled:t1') + 1)).toEqual([
      'state:active',
      '> canceled-message-result',
      '> own-result',
      ...settled('t2'),
    ]);
  });

  it('after a second cancel with no result of its own, the timer ends the turn', async () => {
    const h = await cancelThenSendAtOnce();
    h.engine.cancel();
    await h.feed('canceled-message-result', result({ user_message_uuid: h.uuid(0) }));
    await pastSilence();

    expect(h.timeline.slice(h.timeline.indexOf('settled:t1') + 1)).toEqual([
      'state:active',
      '> canceled-message-result',
      CANCELED,
      ...settled('t2'),
    ]);
  });
});

describe('SdkEngine — the silence timer after an ignored result', () => {
  async function ignored() {
    const h = harness({ silenceTimeoutMs: SILENCE_MS });
    await h.send('t1');
    await h.feed('task-result', result(TASK));
    return h;
  }

  it('fires: turn-error, idle, settled', async () => {
    const h = await ignored();
    await pastSilence();

    expect(h.timeline).toEqual(['state:active', '> task-result', NO_END, ...settled('t1')]);
  });

  it('is canceled by any later message and not re-armed', async () => {
    const h = await ignored();
    await h.feed('init', init());
    await pastSilence();

    expect(h.timeline).toEqual(['state:active', '> task-result', '> init']);
  });

  it("stays armed through cancel(), and then reports 'turn canceled'", async () => {
    const h = await ignored();
    h.engine.cancel();
    await pastSilence();

    expect(h.timeline).toEqual(['state:active', '> task-result', CANCELED, ...settled('t1')]);
  });

  it.each([
    ['before the next turn is sent', false],
    ['after the next turn is sent', true],
  ])('sends nothing for a turn it ended while its attachments resolved, %s', async (_when, nextSentFirst) => {
    const attachments = holdAttachments();
    try {
      const h = harness({ silenceTimeoutMs: SILENCE_MS });
      void h.engine.runTurn('t1', 't1', IMAGE);
      await h.feed('task-result', result(TASK));
      await pastSilence();
      if (nextSentFirst) await h.send('t2');
      attachments.release();
      await flush();
      if (!nextSentFirst) await h.send('t2');

      expect(h.pushed.map((m) => m.message.content)).toEqual(['t2']);
    } finally {
      attachments.restore();
    }
  });

  it('never fires after the turn settled', async () => {
    const h = await ignored();
    await h.feed('own-result', result({ user_message_uuid: h.uuid(0) }));
    await pastSilence();

    expect(h.timeline).toEqual(['state:active', '> task-result', '> own-result', ...settled('t1')]);
  });

  it('never fires after cancel() settled the turn without any message', async () => {
    const attachments = holdAttachments();
    try {
      const h = harness({ silenceTimeoutMs: SILENCE_MS });
      void h.engine.runTurn('t1', 't1', IMAGE).then(() => h.timeline.push('settled:t1'));
      await h.feed('task-result', result(TASK));
      h.engine.cancel();
      attachments.release();
      await pastSilence();

      expect(h.timeline).toEqual(['state:active', '> task-result', CANCELED, ...settled('t1')]);
      expect(h.pushed).toHaveLength(0);
    } finally {
      attachments.restore();
    }
  });

  it.each([
    ['with nothing after it', false],
    ['while the next turn resolves its attachments', true],
  ])("is not armed for a turn that ended during the ignored result's usage poll, %s", async (_when, nextTurn) => {
    const attachments = holdAttachments();
    let releasePoll = () => {};
    const poll = new Promise<unknown>((resolve) => (releasePoll = () => resolve({ totalTokens: 1000 })));
    try {
      const h = harness({ silenceTimeoutMs: SILENCE_MS }, () => poll);
      const send = (id: string) =>
        void h.engine.runTurn(id, id, IMAGE).then(() => h.timeline.push(`settled:${id}`));
      send('t1');
      await h.feed('task-result', result(TASK));
      h.engine.cancel();
      attachments.release();
      await flush();
      if (nextTurn) send('t2');
      releasePoll();
      await pastSilence();

      expect(h.timeline).toEqual([
        'state:active',
        '> task-result',
        CANCELED,
        ...settled('t1'),
        ...(nextTurn ? ['state:active'] : []),
      ]);
      if (nextTurn) {
        attachments.release();
        await flush();
        expect(h.pushed).toHaveLength(1);
      }
    } finally {
      attachments.restore();
    }
  });

  it('never fires after the engine is closed', async () => {
    const h = await ignored();
    h.engine.dispose();
    await pastSilence();

    expect(h.timeline).toEqual(['state:active', '> task-result']);
  });

  it('waits 30 s by default', async () => {
    const h = harness();
    await h.send('t1');
    const timers = spyOn(globalThis, 'setTimeout');
    try {
      await h.feed('task-result', result(TASK));
      expect(timers.mock.calls.map((call) => call[1])).toContain(30_000);
    } finally {
      timers.mockRestore();
    }
  });
});
