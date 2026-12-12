import { describe, it, expect } from 'bun:test';
import {
  buildClaudeConfig,
  buildProfileBlock,
  findTurnRequest,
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
  const requests = [{ body: 'ONE' }, { body: 'TWO NEW' }, { body: 'ONE THREE' }];

  it('reports nothing when no single request has every wanted marker', () => {
    expect(findTurnRequest(requests, ['TWO', 'THREE'], [])).toEqual({ found: false });
  });

  it('reports a forbidden marker carried by a matching request, and only by a matching one', () => {
    expect(findTurnRequest(requests, ['TWO'], ['ONE'])).toEqual({ found: true, leaked: [] });
    expect(findTurnRequest(requests, ['THREE'], ['ONE'])).toEqual({ found: true, leaked: ['ONE'] });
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
      stub.stop();
    }
  });
});
