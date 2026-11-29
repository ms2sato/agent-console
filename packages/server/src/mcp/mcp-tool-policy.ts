/**
 * Per-caller MCP tool policy for the direct process-execution surface
 * (`run_process` / `write_process_response` / `kill_process` /
 * `list_processes`): Layer 1 of the sandbox & tool policy hardening work.
 *
 * Spec: docs/design/embedded-agent-worker.md § "Sandbox & tool policy
 * hardening (FF-2)".
 *
 * Why this is call-time rejection rather than the MCP SDK's own
 * `RegisteredTool.enable()` / `.disable()`: the installed
 * `@modelcontextprotocol/sdk` (1.30.0) keeps every registered tool's
 * `enabled` flag on the single, process-wide `McpServer._registeredTools`
 * map (`server/mcp.js`'s `registerTool()` / `setToolRequestHandlers()`).
 * There is exactly ONE `McpServer` instance for the whole process (shared by
 * every concurrent caller, terminal and embedded alike), so toggling
 * `enabled` per request would race: an embedded caller's request and a
 * terminal agent's request can be in flight at the same time, and whichever
 * toggled last would decide both. This module never touches `enabled`; it
 * evaluates the policy fresh on each call, keyed off the verified caller
 * identity threaded through `mcpCallerStorage` (see `mcp-auth.ts`).
 *
 * A tokenless caller (`caller === null` -- a terminal agent, or any caller
 * under `AUTH_MODE` off/warn presenting no bearer token) is entirely
 * unaffected by this policy, per the original design's "human-terminal-
 * worker default: current behavior". This policy only constrains a
 * VERIFIED embedded caller.
 *
 * "Verified" alone is not "embedded", though: in multi-user mode, a
 * TERMINAL-agent PTY worker with a `createdByUserId` is ALSO minted a
 * bearer token and presents it over `/mcp` (Phase 4 of MCP caller
 * identity -- `WorkerManager`'s PTY-activation mint path, see
 * `docs/glossary.md`'s "MCP Caller Token" entry). A non-null
 * `McpCallerIdentity` can therefore belong to either kind of worker, and
 * this policy must bind to the EMBEDDED-AGENT kind specifically, resolved
 * by looking up the caller's own worker (`caller.sessionId` /
 * `caller.workerId`) and checking its `type` -- never inferred from "a
 * token was presented" alone.
 */
import type { McpCallerIdentity } from './mcp-auth.js';

/**
 * The tool surface this policy restricts. Chosen as the set a prior exploit
 * run actually used, plus other tools whose execution reaches the host (a
 * scheduled condition-check script, a repository's hook commands) with no
 * caller-ownership check of their own -- not every tool an embedded caller
 * might abuse, which is a later layer of that same hardening work,
 * deliberately out of scope here.
 */
export const EMBEDDED_BLOCKED_TOOL_NAMES = [
  'run_process',
  'write_process_response',
  'kill_process',
  'list_processes',
  'create_conditional_wakeup',
  'update_repository',
] as const;

export type EmbeddedBlockedToolName = (typeof EMBEDDED_BLOCKED_TOOL_NAMES)[number];

/** Minimal structural shape this module needs from a resolved `Worker`. */
export interface EmbeddedToolPolicyWorker {
  id: string;
  type: string;
}

/** Minimal structural shape this module needs from a resolved `Session`. */
export interface EmbeddedToolPolicySession {
  type: 'worktree' | 'quick';
  repositoryId?: string;
  workers: EmbeddedToolPolicyWorker[];
}

/** Minimal structural shape this module needs from `SessionManager`. */
export interface EmbeddedToolPolicySessionManager {
  getSession(sessionId: string): EmbeddedToolPolicySession | undefined;
}

/** Minimal structural shape this module needs from a resolved `Repository`. */
export interface EmbeddedToolPolicyRepository {
  orchestratorSessionIds?: string[];
}

/** Minimal structural shape this module needs from `RepositoryManager`. */
export interface EmbeddedToolPolicyRepositoryManager {
  getRepository(repositoryId: string): EmbeddedToolPolicyRepository | undefined;
}

/**
 * True iff `caller`'s OWN worker (resolved from its own session by
 * `caller.workerId`) is an `embedded-agent` worker, OR that worker cannot
 * be resolved at all. False only for a RESOLVED, non-embedded worker (a
 * terminal/PTY agent worker that happens to carry a bearer token too,
 * multi-user Phase 4).
 *
 * The unresolvable case is deliberately FAIL-CLOSED, not fail-open: a
 * `/mcp` request resolves the caller identity, then (after awaiting
 * `connectingPromise` and reading the body) dispatches into the tool
 * handler, and the caller's own worker can be removed from its session in
 * that window (a delete/teardown racing the request). Treating an
 * unresolvable worker as "not embedded" would let a request from a
 * worker that is mid-teardown bypass this policy entirely for that one
 * in-flight call. Fail-closed accepts a narrow, harmless cost instead: an
 * in-flight TERMINAL-agent request whose own worker was deleted in that
 * same window is also refused by this policy -- refusing a request for a
 * worker that no longer exists is not a real regression. Same posture as
 * `mcp-auth.ts`'s "ownerless session... strict fail-closed" rule for
 * `checkCallerOwnsSession`.
 */
export function isEmbeddedAgentCaller(
  caller: McpCallerIdentity,
  sessionManager: EmbeddedToolPolicySessionManager,
): boolean {
  const session = sessionManager.getSession(caller.sessionId);
  const worker = session?.workers.find((w) => w.id === caller.workerId);
  if (!worker) {
    return true;
  }
  return worker.type === 'embedded-agent';
}

/**
 * True iff `caller`'s OWN session is a `worktree` session whose
 * repository's designated-Orchestrator set (`orchestratorSessionIds`,
 * managed by `set_orchestrator_session` / `clear_orchestrator_session`)
 * includes `caller.sessionId`. Same accessor `authorizePauseResumeCall`
 * already uses in `mcp-server.ts`:
 * `repositoryManager.getRepository(targetInfo.repositoryId)?.orchestratorSessionIds ?? []`.
 */
export function isCallerDesignatedOrchestrator(
  caller: McpCallerIdentity,
  sessionManager: EmbeddedToolPolicySessionManager,
  repositoryManager: EmbeddedToolPolicyRepositoryManager,
): boolean {
  const session = sessionManager.getSession(caller.sessionId);
  if (!session || session.type !== 'worktree' || !session.repositoryId) {
    return false;
  }
  const orchestratorSessionIds = repositoryManager.getRepository(session.repositoryId)?.orchestratorSessionIds ?? [];
  return orchestratorSessionIds.includes(caller.sessionId);
}

/**
 * Call-time policy check for the blocked tools above. This IS the
 * security boundary; `filterToolsListResponseForCaller`
 * below is UX only and must never be relied on for enforcement.
 *
 * Returns `null` when the call is allowed, or an error result to return
 * immediately otherwise.
 */
export function checkEmbeddedToolPolicy(
  caller: McpCallerIdentity | null,
  toolName: string,
  sessionManager: EmbeddedToolPolicySessionManager,
  repositoryManager: EmbeddedToolPolicyRepositoryManager,
): { error: string } | null {
  if (!caller) {
    return null;
  }
  if (!(EMBEDDED_BLOCKED_TOOL_NAMES as readonly string[]).includes(toolName)) {
    return null;
  }
  if (!isEmbeddedAgentCaller(caller, sessionManager)) {
    // A verified but non-embedded caller (a terminal-agent PTY worker's
    // multi-user bearer token) is unaffected by this policy.
    return null;
  }
  if (isCallerDesignatedOrchestrator(caller, sessionManager, repositoryManager)) {
    return null;
  }
  return {
    error: `embedded callers may not call \`${toolName}\` unless designated as this repository's Orchestrator`,
  };
}

/**
 * Remove the blocked-tool entries from one JSON-RPC response entry's
 * `result.tools`, if present. Any entry shape without an array at
 * `result.tools` (an error response, a non-`tools/list` result, a batch
 * member answering a different method) is returned unchanged.
 */
function filterToolsListEntry(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object') return entry;
  const result = (entry as { result?: unknown }).result;
  if (result === null || typeof result !== 'object') return entry;
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return entry;

  return {
    ...entry,
    result: {
      ...result,
      tools: (tools as Array<{ name?: unknown }>).filter(
        (tool) => !(EMBEDDED_BLOCKED_TOOL_NAMES as readonly string[]).includes(String(tool?.name)),
      ),
    },
  };
}

/**
 * UX-layer list-time filter: removes the blocked
 * tool entries from a `/mcp` response's `tools/list` result, for a verified
 * EMBEDDED-AGENT caller that is not its repository's designated
 * Orchestrator. Exempt callers (tokenless, a verified terminal-agent
 * worker, or a designated-Orchestrator embedded caller) get the response
 * back unchanged, without reading its body at all.
 *
 * This is NOT the security boundary -- `checkEmbeddedToolPolicy` is. A tool
 * omitted here but reachable via `tools/call` would still be refused by the
 * call-time check; this function only improves what the caller SEES.
 *
 * `@hono/mcp`'s `StreamableHTTPTransport`, constructed with
 * `enableJsonResponse: true` (as `mcp-server.ts` does), always resolves a
 * POST response -- including `tools/list` -- as a single buffered JSON
 * `Response` (never a stream for this config), which is what makes
 * response-body interception here clean: no SDK internals, no per-tool
 * wiring, no reliance on `McpServer`'s private `_registeredTools`.
 */
export async function filterToolsListResponseForCaller(
  res: Response,
  caller: McpCallerIdentity | null,
  sessionManager: EmbeddedToolPolicySessionManager,
  repositoryManager: EmbeddedToolPolicyRepositoryManager,
): Promise<Response> {
  if (
    !caller ||
    !isEmbeddedAgentCaller(caller, sessionManager) ||
    isCallerDesignatedOrchestrator(caller, sessionManager, repositoryManager)
  ) {
    return res;
  }

  const contentType = res.headers.get('content-type');
  if (!contentType || !contentType.includes('application/json')) {
    return res;
  }

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Defensive: should not happen in practice for an `application/json`
    // response from this transport. Reconstruct the response unchanged
    // rather than dropping the body.
    return new Response(text, { status: res.status, headers: res.headers });
  }

  const filtered = Array.isArray(parsed) ? parsed.map(filterToolsListEntry) : filterToolsListEntry(parsed);

  const headers = new Headers(res.headers);
  // The body length changed; let the runtime recompute Content-Length.
  headers.delete('content-length');
  return new Response(JSON.stringify(filtered), { status: res.status, headers });
}
