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
  filterToolsListResponseForCaller,
  type EmbeddedToolPolicySessionManager,
  type EmbeddedToolPolicyRepositoryManager,
  type EmbeddedToolPolicySession,
  type EmbeddedToolPolicyRepository,
} from '../mcp-tool-policy.js';
import type { McpCallerIdentity } from '../mcp-auth.js';

const CALLER: McpCallerIdentity = { sessionId: 'session-1', workerId: 'worker-1', userId: 'user-1' };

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

describe('isCallerDesignatedOrchestrator', () => {
  it('false when the caller has no session at all', () => {
    const { sessionManager, repositoryManager } = fakeManagers({});
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the caller session is type "quick" (no repository)', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'quick' } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the caller session is "worktree" but has no repositoryId', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree' } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository exists but orchestratorSessionIds does not include the caller', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
      repositories: { 'repo-1': { orchestratorSessionIds: ['some-other-session'] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository has no orchestratorSessionIds field at all', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
      repositories: { 'repo-1': {} },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('false when the repository itself cannot be resolved', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-missing' } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(false);
  });

  it('true when the repository\'s orchestratorSessionIds includes the caller\'s own session id', () => {
    const { sessionManager, repositoryManager } = fakeManagers({
      sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
      repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId, 'another-session'] } },
    });
    expect(isCallerDesignatedOrchestrator(CALLER, sessionManager, repositoryManager)).toBe(true);
  });
});

describe('checkEmbeddedToolPolicy', () => {
  const { sessionManager: nonOrchestratorSessionManager, repositoryManager: nonOrchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });
  const { sessionManager: orchestratorSessionManager, repositoryManager: orchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
    repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId] } },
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
});

describe('filterToolsListResponseForCaller', () => {
  const { sessionManager: nonOrchestratorSessionManager, repositoryManager: nonOrchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
    repositories: { 'repo-1': { orchestratorSessionIds: [] } },
  });
  const { sessionManager: orchestratorSessionManager, repositoryManager: orchestratorRepositoryManager } = fakeManagers({
    sessions: { [CALLER.sessionId]: { type: 'worktree', repositoryId: 'repo-1' } },
    repositories: { 'repo-1': { orchestratorSessionIds: [CALLER.sessionId] } },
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
