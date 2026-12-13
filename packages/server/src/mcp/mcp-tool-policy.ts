/**
 * Caller-identity resolution helpers shared by the MCP tool layer and the
 * conditional-wakeup gateway.
 *
 * History: this module originally also carried a call-time block
 * (`checkEmbeddedToolPolicy`) and a `tools/list` UX filter
 * (`filterToolsListResponseForCaller`) that refused `run_process` /
 * `write_process_response` / `kill_process` / `list_processes` /
 * `create_conditional_wakeup` / `update_repository` for every non-Orchestrator
 * embedded caller (#2324, Layer 1 of the sandbox & tool policy hardening
 * work). The owner's final-state decision for the Layer 2 sandbox work
 * (2026-12-04; see `docs/design/embedded-agent-os-sandbox.md`'s
 * "Final-state principle" section) removed that block and its
 * designated-Orchestrator exemption: being the Orchestrator is a job role,
 * not an access boundary, and no tool is blocked because the sandbox is
 * off. Sandbox ON runs execution inside the sandbox; sandbox OFF is
 * permission-checked the same way Claude Code's own `Bash` tool is (see
 * `run_process`'s `bashRules` construction in `mcp-server.ts`).
 * `checkEmbeddedToolPolicy` / `filterToolsListEntry` /
 * `filterToolsListResponseForCaller` / `EMBEDDED_BLOCKED_TOOL_NAMES` were
 * deleted with that change (#2368); `isEmbeddedAgentCaller` and
 * `isCallerDesignatedOrchestrator` survive because they still have callers
 * outside the removed block (`conditional-wakeup-manager.ts`'s caller-kind
 * and Orchestrator resolution, and `run_process`'s own caller-provenance
 * logging of the latter in `mcp-server.ts`).
 */
import type { McpCallerIdentity } from './mcp-auth.js';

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
 *
 * NOTE: this is no longer used to gate the embedded-tool policy (see this
 * module's header comment) -- its remaining caller is
 * `conditional-wakeup-manager.ts`'s and `run_process`'s construction of
 * `CallerCommandContext.isDesignatedOrchestrator`, a logging-only field
 * (`pause_session` / `resume_session` authorization has its own,
 * independent check in `pause-resume-authorization.ts`).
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
