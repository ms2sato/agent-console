import { describe, it, expect } from 'bun:test';
import type { Session, Worker } from '@agent-console/shared';
import { canConvertToShared, becameShared, hasAgentWorker } from '../convertToShared';

function worktreeSession(overrides: Partial<Session> = {}): Session {
  return {
    type: 'worktree',
    id: 'session-1',
    locationPath: '/tmp/session-1',
    status: 'active',
    activationState: 'running',
    createdAt: '2026-01-01T00:00:00Z',
    workers: [],
    isShared: false,
    prepareForConversion: null,
    recoveryState: 'healthy',
    createdBy: 'user-1',
    repositoryId: 'repo-1',
    repositoryName: 'repo',
    worktreeId: 'feat/x',
    isMainWorktree: false,
    ...overrides,
  } as Session;
}

const eligible = {
  session: worktreeSession(),
  currentUserId: 'user-1',
  repositorySharedAccountUsername: 'team-shared',
};

describe('canConvertToShared', () => {
  it('is true when the session is personal, a worktree session, owned by the viewer, and the repository has a shared account', () => {
    expect(canConvertToShared(eligible)).toBe(true);
  });

  it('is false for a session that is already shared', () => {
    expect(canConvertToShared({ ...eligible, session: worktreeSession({ isShared: true }) })).toBe(false);
  });

  it('is false for a quick session', () => {
    const quick: Session = {
      type: 'quick',
      id: 'session-1',
      locationPath: '/tmp/session-1',
      status: 'active',
      activationState: 'running',
      createdAt: '2026-01-01T00:00:00Z',
      workers: [],
      isShared: false,
      prepareForConversion: null,
      recoveryState: 'healthy',
      createdBy: 'user-1',
    };
    expect(canConvertToShared({ ...eligible, session: quick })).toBe(false);
  });

  it('is false when the viewer is not the owner', () => {
    expect(canConvertToShared({ ...eligible, currentUserId: 'user-2' })).toBe(false);
  });

  it('is false when the session has no recorded owner', () => {
    expect(canConvertToShared({ ...eligible, session: worktreeSession({ createdBy: undefined }) })).toBe(false);
  });

  it('is false when nobody is logged in', () => {
    expect(canConvertToShared({ ...eligible, currentUserId: null })).toBe(false);
  });

  it('is false when the repository has no bound shared account', () => {
    expect(canConvertToShared({ ...eligible, repositorySharedAccountUsername: null })).toBe(false);
    expect(canConvertToShared({ ...eligible, repositorySharedAccountUsername: undefined })).toBe(false);
  });

  it('is false while the session is not loaded', () => {
    expect(canConvertToShared({ ...eligible, session: undefined })).toBe(false);
  });
});

describe('becameShared', () => {
  it('is true when a known personal session arrives as shared', () => {
    expect(becameShared(worktreeSession({ isShared: false }), worktreeSession({ isShared: true }))).toBe(true);
  });

  it('is false when it was already shared, stays personal, or was not known before', () => {
    expect(becameShared(worktreeSession({ isShared: true }), worktreeSession({ isShared: true }))).toBe(false);
    expect(becameShared(worktreeSession({ isShared: false }), worktreeSession({ isShared: false }))).toBe(false);
    expect(becameShared(undefined, worktreeSession({ isShared: true }))).toBe(false);
  });
});

describe('hasAgentWorker', () => {
  function worker(type: Worker['type'], id: string): Worker {
    const base = { id, name: id, createdAt: '2026-01-01T00:00:00Z' };
    switch (type) {
      case 'agent':
        return { ...base, type, agentId: 'claude-code-builtin', activated: true };
      case 'embedded-agent':
        return {
          ...base,
          type,
          embeddedAgentId: 'e1',
          activated: true,
          autoCompaction: true,
          reasoningEffort: null,
          hasParameterOverride: false,
        };
      case 'terminal':
        return { ...base, type, activated: true };
      case 'git-diff':
        return { ...base, type, baseCommit: 'abc123' };
      case 'file-viewer':
        return { ...base, type };
      default: {
        const _exhaustive: never = type;
        return _exhaustive;
      }
    }
  }

  const withWorkers = (...types: Worker['type'][]) =>
    worktreeSession({ workers: types.map((type, i) => worker(type, `w${i}`)) });

  it('is true for a terminal agent and for an embedded agent worker', () => {
    expect(hasAgentWorker(withWorkers('agent'))).toBe(true);
    expect(hasAgentWorker(withWorkers('git-diff', 'embedded-agent'))).toBe(true);
  });

  it('is false with no workers or only non-agent workers', () => {
    expect(hasAgentWorker(withWorkers())).toBe(false);
    expect(hasAgentWorker(withWorkers('terminal', 'git-diff', 'file-viewer'))).toBe(false);
  });
});
