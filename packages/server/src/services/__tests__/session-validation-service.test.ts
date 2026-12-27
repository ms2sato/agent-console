import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fsPromises from 'fs/promises';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { rootLogger } from '../../lib/logger.js';
import type { PersistedSession } from '../../repositories/persisted-types.js';
import type { SessionRepository } from '../../repositories/session-repository.js';
import type { SessionValidationResult } from '@agent-console/shared';

const REPO_PATH = '/repos/app';
const PRIMARY = REPO_PATH;
const WT_A = '/worktrees/a';
const WT_B = '/worktrees/b';

function worktreeSession(
  id: string,
  locationPath: string,
  branch: string,
  repositoryId = 'repo-1',
): PersistedSession {
  return {
    id,
    type: 'worktree',
    locationPath,
    repositoryId,
    worktreeId: branch,
    workers: [],
    serverPid: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
  };
}

function quickSession(id: string, locationPath: string): PersistedSession {
  return {
    id,
    type: 'quick',
    locationPath,
    workers: [],
    serverPid: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
  };
}

const issueTypes = (result: SessionValidationResult) => result.issues.map((i) => i.type);

describe('SessionValidationService', () => {
  let importCounter = 0;
  let warnings: Array<{ fields: Record<string, unknown>; message: string }>;
  let childSpy: ReturnType<typeof spyOn>;
  let restores: Array<() => void>;

  beforeEach(() => {
    resetGitMocks();
    mockGit.listLocalBranchesOrThrow.mockImplementation(() =>
      Promise.resolve(['main', 'feature/a', 'feature/b']),
    );
    setupMemfs({
      [`${PRIMARY}/.git`]: null,
      [`${WT_A}/.git`]: 'gitdir: ...',
      [`${WT_B}/.git`]: 'gitdir: ...',
      '/quick/one': null,
    });
    warnings = [];
    restores = [];
    childSpy = spyOn(rootLogger, 'child').mockImplementation((() => ({
      warn: (fields: Record<string, unknown>, message: string) => warnings.push({ fields, message }),
      info: () => {},
      debug: () => {},
      error: () => {},
    })) as unknown as typeof rootLogger.child);
  });

  afterEach(() => {
    for (const restore of restores) restore();
    childSpy.mockRestore();
    cleanupMemfs();
  });

  async function createService(
    sessions: PersistedSession[],
    repositories: Record<string, { path: string }> = { 'repo-1': { path: REPO_PATH } },
  ) {
    const { SessionValidationService } = await import(
      `../session-validation-service.js?v=${++importCounter}`
    );
    const sessionRepository = { findAll: async () => sessions } as unknown as SessionRepository;
    return new SessionValidationService(sessionRepository, {
      getRepository: (id: string) => repositories[id],
    });
  }

  /** Make one fs call on one path fail with `code`, leaving every other path as is. */
  function failFs(method: 'stat' | 'access', failingPath: string, code: string): void {
    const original = fsPromises[method].bind(fsPromises) as (...args: unknown[]) => Promise<never>;
    const spy = spyOn(fsPromises, method).mockImplementation((async (...args: unknown[]) => {
      if (args[0] === failingPath) throw Object.assign(new Error(code), { code });
      return original(...args);
    }) as never);
    restores.push(() => spy.mockRestore());
  }

  it('returns no results when there are no sessions', async () => {
    const service = await createService([]);
    const response = await service.validateAllSessions();

    expect(response).toEqual({ results: [], hasIssues: false });
    expect(mockGit.listLocalBranchesOrThrow).not.toHaveBeenCalled();
  });

  it('reports no finding for working sessions, including the primary worktree', async () => {
    const service = await createService([
      worktreeSession('primary', PRIMARY, 'main'),
      worktreeSession('a', WT_A, 'feature/a'),
    ]);
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
  });

  it('reads the branches from the source repository, not from the session directory', async () => {
    const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
    await service.validateAllSessions();

    expect(mockGit.listLocalBranchesOrThrow.mock.calls).toEqual([[REPO_PATH]]);
    expect(mockGit.gitRefExists).not.toHaveBeenCalled();
  });

  it('runs one git call per repository', async () => {
    const service = await createService([
      worktreeSession('a', WT_A, 'feature/a'),
      worktreeSession('b', WT_B, 'feature/b'),
    ]);
    await service.validateAllSessions();

    expect(mockGit.listLocalBranchesOrThrow).toHaveBeenCalledTimes(1);
  });

  it('reads the branches again on the next run', async () => {
    const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
    await service.validateAllSessions();
    mockGit.listLocalBranchesOrThrow.mockImplementation(() => Promise.resolve([]));
    const second = await service.validateAllSessions();

    expect(issueTypes(second.results[0])).toEqual(['branch_not_found']);
  });

  it('reports branch_not_found for a branch the repository does not have', async () => {
    const service = await createService([worktreeSession('a', WT_A, 'feature/gone')]);
    const response = await service.validateAllSessions();

    expect(issueTypes(response.results[0])).toEqual(['branch_not_found']);
  });

  it('reports branch_not_found for every session of a repository with no local branch', async () => {
    mockGit.listLocalBranchesOrThrow.mockImplementation(() => Promise.resolve([]));
    const service = await createService([
      worktreeSession('a', WT_A, 'feature/a'),
      worktreeSession('b', WT_B, 'feature/b'),
    ]);
    const response = await service.validateAllSessions();

    expect(response.results.map(issueTypes)).toEqual([['branch_not_found'], ['branch_not_found']]);
  });

  it('gives no finding when the branch read throws, and warns once with ids and counts only', async () => {
    mockGit.listLocalBranchesOrThrow.mockImplementation(() =>
      Promise.reject(new Error(`cannot read ${REPO_PATH}`)),
    );
    const service = await createService([
      worktreeSession('a', WT_A, 'feature/a'),
      worktreeSession('b', WT_B, 'feature/b'),
    ]);
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
    expect(mockGit.listLocalBranchesOrThrow).toHaveBeenCalledTimes(1);
    expect(warnings.map((w) => w.fields)).toEqual([{ repositoryId: 'repo-1', sessionCount: 2 }]);
  });

  it('gives no finding when the repository is not registered, and warns once', async () => {
    const service = await createService(
      [
        worktreeSession('a', WT_A, 'feature/a', 'repo-gone'),
        worktreeSession('b', WT_B, 'feature/b', 'repo-gone'),
      ],
      {},
    );
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
    expect(mockGit.listLocalBranchesOrThrow).not.toHaveBeenCalled();
    expect(warnings.map((w) => w.fields)).toEqual([{ repositoryId: 'repo-gone', sessionCount: 2 }]);
  });

  it('does no branch check for a quick session', async () => {
    const service = await createService([quickSession('q', '/quick/one')]);
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
    expect(mockGit.listLocalBranchesOrThrow).not.toHaveBeenCalled();
  });

  it('reports directory_not_found without a git call', async () => {
    const service = await createService([worktreeSession('a', '/worktrees/removed', 'feature/a')]);
    const response = await service.validateAllSessions();

    expect(issueTypes(response.results[0])).toEqual(['directory_not_found']);
    expect(mockGit.listLocalBranchesOrThrow).not.toHaveBeenCalled();
  });

  it('reports directory_not_found when the path is a file', async () => {
    setupMemfs({ '/quick/file': 'x' });
    const service = await createService([quickSession('q', '/quick/file')]);
    const response = await service.validateAllSessions();

    expect(issueTypes(response.results[0])).toEqual(['directory_not_found']);
  });

  it('reports not_git_repository when .git is gone', async () => {
    setupMemfs({ [`${WT_A}/README.md`]: 'x' });
    const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
    const response = await service.validateAllSessions();

    expect(issueTypes(response.results[0])).toEqual(['not_git_repository']);
  });

  for (const code of ['ENOENT', 'ENOTDIR']) {
    it(`reports directory_not_found when stat fails with ${code}`, async () => {
      failFs('stat', WT_A, code);
      const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
      const response = await service.validateAllSessions();

      expect(issueTypes(response.results[0])).toEqual(['directory_not_found']);
    });
  }

  it('gives no finding when stat fails with EACCES, and warns with id and code only', async () => {
    failFs('stat', WT_A, 'EACCES');
    const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
    expect(warnings.map((w) => w.fields)).toEqual([{ sessionId: 'a', code: 'EACCES' }]);
  });

  it('gives no finding when the .git check fails with EACCES, and warns with id and code only', async () => {
    failFs('access', `${WT_A}/.git`, 'EACCES');
    const service = await createService([worktreeSession('a', WT_A, 'feature/a')]);
    const response = await service.validateAllSessions();

    expect(response.hasIssues).toBe(false);
    expect(warnings.map((w) => w.fields)).toEqual([{ sessionId: 'a', code: 'EACCES' }]);
  });

  it('still checks the branch when the directory check could not run', async () => {
    failFs('stat', WT_A, 'EACCES');
    const service = await createService([worktreeSession('a', WT_A, 'feature/gone')]);
    const response = await service.validateAllSessions();

    expect(issueTypes(response.results[0])).toEqual(['branch_not_found']);
  });

  it('validates one session and includes its information in the result', async () => {
    const service = await createService([]);
    const result = await service.validateSession({
      ...worktreeSession('a', '/worktrees/removed', 'feature/a'),
      title: 'My Session',
    });

    expect(result).toMatchObject({
      sessionId: 'a',
      valid: false,
      session: {
        type: 'worktree',
        locationPath: '/worktrees/removed',
        worktreeId: 'feature/a',
        title: 'My Session',
      },
    });
  });
});
