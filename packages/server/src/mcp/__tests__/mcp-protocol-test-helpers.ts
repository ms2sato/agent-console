/**
 * Shared MCP JSON-RPC session helpers, extracted for
 * delegate-embedded-agent-activation.test.ts (Issue #1260 PR-1) from the
 * pattern already inlined in mcp-server.test.ts, to avoid a second inline
 * copy of the same boilerplate in this new file.
 */
import type { Hono } from 'hono';
import type { McpDependencies } from '../mcp-server.js';

/**
 * Default `resolveEmbeddedAgentSandboxConfigFn` for any `createMcpApp(...)`
 * test fixture that does not need to control the Bash-permission / OS-level
 * sandbox resolution itself (Issue #2370). Since #2370, `run_process`'s
 * handler calls this resolver for ANY call targeting a never-activated
 * embedded-agent-type worker with no cached `EmbeddedAgentSandboxResolution`
 * -- not just tests that care about `bashRules`/`sandboxConfig` -- whereas
 * before #2370 the null-cache path never called it at all. The REAL
 * `resolveEmbeddedAgentSandboxConfig` unconditionally resolves the given
 * username's home directory via a real OS `lookupOsUser` lookup
 * (`embedded-agent-sandbox-config.ts`'s `resolveHomeDir`), which throws for
 * any fixture username that is not a real OS account -- which every
 * `createMcpApp` test fixture's synthetic per-test username is. In
 * production this never fires: a session's `createdBy` username either
 * falls back to the real OS user (same-user, no elevation) or is a real OS
 * account under multi-user mode. This stub mirrors #2370's own "settings
 * genuinely absent -> resolves successfully to empty rules" semantics, so a
 * fixture that threads it as its `createMcpApp(...)` default never trips
 * the real resolver's OS-lookup requirement.
 */
export const DEFAULT_RESOLVE_EMBEDDED_SANDBOX_CONFIG: McpDependencies['resolveEmbeddedAgentSandboxConfigFn'] =
  async () => ({
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  });

/** The parsed JSON-RPC body of an `initialize` response. */
export interface McpInitializeResult {
  protocolVersion?: string;
  capabilities?: unknown;
  serverInfo?: { name: string; version: string };
  instructions?: string;
}

/**
 * Initialize MCP session by sending the initialize request and
 * notifications/initialized. Returns the Mcp-Session-Id header value.
 */
export async function initializeMcp(app: Hono, extraHeaders?: Record<string, string>): Promise<string> {
  const { sessionId } = await initializeMcpWithResult(app, extraHeaders);
  return sessionId;
}

/**
 * Same handshake as `initializeMcp`, but also returns the FULL parsed
 * `initialize` result body (e.g. `instructions`, `serverInfo`), not just the
 * session id. Added for Issue #2318 (server `instructions`); `initializeMcp`
 * above is kept as-is so its existing call sites are unaffected.
 */
export async function initializeMcpWithResult(
  app: Hono,
  extraHeaders?: Record<string, string>,
): Promise<{ sessionId: string; result: McpInitializeResult }> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
      id: 1,
    }),
  });

  const sessionId = res.headers.get('mcp-session-id') ?? '';
  const body = (await res.json()) as { result?: McpInitializeResult };

  await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  });

  return { sessionId, result: body.result ?? {} };
}

/** A single tool entry as returned by `tools/list`. */
export interface McpToolListEntry {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

/** Call `tools/list` and return the parsed `result.tools` array. */
export async function listTools(app: Hono, sessionId: string, id: number = 2): Promise<McpToolListEntry[]> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id }),
  });
  const body = (await res.json()) as { result?: { tools?: McpToolListEntry[] } };
  return body.result?.tools ?? [];
}

/** Call an MCP tool and return the parsed JSON-RPC response. */
export async function callTool(
  app: Hono,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id: number = 2,
  extraHeaders?: Record<string, string>,
): Promise<{ result?: { content: Array<{ type: string; text: string }>; isError?: boolean }; error?: unknown }> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: args },
      id,
    }),
  });

  return (await res.json()) as {
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
    error?: unknown;
  };
}

/** Extract the parsed text content from a tool call result. */
export function parseToolResult(response: Awaited<ReturnType<typeof callTool>>): unknown {
  const text = response.result?.content?.[0]?.text;
  if (!text) return undefined;
  return JSON.parse(text);
}
