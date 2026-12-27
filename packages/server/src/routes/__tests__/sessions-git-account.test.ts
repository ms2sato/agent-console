import { describe, it, expect, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import type { AuthUser, Session } from '@agent-console/shared';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { asAppContext, TEST_AUTH_USER } from '../../__tests__/test-utils.js';
import { onApiError } from '../../lib/error-handler.js';
import type { AppBindings } from '../../app-context.js';
import type { SessionManager } from '../../services/session-manager.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import { api } from '../api.js';

const USERS: AuthUser[] = [
  { id: 'alice-id', username: 'alice', homeDir: '/home/alice' },
  { id: 'shared-id', username: 'shared1', homeDir: '/home/shared1' },
];
const userRepository = {
  findById: async (id: string) => USERS.find((u) => u.id === id) ?? null,
} as UserRepository;

function buildApp(createdBy: string | undefined): Hono<AppBindings> {
  const session = {
    id: 'session1',
    type: 'worktree',
    worktreeId: 'feature-branch',
    locationPath: '/worktree/wt-001',
    createdBy,
  } as Session;
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => {
    c.set('appContext', asAppContext({
      sessionManager: { getSession: () => session } as Partial<SessionManager> as SessionManager,
      userRepository,
      fetchPullRequestUrl: async () => null,
    }));
    await next();
  });
  app.onError(onApiError);
  app.route('/api', api);
  return app;
}

const CASES: [string, string | undefined, string][] = [
  ["the session's account", 'alice-id', 'alice'],
  ['the shared account for a shared session', 'shared-id', 'shared1'],
  ['the requester when the session has no createdBy', undefined, TEST_AUTH_USER.username],
  ['the requester when createdBy matches no user', 'unknown-id', TEST_AUTH_USER.username],
];

describe('Sessions API - account that runs git in a session directory', () => {
  beforeEach(() => {
    resetGitMocks();
  });

  it.each(CASES)('lists commits as %s', async (_label, createdBy, expected) => {
    const res = await buildApp(createdBy).request('/api/sessions/session1/commits?base=main');

    expect(res.status).toBe(200);
    expect(mockGit.getBranchCommits.mock.calls).toEqual([['main', '/worktree/wt-001', expected]]);
  });

  it.each(CASES)('reads the repository name for the PR link as %s', async (_label, createdBy, expected) => {
    const res = await buildApp(createdBy).request('/api/sessions/session1/pr-link');

    expect(res.status).toBe(200);
    expect(mockGit.getOrgRepoFromPath.mock.calls).toEqual([['/worktree/wt-001', expected]]);
  });
});
