/**
 * Pure unit tests for `mcp-tool-policy.ts`: no HTTP, no transport, fake
 * `sessionManager` / `repositoryManager` objects satisfying the module's own
 * minimal structural interfaces. The real end-to-end wiring (the four tool
 * handlers' call-time check, and the `/mcp` route's list-time filter) is
 * exercised in `mcp-server-embedded-tool-policy.test.ts`.
 */
import { describe, it, expect } from 'bun:test';
import {
  EMBEDDED_BLOCKED_TOOL_NAMES,
  checkEmbeddedToolPolicy,
  isCallerDesignatedOrchestrator,
  isEmbeddedAgentCaller,
  filterToolsListResponseForCaller,
  type EmbeddedToolPolicySessionManager,
  type EmbeddedToolPolicyRepositoryManager,
  type EmbeddedToolPolicySession,
  type EmbeddedToolPolicyRepository,
} from '../mcp-tool-policy.js';
import type { McpCallerIdentity } from '../mcp-auth.js';

const CALLER: McpCallerIdentity = { sessionId: 'session-1', workerId: 'worker-1', userId: 'user-1' };

/** The caller's own worker, as an embedded-agent worker -- the shape most tests here assume. */
const EMBEDDED_WORKER = { id: CALLER.workerId, type: 'embedded-agent' };
/** The caller's own worker, as a terminal-agent (PTY) worker -- the regression shape: verified but not embedded. */
const TERMINAL_WORKER = { id: CALLER.workerId, type: 'terminal' };

function fakeManagers(opts: {
  sessions?: Record<string, EmbeddedToolPolicySession>;
  repositories?: Record<string, EmbeddedToolPolicyRepository>;
}): { sessionManager: EmbeddedToolPolicySessionManager; repositoryManager: EmbeddedToolPolicyRepositoryManager } {
  const sessions = opts.sessions ?? {};
  const repositories = opts.repositories ?? {};
  return {
    sessionManager: { getSession: (id) => sessions[id] },
    repositoryManager: { getRepository: (id) => repositories[id] },
  };
}

describe('isEmbeddedAgentCaller', () => {
  it('true when the caller\'s own worker is type "embedded-agent"', () => {
    const { sessionManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'quick', workers: [EMBEDDED_WORKER] } },
    });
    expect(isEmbeddedAgentCaller(CALLER, sessionManager)).toBe(true);
  });

  it('false when the caller\'s own worker is type "terminal" (a verified, multi-user terminal-agent PTY worker)', () => {
    const { sessionManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'quick', workers: [TERMINAL_WORKER] } },
    });
    expect(isEmbeddedAgentCaller(CALLER, sessionManager)).toBe(false);
  });

  it('true (fail-closed) when the caller\'s session cannot be resolved', () => {
    const { sessionManager } = fakeManagers({});
    expect(isEmbeddedAgentCaller(CALLER, sessionManager)).toBe(true);
  });

  it('true (fail-closed) when the caller\'s session exists but has no worker with its workerId -- an in-flight request racing its own worker\'s deletion must not bypass this policy', () => {
    const { sessionManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'quick', workers: [{ id: 'some-other-worker', type: 'embedded-agent' }] } },
    });
    expect(isEmbeddedAgentCaller(CALLER, sessionManager)).toBe(true);
  });
});

describe('isCallerDesignatedOrchestrator', () => {
  it('false when the caller has no session at all', () => {
    const { sessionManager, repositoryManager } = fakeManagers({});
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the caller session is type "quick" (no repository)', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'quick', workers: [EMBEDDED_WORKER] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the caller session is "worktree" but has no repositoryId', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', workers: [EMBEDDED_WORKER] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository exists but orchestratorSessionIds does not include the caller', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
      repositories: { 'repo-1': { orchestratorSessionIds: ['some-other-session'] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository has no orchestratorSessionIds field at all', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
      repositories: { 'repo-1': {} },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository itself cannot be resolved', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-missing', workers: [EMBEDDED_WORKER] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('true when the repository\'s orchestratorSessionIds includes the caller\'s own session id', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
      repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId, 'another-session'] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(true);
  });
});

describe('checkEmbeddedToolPolicy', () => {
  const { sessionManager: nonOrchestratorSessionManager, repositoryManager: nonOrchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });
  const { sessionManager: orchestratorSessionManager, repositoryManager: orchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId] } },
  });
  // Regression fixture: the caller is verified (a non-null McpCallerIdentity)
  // but its own worker is a TERMINAL-agent PTY worker, not embedded-agent --
  // the multi-user Phase 4 shape this policy must NOT block.
  const { sessionManager: terminalSessionManager, repositoryManager: terminalRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [TERMINAL_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });

  it('a null (tokenless) caller is always allowed, for every blocked tool name', () => {
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(checkEmbeddedToolPolicy(null, toolName, nonOrchestratorSessionManager, nonOrchestratorRepositoryManager)).toBeNull();
    }
  });

  it('a non-blocked tool name is always allowed, even for a non-orchestrator embedded caller', () => {
    expect(
      checkEmbeddedToolPolicy(CALLER, 'list_sessions', nonOrchestratorSessionManager, nonOrchestratorRepositoryManager),
    ).toBeNull();
  });

  it('an embedded caller that is not its repository\'s designated Orchestrator is refused, for every blocked tool name', () => {
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      const result = checkEmbeddedToolPolicy(CALLER, toolName, nonOrchestratorSessionManager, nonOrchestratorRepositoryManager);
      expect(result).toEqual({
        error: `embedded callers may not call \`${toolName}\` unless designated as this repository's Orchestrator`,
      });
    }
  });

  it('an embedded caller that IS its repository\'s designated Orchestrator is exempt, for every blocked tool name', () => {
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(checkEmbeddedToolPolicy(CALLER, toolName, orchestratorSessionManager, orchestratorRepositoryManager)).toBeNull();
    }
  });

  it('a verified TERMINAL-agent worker (multi-user bearer token, not designated Orchestrator) is unaffected, for every blocked tool name -- the regression this policy must not introduce', () => {
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(checkEmbeddedToolPolicy(CALLER, toolName, terminalSessionManager, terminalRepositoryManager)).toBeNull();
    }
  });

  it('a caller whose own worker cannot be resolved in its own session is refused (fail-closed), for every blocked tool name', () => {
    const { sessionManager: unresolvableSessionManager, repositoryManager: unresolvableRepositoryManager } = fakeManagers({});
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      const result = checkEmbeddedToolPolicy(CALLER, toolName, unresolvableSessionManager, unresolvableRepositoryManager);
      expect(result).toEqual({
        error: `embedded callers may not call \`${toolName}\` unless designated as this repository's Orchestrator`,
      });
    }
  });
});

describe('filterToolsListResponseForCaller', () => {
  const { sessionManager: nonOrchestratorSessionManager, repositoryManager: nonOrchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });
  const { sessionManager: orchestratorSessionManager, repositoryManager: orchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [EMBEDDED_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId] } },
  });
  const { sessionManager: terminalSessionManager, repositoryManager: terminalRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1', workers: [TERMINAL_WORKER] } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });

  function toolsListResponse(names: string[]): Response {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      result: { tools: names.map((name) => ({ name, description: name })) },
    };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }

  const ALL_NAMES = ['list_sessions', ...EMBEDDED_BLOCKED_TOOL_NAMES];

  it('a null (tokenless) caller gets the response back unchanged (not even re-serialized)', async () => {
    const res = toolsListResponse(ALL_NAMES);
    const filtered = await filterToolsListResponseForCaller(res, null, nonOrchestratorSessionManager, nonOrchestratorRepositoryManager);
    expect(filtered).toBe(res);
  });

  it('a designated-orchestrator embedded caller gets the response back unchanged', async () => {
    const res = toolsListResponse(ALL_NAMES);
    const filtered = await filterToolsListResponseForCaller(res, CALLER, orchestratorSessionManager, orchestratorRepositoryManager);
    expect(filtered).toBe(res);
  });

  it('a verified TERMINAL-agent worker (multi-user bearer token) gets the response back unchanged -- the regression this policy must not introduce', async () => {
    const res = toolsListResponse(ALL_NAMES);
    const filtered = await filterToolsListResponseForCaller(res, CALLER, terminalSessionManager, terminalRepositoryManager);
    expect(filtered).toBe(res);
  });

  it('a caller whose own worker cannot be resolved in its own session (fail-closed) has the four blocked names removed from result.tools', async () => {
    const { sessionManager: unresolvableSessionManager, repositoryManager: unresolvableRepositoryManager } = fakeManagers({});
    const res = toolsListResponse(ALL_NAMES);
    const filtered = await filterToolsListResponseForCaller(res, CALLER, unresolvableSessionManager, unresolvableRepositoryManager);
    const body = (await filtered.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((t) => t.name)).toEqual(['list_sessions']);
  });

  it('a non-orchestrator embedded caller has the four blocked names removed from result.tools', async () => {
    const res = toolsListResponse(ALL_NAMES);
    const filtered = await filterToolsListResponseForCaller(
      res,
      CALLER,
      nonOrchestratorSessionManager,
      nonOrchestratorRepositoryManager,
    );
    const body = (await filtered.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((t) => t.name)).toEqual(['list_sessions']);
  });

  it('a non-JSON response (e.g. no content-type) is returned unchanged for a non-orchestrator embedded caller', async () => {
    const res = new Response('not json', { headers: { 'content-type': 'text/plain' } });
    const filtered = await filterToolsListResponseForCaller(
      res,
      CALLER,
      nonOrchestratorSessionManager,
      nonOrchestratorRepositoryManager,
    );
    expect(filtered).toBe(res);
  });

  it('a batch (array) JSON-RPC response filters only the entry that carries result.tools', async () => {
    const body = [
      { jsonrpc: '2.0', id: 1, result: { tools: ALL_NAMES.map((name) => ({ name })) } },
      { jsonrpc: '2.0', id: 2, result: { ok: true } },
    ];
    const res = new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    const filtered = await filterToolsListResponseForCaller(
      res,
      CALLER,
      nonOrchestratorSessionManager,
      nonOrchestratorRepositoryManager,
    );
    const parsed = (await filtered.json()) as Array<{ result: { tools?: Array<{ name: string }>; ok?: boolean } }>;
    expect(parsed[0].result.tools?.map((t) => t.name)).toEqual(['list_sessions']);
    expect(parsed[1].result.ok).toBe(true);
  });

  it('an unparseable JSON body is reconstructed unchanged rather than dropped', async () => {
    const res = new Response('not actually json', { headers: { 'content-type': 'application/json' } });
    const filtered = await filterToolsListResponseForCaller(
      res,
      CALLER,
      nonOrchestratorSessionManager,
      nonOrchestratorRepositoryManager,
    );
    expect(await filtered.text()).toBe('not actually json');
  });
});
