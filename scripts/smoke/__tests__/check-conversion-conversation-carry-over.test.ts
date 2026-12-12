import { describe, it, expect } from 'bun:test';
import {
  buildClaudeConfig,
  buildProfileBlock,
  checkFirstRequest,
  createCleanupSteps,
  createTeardownGate,
  findTurnRequest,
  fixtureRefusal,
} from '../check-conversion-conversation-carry-over.js';
import { STUB_REPLY, startStubAnthropicApi } from '../stub-anthropic-api.js';

describe('the CLI setup the carry-over smoke writes', () => {
  it('approves the stub key by its tail and trusts each folder', () => {
    const config = JSON.parse(buildClaudeConfig('sk-ant-0123456789-abcdefghij-KLMNOPQRST', ['/a', '/b']));

    expect(config.hasCompletedOnboarding).toBe(true);
    expect(config.customApiKeyResponses.approved).toEqual(['abcdefghij-KLMNOPQRST'.slice(-20)]);
    expect(config.projects).toEqual({ '/a': { hasTrustDialogAccepted: true }, '/b': { hasTrustDialogAccepted: true } });
  });

  it('puts the pinned CLI first on PATH and points it at the stub, in a shell', () => {
    const block = buildProfileBlock('http://127.0.0.1:1', 'sk-x', "/opt/it's");

    const result = Bun.spawnSync(['sh', '-c', `${block}\nprintf '%s|%s|%s' "$PATH" "$ANTHROPIC_BASE_URL" "$DISABLE_AUTOUPDATER"`], {
      env: { PATH: '/usr/bin' },
    });

    expect(result.stdout.toString()).toBe("/opt/it's:/usr/bin|http://127.0.0.1:1|1");
  });
});

describe('findTurnRequest', () => {
  const message = (body: string, path = '/v1/messages') => ({ path, body });
  const requests = [message('ONE'), message('TWO NEW'), message('ONE THREE')];

  it('reports nothing when no single request has every wanted marker', () => {
    expect(findTurnRequest(requests, ['TWO', 'THREE'], [])).toEqual({ found: false });
  });

  it('reports a forbidden marker carried by a matching request, and only by a matching one', () => {
    expect(findTurnRequest(requests, ['TWO'], ['ONE'])).toEqual({ found: true, leaked: [] });
    expect(findTurnRequest(requests, ['THREE'], ['ONE'])).toEqual({ found: true, leaked: ['ONE'] });
  });
});

describe('findTurnRequest and other endpoints', () => {
  it('looks at Messages requests only', () => {
    const requests = [
      { path: '/v1/messages/count_tokens', body: 'ONE TWO' },
      { path: '/v1/unknown', body: 'ONE' },
      { path: '/v1/messages', body: 'TWO' },
    ];

    expect(findTurnRequest(requests, ['ONE'], [])).toEqual({ found: false });
    expect(findTurnRequest(requests, ['TWO'], ['ONE'])).toEqual({ found: true, leaked: [] });
  });
});

describe('checkFirstRequest', () => {
  const message = (body: string, path = '/v1/messages') => ({ path, body });
  const check = (requests: ReadonlyArray<{ path: string; body: string }>) =>
    checkFirstRequest(requests, 'DIGEST', ['AFTER'], ['BEFORE']);

  it('judges the first request with the marker, not a later one that has the history', () => {
    expect(check([message('DIGEST'), message('DIGEST AFTER')])).toEqual({ found: true, missing: ['AFTER'], leaked: [] });
    expect(check([message('DIGEST AFTER BEFORE'), message('DIGEST AFTER')])).toEqual({
      found: true,
      missing: [],
      leaked: ['BEFORE'],
    });
  });

  it('passes over requests without the marker and other endpoints', () => {
    const requests = [message('AFTER'), message('DIGEST', '/v1/messages/count_tokens'), message('DIGEST AFTER')];

    expect(check(requests)).toEqual({ found: true, missing: [], leaked: [] });
    expect(check([message('AFTER')])).toEqual({ found: false });
  });
});

describe('createCleanupSteps', () => {
  const result = (overrides: Partial<{ exitCode: number; timedOut: boolean; stderr: string }> = {}) => ({
    exitCode: 0,
    timedOut: false,
    stderr: '',
    ...overrides,
  });

  it('records a step that exits non-zero, times out or throws, and runs the ones after it', async () => {
    const steps = createCleanupSteps(() => {});
    const ran: string[] = [];
    const step = (name: string, outcome: () => Promise<unknown>) =>
      steps.run(name, async () => {
        ran.push(name);
        return (await outcome()) as ReturnType<typeof result>;
      });

    await step('exit', async () => result({ exitCode: 1, stderr: 'rm: cannot remove\n' }));
    await step('timeout', async () => result({ exitCode: 137, timedOut: true }));
    await step('throw', async () => {
      throw new Error('no such user');
    });
    await step('last', async () => result());

    expect(ran).toEqual(['exit', 'timeout', 'throw', 'last']);
    expect(steps.failed).toEqual([
      'exit: exit code 1: rm: cannot remove',
      'timeout: timed out',
      'throw: no such user',
    ]);
  });

  it('records nothing for steps that succeed, whatever they print', async () => {
    const steps = createCleanupSteps(() => {});

    await steps.run('noisy', async () => result({ stderr: 'a warning from the login shell\n' }));
    await steps.run('silent', async () => {});

    expect(steps.failed).toEqual([]);
  });
});

describe('fixtureRefusal', () => {
  const file = { uid: 0, mode: 0o100644, text: 'alice\nbob\nshared1\n' };

  it('allows only accounts the root-written file lists', () => {
    expect(fixtureRefusal(file, ['alice', 'shared1'])).toBeNull();
    expect(fixtureRefusal(file, ['alice', 'ms2sato'])).toContain("'ms2sato' is not a disposable account");
    expect(fixtureRefusal(file, ['ali'])).not.toBeNull();
  });

  it('refuses when the file is missing, or someone other than root could have written it', () => {
    expect(fixtureRefusal(null, ['alice'])).toContain('there is no');
    expect(fixtureRefusal({ ...file, uid: 1000 }, ['alice'])).toContain('only root');
    expect(fixtureRefusal({ ...file, mode: 0o100664 }, ['alice'])).toContain('only root');
  });
});

describe('createTeardownGate', () => {
  it('waits for what is under way and starts nothing afterwards', async () => {
    const gate = createTeardownGate();
    const order: string[] = [];
    let finish!: () => void;
    const step = gate.run(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      order.push('write finished');
    });

    const closed = gate.close().then(() => order.push('restore'));
    let started = false;
    const late = gate.run(async () => {
      started = true;
    });
    await expect(late).rejects.toThrow('torn down');
    await Bun.sleep(5);
    expect(order).toEqual([]);

    finish();
    await Promise.all([step, closed]);
    expect(order).toEqual(['write finished', 'restore']);
    expect(started).toBe(false);
  });

  it('closes even when a step under way fails', async () => {
    const gate = createTeardownGate();
    const step = gate.run(() => Promise.reject(new Error('boom')));

    await gate.close();

    await expect(step).rejects.toThrow('boom');
    expect(gate.isClosed()).toBe(true);
  });
});

describe('the stub Anthropic API', () => {
  it('answers a streaming and a plain message request with the same text, and keeps the bodies', async () => {
    const stub = startStubAnthropicApi();
    try {
      const post = (path: string, body: unknown) =>
        fetch(`${stub.baseUrl}${path}`, { method: 'POST', body: JSON.stringify(body) });

      const streamed = await (await post('/v1/messages', { model: 'm', stream: true })).text();
      const plain = (await (await post('/v1/messages?beta=true', { model: 'm' })).json()) as { content: unknown };
      const other = await post('/v1/unknown', {});

      expect(streamed).toContain('event: message_stop');
      expect(streamed).toContain(STUB_REPLY);
      expect(plain.content).toEqual([{ type: 'text', text: STUB_REPLY }]);
      expect(other.status).toBe(404);
      expect(stub.requests.map((r) => r.path)).toEqual(['/v1/messages', '/v1/messages', '/v1/unknown']);
      expect(stub.requests[0].body).toContain('"stream":true');
    } finally {
      await stub.stop();
    }
  });
});
