/**
 * Shared library for a smoke that drives a real `claude` CLI without a model:
 * an in-process stand-in for the Anthropic Messages API that answers each
 * request with a text or a tool call and keeps each request body, so a smoke can assert
 * on what the CLI actually sent (its conversation history included).
 *
 * The CLI is pointed at it with `ANTHROPIC_BASE_URL` and a made-up
 * `ANTHROPIC_API_KEY`. Nothing is billed and no credential is involved.
 *
 * NOT an entry point: it has no `main()`, importing it starts nothing, and
 * running it directly does nothing.
 */

export const STUB_REPLY = 'STUB-REPLY';

export interface StubRequest {
  path: string;
  body: string;
}

export interface StubAnthropicApi {
  baseUrl: string;
  /** Every request received so far, oldest first. */
  requests: StubRequest[];
  /** Resolves once the server has closed. */
  stop: () => Promise<void>;
}

export interface StubToolUse {
  name: string;
  input: unknown;
}

function reply(model: string, stream: boolean, content: string | StubToolUse): Response {
  const message = {
    id: 'msg_stub',
    type: 'message',
    role: 'assistant',
    model,
    content: [] as unknown[],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  // Unique ids: a resumed conversation carries the earlier tool calls.
  const block =
    typeof content === 'string'
      ? { type: 'text', text: content }
      : { type: 'tool_use', id: `toolu_${crypto.randomUUID()}`, name: content.name, input: content.input };
  const stopReason = typeof content === 'string' ? 'end_turn' : 'tool_use';
  if (!stream) {
    return Response.json({ ...message, content: [block], stop_reason: stopReason });
  }
  const events: Array<[string, unknown]> = [
    ['message_start', { type: 'message_start', message }],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: typeof content === 'string' ? { ...block, text: '' } : { ...block, input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta:
          typeof content === 'string'
            ? { type: 'text_delta', text: content }
            : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

export interface StubAnthropicApiOptions {
  /** How long to hold the reply to a Messages request, by its body. */
  replyDelayMs?: (body: string) => number;
  /** The reply to a Messages request, by its body. `STUB_REPLY` when absent or `undefined`. */
  replyText?: (body: string) => string | undefined;
  /** A tool call to reply with instead of a text, by the request body. */
  replyToolUse?: (body: string) => StubToolUse | undefined;
}

/** Listens on loopback on a free port. */
export function startStubAnthropicApi(options: StubAnthropicApiOptions = {}): StubAnthropicApi {
  const requests: StubRequest[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.text();
      requests.push({ path, body });
      if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 1 });
      if (!path.endsWith('/v1/messages')) return Response.json({}, { status: 404 });
      const parsed = JSON.parse(body) as { model: string; stream?: boolean };
      const delayMs = options.replyDelayMs?.(body) ?? 0;
      if (delayMs > 0) await Bun.sleep(delayMs);
      const content = options.replyToolUse?.(body) ?? options.replyText?.(body) ?? STUB_REPLY;
      return reply(parsed.model, parsed.stream === true, content);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}
