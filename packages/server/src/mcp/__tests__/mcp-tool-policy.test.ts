/**
 * Pure unit tests for `mcp-tool-policy.ts`: no HTTP, no transport, fake
 * `sessionManager` / `repositoryManager` objects satisfying the module's own
 * minimal structural interfaces.
 *
 * History: this file used to also cover `checkEmbeddedToolPolicy` and
 * `filterToolsListResponseForCaller` (#2324's call-time block and
 * `tools/list` UX filter). Both were deleted with Issue #2368's final-state
 * change -- see `mcp-tool-policy.ts`'s header comment. The surviving
 * exports, `isEmbeddedAgentCaller` and `isCallerDesignatedOrchestrator`,
 * are unchanged and still have real callers (`conditional-wakeup-manager.ts`,
 * `mcp-server.ts`'s `run_process` handler).
 */
import { describe, it, expect } from 'bun:test';
import {
  isCallerDesignatedOrchestrator,
  isEmbeddedAgentCaller,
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
