import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import { writeAccountGitConfig } from '../account-git-config.js';
import * as path from 'path';
import type { Repository } from '@agent-console/shared';
import type { CleanupRepositoryPayload } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs, createMockGitRepoFiles } from '../../__tests__/utils/mock-fs-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { JobQueue } from '../../jobs/index.js';
import { rootLogger } from '../../lib/logger.js';
import type { JobHandler } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { SqliteRepositoryRepository } from '../../repositories/index.js';
import { SqliteWorktreeRepository } from '../../repositories/sqlite-worktree-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import type { RepositoryRepository } from '../../repositories/repository-repository.js';
import { isMultiUserAuthMode, type RunAsUserOpts, type RunAsUserResult } from '../privilege-elevation.js';
import { buildManualFallbackCommands, buildMissingRefspecMessage } from '../repository-manager.js';

/**
 * Capture-and-respond fake for `runAsUser`. Mirrors the pattern used by
 * `worktree-service.test.ts` so the multi-user shared-repo apply branch
 * (Issue #845) can be asserted without running real shell-outs.
 *
 * Default response: success (exitCode 0, empty stdout/stderr). Per-test
 * scenarios can replace the responder via `responder.fn = ...`.
 */
function createRunAsUserMock() {
  const calls: RunAsUserOpts[] = [];
  const responder = {
    fn: async (_opts: RunAsUserOpts): Promise<RunAsUserResult> => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false, cwdFailed: false,
    }),
  };
  const runAsUserImpl = (opts: RunAsUserOpts) => {
    calls.push(opts);
    return responder.fn(opts);
  };
  return { calls, runAsUserImpl, responder };
}

/**
 * `JobQueue` has private fields, so a stub object literal cannot satisfy it
 * structurally. `Partial<JobQueue>` retains the same private brand, so this
 * single-step cast type-checks without bridging through `unknown`.
 */
function asJobQueue(stub: Partial<JobQueue>): JobQueue {
  return stub as JobQueue;
}

// Test JobQueue instance (created fresh for each test)
let testJobQueue: JobQueue | null = null;

describe('RepositoryManager', () => {
  const TEST_CONFIG_DIR = '/test/config';
  const TEST_REPO_DIR = '/test/repo';
  let importCounter = 0;
  let repositoryRepository: SqliteRepositoryRepository;
  // Capture mock for the privilege-elevation helper used by the multi-user
  // shared-repo apply step (Issue #845). Fresh instance per test.
  let runAsUserMock: ReturnType<typeof createRunAsUserMock>;

  beforeEach(async () => {
    // Close any existing database connection first
    await closeDatabase();

    // Set up memfs with config dir and a git repo
    const gitRepoFiles = createMockGitRepoFiles(TEST_REPO_DIR);
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ...gitRepoFiles,
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    // Initialize in-memory database
    await initializeDatabase(':memory:');

    // Create a test JobQueue with the shared database connection
    testJobQueue = new JobQueue(getDatabase());

    // Reset process mock
    resetProcessMock();
    mockProcess.markAlive(process.pid);

    // Reset git mocks
    mockGit.deriveRepositorySlug.mockReset();
    mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('test-org/repo'));

    // Create production repository backed by in-memory SQLite
    // This tests the actual production code path instead of a mock
    repositoryRepository = new SqliteRepositoryRepository(getDatabase());

    // Fresh runAsUser capture per test (default: success response).
    runAsUserMock = createRunAsUserMock();
  });

  afterEach(async () => {
    // Clean up test JobQueue
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }
    await closeDatabase();
    cleanupMemfs();
  });

  // Helper to get fresh RepositoryManager instance with the production repository
  async function getRepositoryManager(
    preloadedRepos: Repository[] = [],
    { withoutDb = false }: { withoutDb?: boolean } = {},
  ) {
    // Pre-populate the repository before creating the manager
    // Use actual SQLite repository (backed by in-memory database)
    await Promise.all(preloadedRepos.map(repo => repositoryRepository.save(repo)));
    const module = await import(`../repository-manager.js?v=${++importCounter}`);
    return module.RepositoryManager.create({
      repository: repositoryRepository,
      jobQueue: testJobQueue,
      ...(withoutDb ? {} : { db: getDatabase() }),
      runAsUserImpl: runAsUserMock.runAsUserImpl,
    });
  }

  /**
   * Run the enqueued CLEANUP_REPOSITORY job's payload through the REAL job
   * handler (mirrors the harness in `jobs/__tests__/handlers.test.ts`).
   * `testJobQueue` is never `.start()`ed in this file's `beforeEach`, so
   * enqueued jobs stay pending -- this pulls the handler function directly
   * via a capture-only fake queue and invokes it, exercising the production
   * `handlers.ts` code (not a re-implementation) against the payload that
   * was actually persisted.
   */
  async function runLatestCleanupRepositoryJob(): Promise<void> {
    const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
    expect(jobs.length).toBeGreaterThan(0);
    const payload = JSON.parse(jobs[0]!.payload) as CleanupRepositoryPayload;

    const handlers = new Map<string, JobHandler<unknown>>();
    const fakeQueue = asJobQueue({
      registerHandler: <T>(type: string, handler: JobHandler<T>) => {
        handlers.set(type, handler as JobHandler<unknown>);
      },
    });
    registerJobHandlers(fakeQueue, new WorkerOutputFileManager());

    const handler = handlers.get('cleanup:repository')!;
    await handler(payload);
  }

  describe('registerRepository', () => {
    it('should register a valid git repository', async () => {
      const manager = await getRepositoryManager();

      const repo = await manager.registerRepository(TEST_REPO_DIR);

      expect(repo.id).toBeDefined();
      expect(repo.name).toBe('repo');
      expect(repo.path).toBe(TEST_REPO_DIR);
      expect(repo.createdAt).toBeDefined();
    });

    it('should throw error for non-existent path', async () => {
      const manager = await getRepositoryManager();

      await expect(
        manager.registerRepository('/non/existent/path')
      ).rejects.toThrow('Path does not exist');
    });

    it('should throw error for non-git directory', async () => {
      const manager = await getRepositoryManager();

      // Create a non-git directory
      fs.mkdirSync('/non-git-dir', { recursive: true });

      await expect(
        manager.registerRepository('/non-git-dir')
      ).rejects.toThrow('Not a git repository');
    });

    describe('bare source repository', () => {
      const BARE_DIR = '/test/bare-source.git';
      let originalAuthMode: string | undefined;

      beforeEach(() => {
        originalAuthMode = process.env.AUTH_MODE;
        // A bare repository has no `.git` entry; the path itself is the git dir,
        // shaped like one: a `HEAD` file and an `objects` directory at its root.
        fs.mkdirSync(path.join(BARE_DIR, 'objects'), { recursive: true });
        fs.writeFileSync(path.join(BARE_DIR, 'HEAD'), 'ref: refs/heads/main\n');
        mockGit.resolveGitDir.mockImplementation(async (repoPath: string) =>
          repoPath === BARE_DIR ? { gitDir: BARE_DIR, bare: true } : null,
        );
      });

      afterEach(() => {
        // Restore the default `resolveGitDir` / `assertOriginFetchRefspec` mocks:
        // the overrides above would otherwise leak into every later test.
        resetGitMocks();
        if (originalAuthMode === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthMode;
        }
      });

      it('registers a bare path (no `.git` entry) whose origin has the fetch refspec, checking it exactly once and writing nothing', async () => {
        delete process.env.AUTH_MODE;
        mockGit.assertOriginFetchRefspec.mockImplementation(() => Promise.resolve('present'));
        const manager = await getRepositoryManager();

        const repo = await manager.registerRepository(BARE_DIR);

        expect(repo.path).toBe(BARE_DIR);
        expect(mockGit.assertOriginFetchRefspec).toHaveBeenCalledTimes(1);
        expect(mockGit.assertOriginFetchRefspec).toHaveBeenCalledWith(BARE_DIR);
        // Registration never writes into the repository: no `git config`, no fetch.
        expect(mockGit.git).not.toHaveBeenCalled();
        expect(mockGit.fetchAllRemote).not.toHaveBeenCalled();
      });

      it('REFUSES a bare repository with an origin URL and no fetch refspec, quoting the owner-run commands; nothing is registered', async () => {
        delete process.env.AUTH_MODE;
        mockGit.assertOriginFetchRefspec.mockImplementation(() => Promise.resolve('missing'));
        const manager = await getRepositoryManager();

        await expect(manager.registerRepository(BARE_DIR)).rejects.toThrow(buildMissingRefspecMessage(BARE_DIR));

        const message = buildMissingRefspecMessage(BARE_DIR);
        expect(message).toContain(`git -C '${BARE_DIR}' config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`);
        expect(message).toContain(`git -C '${BARE_DIR}' fetch origin`);
        expect(message).toContain(`git -C '${BARE_DIR}' remote set-head origin -a`);
        expect(await repositoryRepository.findAll()).toEqual([]);
      });

      it('a bare repository with no origin remote registers (nothing to track)', async () => {
        delete process.env.AUTH_MODE;
        mockGit.assertOriginFetchRefspec.mockImplementation(() => Promise.resolve('no-remote'));
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(BARE_DIR);
        expect(repo.path).toBe(BARE_DIR);
      });

      it('does not check the refspec of a NON-bare repository', async () => {
        resetGitMocks(); // back to the default: `<path>/.git` exists -> non-bare
        const manager = await getRepositoryManager();
        await manager.registerRepository(TEST_REPO_DIR);
        expect(mockGit.assertOriginFetchRefspec).not.toHaveBeenCalled();
      });

      it('a path that is not shaped like a repository is refused with NO safe.directory bootstrap and no runAsUser at all', async () => {
        process.env.AUTH_MODE = 'multi-user';
        fs.mkdirSync('/plain-dir', { recursive: true });
        const manager = await getRepositoryManager();

        await expect(manager.registerRepository('/plain-dir')).rejects.toThrow('Not a git repository: /plain-dir');

        // Polarity: without the shape pre-check the bootstrap IS recorded (and
        // `/plain-dir` would sit in the server's global safe.directory list).
        expect(runAsUserMock.calls).toEqual([]);
      });

      it('a directory with only HEAD and objects/ passes the shape check, is trusted, and is then refused by resolveGitDir', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const FAKE = '/test/fake-bare';
        fs.mkdirSync(path.join(FAKE, 'objects'), { recursive: true });
        fs.writeFileSync(path.join(FAKE, 'HEAD'), 'ref: refs/heads/main\n');
        mockGit.resolveGitDir.mockImplementation(async () => null);
        const manager = await getRepositoryManager();

        await expect(manager.registerRepository(FAKE)).rejects.toThrow(`Not a git repository: ${FAKE}`);

        // The shape check is deliberately permissive: the bootstrap ran, and git
        // (`resolveGitDir`) still has the final say.
        expect(runAsUserMock.calls.some((c) => c.command.includes('safe.directory'))).toBe(true);
      });

      it('ORDER pin: the server-side safe.directory bootstrap runs before resolveGitDir and before the shared-config probe/apply', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const order: string[] = [];
        mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => {
          order.push('resolveGitDir');
          return repoPath === BARE_DIR ? { gitDir: BARE_DIR, bare: true } : null;
        });
        const innerResponder = runAsUserMock.responder.fn;
        runAsUserMock.responder.fn = async (opts) => {
          if (opts.command.includes('safe.directory')) order.push('bootstrap');
          else if (opts.command.includes('chgrp -R ')) order.push('apply');
          return innerResponder(opts);
        };
        try {
          const manager = await getRepositoryManager();
          await manager.registerRepository(BARE_DIR);
        } finally {
          runAsUserMock.responder.fn = innerResponder;
        }

        expect(order).toEqual(['bootstrap', 'resolveGitDir', 'apply']);
      });

      it('a non-git directory still fails with the unchanged message', async () => {
        const manager = await getRepositoryManager();
        fs.mkdirSync('/not-a-repo', { recursive: true });
        await expect(manager.registerRepository('/not-a-repo')).rejects.toThrow('Not a git repository: /not-a-repo');
      });

      it('multi-user shared config targets the bare directory itself, not <path>/.git', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const manager = await getRepositoryManager();

        await manager.registerRepository(BARE_DIR);

        const apply = runAsUserMock.calls.find((c) => c.command.includes('chgrp -R '));
        expect(apply).toBeDefined();
        expect(apply!.command).toContain(`git -C '${BARE_DIR}' config core.sharedRepository group`);
        expect(apply!.command).toContain(`find '${BARE_DIR}' -type d -exec chmod g+rwxs {} +`);
        expect(apply!.command).toContain(`chmod -R g+rw '${BARE_DIR}'`);
        expect(apply!.command).toContain(`chgrp -R 'agent-console-users' '${BARE_DIR}'`);
        expect(apply!.command).not.toContain(`${BARE_DIR}/.git`);
      });

      it('the manual fallback commands target the given git directory', () => {
        const fallback = buildManualFallbackCommands(BARE_DIR, BARE_DIR, 'agent-console-users');
        expect(fallback).toContain(`sudo chgrp -R agent-console-users '${BARE_DIR}'`);
        expect(fallback.some((c) => c.includes(`${BARE_DIR}/.git`))).toBe(false);
      });
    });

    it('should throw error for duplicate registration', async () => {
      const manager = await getRepositoryManager();

      await manager.registerRepository(TEST_REPO_DIR);

      await expect(
        manager.registerRepository(TEST_REPO_DIR)
      ).rejects.toThrow('Repository already registered');
    });

    // Registration keeps `path.resolve` for the STORED path, but the duplicate
    // check compares canonically, so a symlink alias of a registered repository
    // is refused. Measured reach: reverting the check to a string compare lets
    // the second registration succeed.
    it('refuses a symlink alias of an already-registered repository as a duplicate', async () => {
      const manager = await getRepositoryManager();
      fs.symlinkSync('/test', '/link');

      await manager.registerRepository(TEST_REPO_DIR);

      await expect(manager.registerRepository('/link/repo')).rejects.toThrow('Repository already registered: /link/repo');
    });

    it('refuses the same repository registered the other way round (alias first, real path second)', async () => {
      const manager = await getRepositoryManager();
      fs.symlinkSync('/test', '/link');

      const repo = await manager.registerRepository('/link/repo');
      // The stored path is the resolved path as typed, not the realpath.
      expect(repo.path).toBe('/link/repo');

      await expect(manager.registerRepository(TEST_REPO_DIR)).rejects.toThrow('Repository already registered');
    });

    it('should persist repository via repository', async () => {
      const manager = await getRepositoryManager();

      await manager.registerRepository(TEST_REPO_DIR);

      // Check persisted data in the SQLite repository
      const savedRepos = await repositoryRepository.findAll();
      expect(savedRepos.length).toBe(1);
      expect(savedRepos[0].path).toBe(TEST_REPO_DIR);
    });

    // Issue #845: auto-apply core.sharedRepository=group + group-writable
    // `.git` at registration time so operators no longer need to run the
    // documented manual `chmod` / `chgrp` / `git config` step.
    describe('multi-user mode shared-repo auto-apply (Issue #845)', () => {
      let originalAuthMode: string | undefined;

      // Synthetic shared-group gid used by tests to drive the `getent group`
      // resolution. Real production reads this from /etc/group; tests stub
      // the responder to return this value via the `getent group <name>`
      // wire format `name:x:<gid>:members`.
      const FAKE_SHARED_GID = 9876;

      /**
       * Default multi-user responder: simulates a freshly-cloned source
       * repo whose `.git/` does NOT yet have the shared-group gid /
       * core.sharedRepository setting, so the apply step runs. `getent`
       * resolves the shared group's gid to `FAKE_SHARED_GID`; the lstat
       * probe sees a mismatch (memfs gid != FAKE_SHARED_GID), so the
       * `git config --get` probe is never attempted. The apply call
       * succeeds.
       */
      function defaultFreshRepoResponder(opts: RunAsUserOpts): Promise<RunAsUserResult> {
        if (opts.command.startsWith('getent group ')) {
          // Wire format: `name:x:gid:members`. Extract name from the
          // shell-escaped second token.
          return Promise.resolve({
            stdout: `agent-console-users:x:${FAKE_SHARED_GID}:agentconsole\n`,
            stderr: '',
            exitCode: 0,
            timedOut: false,
            cwdFailed: false,
          });
        }
        // Apply / git config probe / anything else: success.
        return Promise.resolve({
          stdout: '',
          stderr: '',
          exitCode: 0,
          timedOut: false, cwdFailed: false,
        });
      }

      beforeEach(() => {
        originalAuthMode = process.env.AUTH_MODE;
        runAsUserMock.responder.fn = defaultFreshRepoResponder;
      });

      afterEach(() => {
        if (originalAuthMode === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthMode;
        }
      });

      it('does not invoke runAsUser in single-user mode', async () => {
        delete process.env.AUTH_MODE;
        const manager = await getRepositoryManager();

        await manager.registerRepository(TEST_REPO_DIR);

        // Single-user mode must not resolve the shared group, chmod, chgrp,
        // or set core.sharedRepository on the source repo. The whole
        // multi-user branch is gated on AUTH_MODE so even a single spawn
        // would already be a regression.
        expect(isMultiUserAuthMode()).toBe(false);
        expect(runAsUserMock.calls.length).toBe(0);
      });

      it('invokes a single combined runAsUser apply command in multi-user mode', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const manager = await getRepositoryManager();

        // memfs-backed `.git`'s gid does not match FAKE_SHARED_GID, so the
        // lstat short-circuit fails and the apply step runs.
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        expect(repo.path).toBe(TEST_REPO_DIR);

        // Two runAsUser calls: (1) `getent group` to resolve the shared
        // group's gid, (2) the combined apply command. The git-config
        // probe is NOT attempted because the lstat short-circuit fails on
        // gid mismatch in memfs. Apply remains a single spawn covering
        // all four legs.
        const applyCalls = runAsUserMock.calls.filter((c) =>
          c.command.includes('chgrp -R '),
        );
        expect(isMultiUserAuthMode()).toBe(true);
        expect(applyCalls.length).toBe(1);
        const apply = applyCalls[0];
        // Run as the server process (username: null => no elevation).
        expect(apply.username).toBeNull();
        // Verify the command shape covers all four operations and references
        // the registered repo path + the shared group name. Single-quote
        // escaping is from `shellEscape`.
        expect(apply.command).toContain(
          `git -C '${TEST_REPO_DIR}' config core.sharedRepository group`,
        );
        expect(apply.command).toContain(
          `find '${TEST_REPO_DIR}/.git' -type d -exec chmod g+rwxs {} +`,
        );
        expect(apply.command).toContain(`chmod -R g+rw '${TEST_REPO_DIR}/.git'`);
        expect(apply.command).toContain(
          `chgrp -R 'agent-console-users' '${TEST_REPO_DIR}/.git'`,
        );
        // Steps chained with `&&` so a failing earlier step aborts the rest
        // and the failing stderr surfaces clearly.
        expect(apply.command).toContain(' && ');

        // Confirm `getent group` was invoked to resolve the shared gid.
        const getentCalls = runAsUserMock.calls.filter((c) =>
          c.command.startsWith('getent group '),
        );
        expect(getentCalls.length).toBe(1);
        expect(getentCalls[0].command).toContain(`'agent-console-users'`);
      });

      it('skips apply when already configured (idempotent no-op via git config probe)', async () => {
        process.env.AUTH_MODE = 'multi-user';

        // Align memfs `.git/` mode bits + gid to what the apply step would
        // produce: setgid + group-rwx (octal 2775), gid = FAKE_SHARED_GID.
        // memfs honours both `chmod` and `chown` for owned files / dirs,
        // so `lstat` will report these values.
        const gitDirAbs = `${TEST_REPO_DIR}/.git`;
        const beforeStat = fs.statSync(gitDirAbs);
        fs.chmodSync(gitDirAbs, 0o2775);
        fs.chownSync(gitDirAbs, beforeStat.uid, FAKE_SHARED_GID);

        // Replace the responder so `getent group` returns FAKE_SHARED_GID
        // (matching the synthesised dir gid) AND the `git config --get
        // core.sharedRepository` probe returns 'group'. The apply call
        // MUST NOT run -- enforce by throwing if it's invoked. The
        // server-side safe.directory bootstrap (Issue #853) is a separate,
        // unrelated runAsUser call and MUST be permitted (it always runs
        // in multi-user mode regardless of the shared-repo apply state).
        runAsUserMock.responder.fn = async (opts) => {
          if (opts.command.startsWith('getent group ')) {
            return {
              stdout: `agent-console-users:x:${FAKE_SHARED_GID}:agentconsole\n`,
              stderr: '',
              exitCode: 0,
              timedOut: false,
              cwdFailed: false,
            };
          }
          if (opts.command.includes('--get core.sharedRepository')) {
            return {
              stdout: 'group\n',
              stderr: '',
              exitCode: 0,
              timedOut: false, cwdFailed: false,
            };
          }
          if (opts.command.includes('safe.directory')) {
            // Server-side safe.directory bootstrap (Issue #853); permitted.
            return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
          }
          throw new Error(
            `apply should not run when already configured; got command: ${opts.command}`,
          );
        };

        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        expect(repo.path).toBe(TEST_REPO_DIR);

        // Three runAsUser calls -- the `getent` resolve + the
        // `git config --get core.sharedRepository` probe + the server-side
        // safe.directory bootstrap (Issue #853) -- AND no apply call. The
        // probe-first contract ensures we tightly assert the idempotent-skip
        // path was actually taken (not bypassed early).
        expect(runAsUserMock.calls.length).toBe(3);
        // The safe.directory bootstrap runs FIRST (it precedes every server-run
        // git probe), then the shared-group lookup, then the config probe.
        expect(runAsUserMock.calls[0].command).toContain('safe.directory');
        expect(runAsUserMock.calls[1].command).toContain('getent group ');
        expect(runAsUserMock.calls[2].command).toContain('--get core.sharedRepository');
        const applyCalls = runAsUserMock.calls.filter((c) =>
          c.command.includes('chgrp -R '),
        );
        expect(applyCalls.length).toBe(0);
      });

      it('registration succeeds with a warn log when apply hits permission denied', async () => {
        process.env.AUTH_MODE = 'multi-user';

        // Simulate the chgrp / chmod failing because the server does not
        // own the repo (chmod g+rwxs and chgrp would emit EPERM). The
        // production code logs a WARN containing the manual remediation
        // commands and proceeds with registration.
        runAsUserMock.responder.fn = async (opts) => {
          if (opts.command.startsWith('getent group ')) {
            return {
              stdout: `agent-console-users:x:${FAKE_SHARED_GID}:agentconsole\n`,
              stderr: '',
              exitCode: 0,
              timedOut: false,
              cwdFailed: false,
            };
          }
          if (opts.command.includes('--get core.sharedRepository')) {
            return { stdout: '', stderr: '', exitCode: 1, timedOut: false, cwdFailed: false };
          }
          // Apply: simulate EPERM from chgrp.
          return {
            stdout: '',
            stderr: `chgrp: changing group of '${TEST_REPO_DIR}/.git': Operation not permitted`,
            exitCode: 1,
            timedOut: false,
            cwdFailed: false,
          };
        };

        const manager = await getRepositoryManager();
        // Must not throw -- registration succeeds even when auto-apply
        // cannot fully configure the repo.
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        // The DB record was still saved.
        const savedRepos = await repositoryRepository.findAll();
        expect(savedRepos.length).toBe(1);
        expect(savedRepos[0].path).toBe(TEST_REPO_DIR);
        expect(savedRepos[0].id).toBe(repo.id);

        // Verify the apply step was attempted (so this test fails if the
        // multi-user branch is removed). The apply call is identified by
        // the `chgrp` substring.
        const applyCalls = runAsUserMock.calls.filter((c) =>
          c.command.includes('chgrp -R '),
        );
        expect(applyCalls.length).toBe(1);

        // The WARN-log embeds `buildManualFallbackCommands(...)` as a
        // structured array operators can copy-paste. Assert the exported
        // helper produces a non-empty list and that every command shape
        // present in the docs section is in the output. This pins the
        // contract the production WARN log delivers without depending on
        // pino-internal log-capture plumbing.
        const fallback = buildManualFallbackCommands(TEST_REPO_DIR, `${TEST_REPO_DIR}/.git`, 'agent-console-users');
        expect(fallback.length).toBe(4);
        expect(fallback.some((c) => c.includes('config core.sharedRepository group'))).toBe(true);
        expect(fallback.some((c) => c.includes('chmod g+rwxs'))).toBe(true);
        expect(fallback.some((c) => c.includes('chmod -R g+rw'))).toBe(true);
        expect(fallback.some((c) => c.includes('chgrp -R agent-console-users'))).toBe(true);
      });

      it('quotes the repository path and the git directory when they contain a space or shell metacharacters', () => {
        const repoPath = '/srv/my repo$;x';
        const gitDir = `${repoPath}/.git`;
        const fallback = buildManualFallbackCommands(repoPath, gitDir, 'agent-console-users');
        const quotedGitDir = `'${gitDir}'`;
        expect(fallback).toContain(`sudo -u agentconsole git -C '${repoPath}' config core.sharedRepository group`);
        expect(fallback).toContain(`sudo find ${quotedGitDir} -type d -exec chmod g+rwxs {} +`);
        expect(fallback).toContain(`sudo chmod -R g+rw ${quotedGitDir}`);
        expect(fallback).toContain(`sudo chgrp -R agent-console-users ${quotedGitDir}`);
        // No command carries either path unquoted.
        expect(fallback.some((c) => c.includes(` ${repoPath}`))).toBe(false);
      });

      it('quotes a bare source whose repository path is its git directory', () => {
        const bare = '/srv/my repo$;x.git';
        const fallback = buildManualFallbackCommands(bare, bare, 'agent-console-users');
        const quoted = `'${bare}'`;
        expect(fallback[0]).toBe(`sudo -u agentconsole git -C ${quoted} config core.sharedRepository group`);
        expect(fallback).toContain(`sudo chmod -R g+rw ${quoted}`);
        expect(fallback.some((c) => c.includes(` ${bare}`))).toBe(false);
      });

      it('honours AGENT_CONSOLE_SERVICE_GROUP override for the chgrp target group', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const originalGroup = process.env.AGENT_CONSOLE_SERVICE_GROUP;
        process.env.AGENT_CONSOLE_SERVICE_GROUP = 'custom-shared-group';
        try {
          const manager = await getRepositoryManager();
          await manager.registerRepository(TEST_REPO_DIR);

          // The runAsUser command should reference the overridden group in
          // BOTH legs: the `getent group` lookup and the apply chain.
          const getentCalls = runAsUserMock.calls.filter((c) =>
            c.command.startsWith('getent group '),
          );
          expect(getentCalls.length).toBe(1);
          expect(getentCalls[0].command).toContain(`'custom-shared-group'`);

          const applyCalls = runAsUserMock.calls.filter((c) =>
            c.command.includes('chgrp -R '),
          );
          expect(applyCalls.length).toBe(1);
          expect(applyCalls[0].command).toContain(
            `chgrp -R 'custom-shared-group' '${TEST_REPO_DIR}/.git'`,
          );

          // The fallback helper also threads the override through.
          const fallback = buildManualFallbackCommands(TEST_REPO_DIR, `${TEST_REPO_DIR}/.git`, 'custom-shared-group');
          expect(fallback.some((c) => c.includes('chgrp -R custom-shared-group'))).toBe(true);
        } finally {
          if (originalGroup === undefined) {
            delete process.env.AGENT_CONSOLE_SERVICE_GROUP;
          } else {
            process.env.AGENT_CONSOLE_SERVICE_GROUP = originalGroup;
          }
        }
      });
    });

    // Issue #853: bootstrap safe.directory into the SERVER's gitconfig at
    // registration so subsequent server-initiated git operations (listWorktrees,
    // getRemoteUrl, fetch, ...) against an operator-cloned source repo do not
    // hit `fatal: detected dubious ownership`. Mirror of #838 / PR #843 for the
    // per-user side but with `username: null`.
    describe('multi-user mode server-side safe.directory bootstrap (Issue #853)', () => {
      let originalAuthMode: string | undefined;

      const FAKE_SHARED_GID = 9876;

      // Same default responder as the #845 block: `getent` returns the
      // synthetic shared gid, everything else returns success. The new
      // safe.directory bootstrap call will land in the catch-all branch
      // (success).
      function defaultResponder(opts: RunAsUserOpts): Promise<RunAsUserResult> {
        if (opts.command.startsWith('getent group ')) {
          return Promise.resolve({
            stdout: `agent-console-users:x:${FAKE_SHARED_GID}:agentconsole\n`,
            stderr: '',
            exitCode: 0,
            timedOut: false,
            cwdFailed: false,
          });
        }
        return Promise.resolve({
          stdout: '',
          stderr: '',
          exitCode: 0,
          timedOut: false, cwdFailed: false,
        });
      }

      beforeEach(() => {
        originalAuthMode = process.env.AUTH_MODE;
        runAsUserMock.responder.fn = defaultResponder;
      });

      afterEach(() => {
        if (originalAuthMode === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthMode;
        }
      });

      it('invokes a single server-side safe.directory bootstrap call in multi-user mode', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const manager = await getRepositoryManager();

        await manager.registerRepository(TEST_REPO_DIR);

        // Exactly one bootstrap call -- identified by the `safe.directory`
        // substring -- should have been issued. The command shape is the
        // idempotent grep-guarded `git config --global --add` pattern that
        // mirrors `bootstrapSafeDirectoryForUser` in worktree-service.ts.
        const bootstrapCalls = runAsUserMock.calls.filter((c) =>
          c.command.includes('safe.directory'),
        );
        expect(bootstrapCalls.length).toBe(1);
        const bootstrap = bootstrapCalls[0];
        // Run as the SERVER process (username: null) -- writing the server's
        // own gitconfig, not a user's. This is the distinguishing
        // characteristic versus #838's per-user bootstrap.
        expect(bootstrap.username).toBeNull();
        // Idempotent guard: the grep -Fxq check against the existing
        // entries, with a conditional `git config --global --add` only when
        // the value is missing. The repo path is shell-escaped via single
        // quotes by `shellEscape`.
        expect(bootstrap.command).toContain(
          `git config --global --get-all safe.directory`,
        );
        expect(bootstrap.command).toContain(`grep -Fxq '${TEST_REPO_DIR}'`);
        expect(bootstrap.command).toContain(
          `LC_ALL=C git config --global --add safe.directory '${TEST_REPO_DIR}'`,
        );
      });

      it('takes its turn among the other writes to the server account\'s git config', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const manager = await getRepositoryManager();
        let release = () => {};
        const held = writeAccountGitConfig(
          os.userInfo().username,
          () =>
            new Promise<RunAsUserResult>((resolve) => {
              release = () => resolve({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false });
            }),
        );
        const bootstraps = () => runAsUserMock.calls.filter((c) => c.command.includes('safe.directory'));

        const registration = manager.registerRepository(TEST_REPO_DIR);
        await Bun.sleep(50);
        expect(bootstraps()).toHaveLength(0);
        release();

        await Promise.all([held, registration]);
        expect(bootstraps()).toHaveLength(1);
      });

      it('tries the server\'s write again while the config file is locked', async () => {
        process.env.AUTH_MODE = 'multi-user';
        let attempts = 0;
        runAsUserMock.responder.fn = async (opts) => {
          if (opts.command.includes('safe.directory') && attempts++ === 0) {
            const stderr = 'error: could not lock config file /home/server/.gitconfig: File exists\n';
            return { stdout: '', stderr, exitCode: 255, timedOut: false, cwdFailed: false };
          }
          return defaultResponder(opts);
        };
        const manager = await getRepositoryManager();

        await manager.registerRepository(TEST_REPO_DIR);

        expect(attempts).toBe(2);
      });

      it('does not invoke the safe.directory bootstrap in single-user mode', async () => {
        delete process.env.AUTH_MODE;
        const manager = await getRepositoryManager();

        await manager.registerRepository(TEST_REPO_DIR);

        // Single-user mode: neither the #845 apply chain nor the #853
        // bootstrap should fire. The entire multi-user branch is gated on
        // AUTH_MODE.
        expect(isMultiUserAuthMode()).toBe(false);
        expect(runAsUserMock.calls.length).toBe(0);
      });

      it('registration succeeds with a warn log when the bootstrap returns non-zero', async () => {
        process.env.AUTH_MODE = 'multi-user';

        // Replace the responder so the safe.directory bootstrap returns
        // non-zero (e.g. the server's gitconfig is read-only, or the inner
        // grep pipeline produced an unexpected exit code). Other commands
        // (getent / chgrp apply) keep default success behaviour so the test
        // isolates the bootstrap failure.
        runAsUserMock.responder.fn = async (opts) => {
          if (opts.command.startsWith('getent group ')) {
            return {
              stdout: `agent-console-users:x:${FAKE_SHARED_GID}:agentconsole\n`,
              stderr: '',
              exitCode: 0,
              timedOut: false,
              cwdFailed: false,
            };
          }
          if (opts.command.includes('safe.directory')) {
            return {
              stdout: '',
              stderr: 'error: could not lock config file /home/agentconsole/.gitconfig: Permission denied',
              exitCode: 255,
              timedOut: false, cwdFailed: false,
            };
          }
          // chgrp apply etc.: success
          return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
        };

        const manager = await getRepositoryManager();
        // Must not throw -- bootstrap failure is non-fatal so registration
        // proceeds. The contract mirrors the #845 apply chain's
        // failure-tolerance: warn + continue rather than abort.
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        // The DB record was still saved.
        const savedRepos = await repositoryRepository.findAll();
        expect(savedRepos.length).toBe(1);
        expect(savedRepos[0].path).toBe(TEST_REPO_DIR);
        expect(savedRepos[0].id).toBe(repo.id);

        // Verify the bootstrap was actually attempted (so this test fails
        // if the bootstrap call site is removed from registerRepository).
        const bootstrapCalls = runAsUserMock.calls.filter((c) =>
          c.command.includes('safe.directory'),
        );
        expect(bootstrapCalls.length).toBe(1);
      });
    });
  });

  describe('unregisterRepository', () => {
    it('should unregister existing repository', async () => {
      const manager = await getRepositoryManager();

      const repo = await manager.registerRepository(TEST_REPO_DIR);
      const result = await manager.unregisterRepository(repo.id);

      expect(result).toBe(true);
      expect(manager.getRepository(repo.id)).toBeUndefined();
    });

    it('should return false for non-existent repository', async () => {
      const manager = await getRepositoryManager();

      const result = await manager.unregisterRepository('non-existent-id');
      expect(result).toBe(false);
    });

    it('should persist unregistration via repository', async () => {
      const manager = await getRepositoryManager();

      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await manager.unregisterRepository(repo.id);

      // Check persisted data in the SQLite repository
      const savedRepos = await repositoryRepository.findAll();
      expect(savedRepos.length).toBe(0);
    });

    it('threads requestUsername into the CLEANUP_REPOSITORY job payload (Issue #884)', async () => {
      // Backend half of #871: the DELETE route resolves authUser.username and
      // hands it to unregisterRepository(); the handler then uses it to
      // elevate the recursive rm under multi-user mode.
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);

      await manager.unregisterRepository(repo.id, 'alice');

      // Read the persisted job back from the test JobQueue (which is the
      // production JobQueue against an in-memory SQLite). The payload column
      // is JSON-encoded; decode and assert the requestUsername field.
      const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
      expect(jobs.length).toBe(1);
      const payload = JSON.parse(jobs[0]!.payload) as {
        repoDir: string;
        requestUsername: string | null;
      };
      expect(payload.requestUsername).toBe('alice');
      expect(payload.repoDir).toContain('test-org');
    });

    it('defaults requestUsername to null when not provided (back-compat)', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);

      // Call site that does not pass requestUsername (e.g., a non-route
      // caller). The payload field should be null, which the handler reads
      // as "use the historical direct fs.rm path".
      await manager.unregisterRepository(repo.id);

      const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
      expect(jobs.length).toBe(1);
      const payload = JSON.parse(jobs[0]!.payload) as {
        repoDir: string;
        requestUsername: string | null;
      };
      expect(payload.requestUsername).toBeNull();
    });

    // =========================================================================
    // Issue #905: extraDir payload field driven by `removeSourceRepo` opts +
    // the path-prefix guard against getSourceReposDir().
    // =========================================================================

    describe('extraDir CLEANUP_REPOSITORY payload (Issue #905)', () => {
      let originalSourceReposDir: string | undefined;

      beforeEach(() => {
        originalSourceReposDir = process.env.AGENT_CONSOLE_SOURCE_REPOS_DIR;
      });

      afterEach(() => {
        if (originalSourceReposDir === undefined) {
          delete process.env.AGENT_CONSOLE_SOURCE_REPOS_DIR;
        } else {
          process.env.AGENT_CONSOLE_SOURCE_REPOS_DIR = originalSourceReposDir;
        }
      });

      it('passes extraDir=null when opts.removeSourceRepo is unset (back-compat)', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        await manager.unregisterRepository(repo.id, 'alice');

        const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
        expect(jobs.length).toBe(1);
        const payload = JSON.parse(jobs[0]!.payload) as {
          repoDir: string;
          requestUsername: string | null;
          extraDir: string | null;
        };
        expect(payload.extraDir).toBeNull();
      });

      it('passes extraDir=repoPath when removeSourceRepo=true and path is under source-repos dir', async () => {
        // Place the registered repo INSIDE the configured source-repos dir.
        // memfs honours `mkdirSync` + `writeFileSync`, and the
        // registerRepository fast-paths check `access(repoPath)` + `access(.git)`.
        const sourceReposDir = path.join(TEST_CONFIG_DIR, 'my-source-repos');
        process.env.AGENT_CONSOLE_SOURCE_REPOS_DIR = sourceReposDir;
        const clonedRepoPath = path.join(sourceReposDir, 'owner', 'cloned-repo');
        const clonedRepoFiles = createMockGitRepoFiles(clonedRepoPath);
        for (const [filePath, content] of Object.entries(clonedRepoFiles)) {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, content);
        }

        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(clonedRepoPath);

        await manager.unregisterRepository(repo.id, 'alice', { removeSourceRepo: true });

        const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
        expect(jobs.length).toBe(1);
        const payload = JSON.parse(jobs[0]!.payload) as {
          repoDir: string;
          requestUsername: string | null;
          extraDir: string | null;
        };
        expect(payload.extraDir).toBe(clonedRepoPath);
        expect(payload.requestUsername).toBe('alice');
      });

      it('passes extraDir=null when removeSourceRepo=true but path is OUTSIDE source-repos dir (path-guard)', async () => {
        // Path-guard: even if the request body asks for source-repo removal,
        // a registered repo OUTSIDE the configured source-repos dir must
        // NOT have its path forwarded as extraDir. Defends against tampered
        // request bodies hitting an arbitrary path.
        process.env.AGENT_CONSOLE_SOURCE_REPOS_DIR = path.join(TEST_CONFIG_DIR, 'other-source-repos');

        const manager = await getRepositoryManager();
        // TEST_REPO_DIR is /test/repo, outside /test/config/other-source-repos.
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        await manager.unregisterRepository(repo.id, 'alice', { removeSourceRepo: true });

        const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
        expect(jobs.length).toBe(1);
        const payload = JSON.parse(jobs[0]!.payload) as {
          repoDir: string;
          requestUsername: string | null;
          extraDir: string | null;
        };
        expect(payload.extraDir).toBeNull();
      });
    });

    // =========================================================================
    // Issue #1301: consolidated repository-in-use gate (S0). The direct-call
    // bug-polarity test (T0a) proves `unregisterRepository` itself refuses
    // when a PERSISTED (not in-memory) worktree session is attached -- this
    // is the gap the route's independently-written duplicate check used to
    // shield. See `RepositoryManager.assertRepositoryNotInUse`.
    // =========================================================================

    describe('repository-in-use gate for persisted sessions (Issue #1301)', () => {
      it('refuses to unregister when a persisted (inactive) session is attached, and enqueues no cleanup job', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        // No in-memory session; only the "inactive" callback reports a
        // persisted worktree session for this repo. Before the S0 fix,
        // `unregisterRepository` only consulted `getSessionsUsingRepository`
        // (active/in-memory) and would proceed straight to cleanup.
        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [],
          getInactiveSessionsUsingRepository: async () => [
            { id: 'paused-1', title: 'Paused worktree' },
          ],
        });

        await expect(manager.unregisterRepository(repo.id)).rejects.toMatchObject({
          name: 'RepositoryInUseError',
        });

        // The repository must still be registered (no destructive cleanup
        // was enqueued or applied).
        expect(manager.getRepository(repo.id)).toBeDefined();
        const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
        expect(jobs.length).toBe(0);
      });

      it('proceeds when neither active nor inactive callbacks report any session', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [],
          getInactiveSessionsUsingRepository: async () => [],
        });

        const result = await manager.unregisterRepository(repo.id);
        expect(result).toBe(true);
        expect(manager.getRepository(repo.id)).toBeUndefined();
      });

      // Invariant-preservation: assertRepositoryNotInUse's message composition
      // (the count, the three-branch "(active)" / "(inactive)" / "(N active, M
      // inactive)" details ternary, and the name-joining) moved unchanged from
      // routes/repositories.ts's DELETE handler into RepositoryManager during
      // the S0 consolidation -- an acceptance-check review found it had no
      // direct coverage anywhere in that move. A broken implementation here
      // (a wrong plural, a swapped active/inactive order in the details
      // branch, or a broken name-join) would still pass every other test in
      // this file, since those only assert `RepositoryInUseError` type /
      // rejection and never inspect the composed message content. These four
      // tests call `assertRepositoryNotInUse` directly (not through
      // `unregisterRepository`) and pin the exact string for each branch.
      it('composes "(active)" details with a single active session', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [{ id: 's1', title: 'Active Session' }],
          getInactiveSessionsUsingRepository: async () => [],
        });

        await expect(manager.assertRepositoryNotInUse(repo.id)).rejects.toThrow(
          'Repository is in use by 1 session(s) (active): Active Session',
        );
      });

      it('composes "(inactive)" details with a single inactive session', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [],
          getInactiveSessionsUsingRepository: async () => [{ id: 's2', title: 'Paused' }],
        });

        await expect(manager.assertRepositoryNotInUse(repo.id)).rejects.toThrow(
          'Repository is in use by 1 session(s) (inactive): Paused',
        );
      });

      it('composes "(N active, M inactive)" details when both are present', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [{ id: 's1', title: 'Active Session' }],
          getInactiveSessionsUsingRepository: async () => [{ id: 's2', title: 'Paused' }],
        });

        await expect(manager.assertRepositoryNotInUse(repo.id)).rejects.toThrow(
          'Repository is in use by 2 session(s) (1 active, 1 inactive): Active Session, Paused',
        );
      });

      it('falls back to the session id when title is absent', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        manager.setDependencyCallbacks({
          getSessionsUsingRepository: () => [{ id: 'no-title-id' }],
          getInactiveSessionsUsingRepository: async () => [],
        });

        await expect(manager.assertRepositoryNotInUse(repo.id)).rejects.toThrow(
          'Repository is in use by 1 session(s) (active): no-title-id',
        );
      });
    });

    // =========================================================================
    // Issue #1301: session-data cleanup targets (S1-S4). Verifies the
    // CLEANUP_REPOSITORY payload carries `sessionDataDirs` and that the real
    // job handler removes the flat-shape session-data tree alongside the
    // org/repo worktree directory (the orphan-leak bug).
    // =========================================================================

    describe('session-data cleanup (Issue #1301)', () => {
      it('removes the flat-shape session-data dir alongside the org/repo dir when they differ (bug-polarity)', async () => {
        // beforeEach() already mocks getOrgRepoFromPath -> 'test-org/repo',
        // which differs from repo.name ('repo', the basename of
        // TEST_REPO_DIR) -- reproducing the remote-backed-repo divergence
        // between repoDir (org/repo shape) and the session-data slug
        // (repo.name shape).
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        expect(repo.name).toBe('repo');

        // Pre-existing flat-shape session-data tree at the canonical slug
        // (repo.name = 'repo'), simulating an orphaned outputs/ dir left
        // over from prior sessions against this repository.
        const sessionDataDir = path.join(TEST_CONFIG_DIR, 'repositories', 'repo', 'outputs');
        fs.mkdirSync(sessionDataDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDataDir, 'marker'), 'x');

        // Also populate the org/repo worktree dir (repoDir) with a marker so
        // its removal assertion below is a positive proof, not a vacuous
        // pass against a directory that never existed.
        const repoWorktreeDir = path.join(TEST_CONFIG_DIR, 'repositories', 'test-org', 'repo');
        fs.mkdirSync(repoWorktreeDir, { recursive: true });
        fs.writeFileSync(path.join(repoWorktreeDir, 'marker'), 'y');

        await manager.unregisterRepository(repo.id);
        await runLatestCleanupRepositoryJob();

        // The org/repo worktree dir is gone (repoDir).
        expect(fs.existsSync(repoWorktreeDir)).toBe(false);
        // The flat-shape session-data dir is ALSO gone -- this is the fix;
        // before it, this directory was never referenced by the payload and
        // would survive unregistration forever.
        expect(fs.existsSync(sessionDataDir)).toBe(false);
        // The now-empty org-parent dir is removed too (S4).
        expect(fs.existsSync(path.join(TEST_CONFIG_DIR, 'repositories', 'test-org'))).toBe(false);
      });

      it('does not double-delete or error when the org/repo dir and session-data slug coincide (local-only repo)', async () => {
        // Local-only repo: deriveRepositorySlug falls back to path.basename,
        // so repoDir's basename equals repo.name -- the canonical
        // session-data slug and the repoDir org-component collapse to the
        // same directory.
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation((_repoPath: string, fallback: string) => Promise.resolve(fallback));

        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        expect(repo.name).toBe('repo');

        const sessionDataDir = path.join(TEST_CONFIG_DIR, 'repositories', 'repo', 'outputs');
        fs.mkdirSync(sessionDataDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDataDir, 'marker'), 'x');

        await manager.unregisterRepository(repo.id);
        await expect(runLatestCleanupRepositoryJob()).resolves.toBeUndefined();

        expect(fs.existsSync(path.join(TEST_CONFIG_DIR, 'repositories', 'repo'))).toBe(false);
      });

      // CodeRabbit finding on PR #1328: cleanupRepositoryData derived the
      // slug once for `repoDir` and buildSessionDataCleanupTargets derived
      // it again independently for `sessionDataDirs` -- two reads of the
      // same value, and a chance for them to disagree if git state changed
      // between the two. This is the exact defect Issue #1300 exists to
      // fix, surviving inside the fix. Assert single-derivation directly:
      // the already-captured orgRepo is threaded through the builder's
      // `deriveSlug` injection point, so the underlying helper is called
      // exactly once per unregister, not twice.
      it('derives the org/repo slug exactly once per unregister, threading it into both cleanup targets', async () => {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('test-org/repo'));

        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        mockGit.deriveRepositorySlug.mockClear();

        await manager.unregisterRepository(repo.id);

        expect(mockGit.deriveRepositorySlug).toHaveBeenCalledTimes(1);
        expect(mockGit.deriveRepositorySlug).toHaveBeenCalledWith(repo.path, path.basename(repo.path));
      });
    });

    describe('recorded old-slug directories and the claim guard (unregister removal set)', () => {
      const reposDir = () => path.join(TEST_CONFIG_DIR, 'repositories');

      async function addWorktreeRow(repositoryId: string, worktreePath: string, indexNumber = 1): Promise<void> {
        await new SqliteWorktreeRepository(getDatabase()).save({
          id: `wt-row-${repositoryId}-${indexNumber}`,
          repositoryId,
          path: worktreePath,
          indexNumber,
          createdAt: new Date().toISOString(),
        });
      }

      async function addSessionRow(repositoryId: string, dataScopeSlug: string, id = `sess-${repositoryId}-${dataScopeSlug}`): Promise<void> {
        await new SqliteSessionRepository(getDatabase()).save({
          id,
          type: 'worktree',
          locationPath: '/tmp/session-location',
          repositoryId,
          worktreeId: 'main',
          createdAt: new Date().toISOString(),
          workers: [],
          dataScope: 'repository',
          dataScopeSlug,
        });
      }

      async function latestCleanupPayload(excludeJobIds: string[] = []): Promise<{ id: string; payload: CleanupRepositoryPayload }> {
        const jobs = (await testJobQueue!.getJobs({ type: 'cleanup:repository' })).filter(
          (j) => !excludeJobIds.includes(j.id),
        );
        expect(jobs).toHaveLength(1);
        return { id: jobs[0]!.id, payload: JSON.parse(jobs[0]!.payload) as CleanupRepositoryPayload };
      }

      // Reach: dropping the worktree-derived set (extraRepoDirs never populated)
      // fails this test (and only the extraRepoDirs assertions in it).
      it('carries the directory an old-slug worktree row was placed under, and ignores the main-checkout row', async () => {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('org/new'));
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        await addWorktreeRow(repo.id, path.join(reposDir(), 'org', 'old', 'worktrees', 'wt-001-x'), 1);
        await addWorktreeRow(repo.id, TEST_REPO_DIR, 2);
        await addWorktreeRow(repo.id, path.join(reposDir(), 'org', 'new', 'worktrees', 'wt-003-z'), 3);

        await manager.unregisterRepository(repo.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.repoDir).toBe(path.join(reposDir(), 'org', 'new'));
        expect(payload.extraRepoDirs).toEqual([path.join(reposDir(), 'org', 'old')]);
      });

      it('leaves extraRepoDirs unset when the repository has no worktree rows (today\'s payload)', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);

        await manager.unregisterRepository(repo.id);

        const { payload } = await latestCleanupPayload();
        expect('extraRepoDirs' in payload).toBe(false);
      });

      it('skips a recorded old-slug directory that another registered repository claims by worktree row', async () => {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation((p: string, fb: string) =>
          Promise.resolve(p === TEST_REPO_DIR ? 'org/new' : fb),
        );
        fs.mkdirSync('/y/other/.git', { recursive: true });
        fs.writeFileSync('/y/other/.git/HEAD', 'ref: refs/heads/main');
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        const other = await manager.registerRepository('/y/other');
        const oldDir = path.join(reposDir(), 'org', 'old');
        await addWorktreeRow(repo.id, path.join(oldDir, 'worktrees', 'wt-001-x'), 1);
        await addWorktreeRow(other.id, path.join(oldDir, 'worktrees', 'wt-001-y'), 1);

        await manager.unregisterRepository(repo.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.extraRepoDirs ?? []).not.toContain(oldDir);
      });

      // Reach: removing the claim guard (claimedDirs not passed to the builder)
      // fails the registered-B half of this test; the control half passes
      // either way, which is what makes the failing half attributable.
      it('does not address another registered repository\'s flat directory, and does when that repository is not registered (control)', async () => {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation((p: string, fb: string) =>
          Promise.resolve(p === '/x/foo' ? 'org/foo' : fb),
        );
        for (const root of ['/x/foo', '/y/foo']) {
          fs.mkdirSync(`${root}/.git`, { recursive: true });
          fs.writeFileSync(`${root}/.git/HEAD`, 'ref: refs/heads/main');
        }
        const flatDir = path.join(reposDir(), 'foo');
        fs.mkdirSync(path.join(flatDir, 'outputs'), { recursive: true });

        const manager = await getRepositoryManager();

        // Control: only A registered -> the flat basename directory IS a target.
        const a1 = await manager.registerRepository('/x/foo');
        await manager.unregisterRepository(a1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.sessionDataDirs).toContain(flatDir);

        // Measured case: B (checkout /y/foo, no remote, slug 'foo') is registered.
        const a2 = await manager.registerRepository('/x/foo');
        await manager.registerRepository('/y/foo');
        await manager.unregisterRepository(a2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.sessionDataDirs).not.toContain(flatDir);
        expect(guarded.payload.extraRepoDirs ?? []).not.toContain(flatDir);
        expect(guarded.payload.repoDir).toBe(path.join(reposDir(), 'org', 'foo'));
      });

      // Reach: always setting repoDir to the canonical path string (ignoring
      // the claim) fails the claimed half of this test; the control half
      // passes either way.
      it('sets repoDir to null when another registered repository claims the canonical directory (same remote registered twice), and to the path otherwise (control)', async () => {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('org/shared'));
        fs.mkdirSync('/y/twin/.git', { recursive: true });
        fs.writeFileSync('/y/twin/.git/HEAD', 'ref: refs/heads/main');
        const sharedDir = path.join(reposDir(), 'org', 'shared');
        const manager = await getRepositoryManager();

        // Control: only one registered -> repoDir is the string path.
        const solo = await manager.registerRepository(TEST_REPO_DIR);
        await manager.unregisterRepository(solo.id);
        const control = await latestCleanupPayload();
        expect(control.payload.repoDir).toBe(sharedDir);

        // Measured case: the twin (same remote, same slug) stays registered.
        const first = await manager.registerRepository(TEST_REPO_DIR);
        await manager.registerRepository('/y/twin');
        await addWorktreeRow(first.id, path.join(sharedDir, 'worktrees', 'wt-001-x'), 1);
        await manager.unregisterRepository(first.id);
        const claimed = await latestCleanupPayload([control.id]);
        expect(claimed.payload.repoDir).toBeNull();
        expect(claimed.payload.sessionDataDirs ?? []).not.toContain(sharedDir);
        expect(claimed.payload.extraRepoDirs ?? []).not.toContain(sharedDir);
      });
      function makeGitDir(root: string): void {
        fs.mkdirSync(`${root}/.git`, { recursive: true });
        fs.writeFileSync(`${root}/.git/HEAD`, 'ref: refs/heads/main');
      }

      function mockSlugs(slugs: Record<string, string>): void {
        mockGit.deriveRepositorySlug.mockReset();
        mockGit.deriveRepositorySlug.mockImplementation((p: string, fb: string) =>
          Promise.resolve(slugs[p] ?? fb),
        );
      }

      // Reach: building the claim input from this.getAllRepositories() (the
      // loaded map) instead of this.repository.findAll() fails the claimed half
      // of this test; the control half passes either way.
      it('counts a persisted repository whose checkout is missing as a claimant (not loaded, still registered)', async () => {
        mockSlugs({});
        makeGitDir('/a/a');
        const oldDir = path.join(reposDir(), 'org', 'old');
        // B is persisted but its checkout path does not exist, so initialize()
        // leaves it out of the in-memory map.
        const manager = await getRepositoryManager([
          { id: 'repo-b', name: 'b', path: '/gone/b', createdAt: new Date().toISOString(), orchestratorSessionIds: [], clonedSourceRepoPath: null },
        ]);

        // Control: B has no worktree row under org/old -> the directory IS carried.
        const a1 = await manager.registerRepository('/a/a');
        await addWorktreeRow(a1.id, path.join(oldDir, 'worktrees', 'wt-001-a'), 1);
        await manager.unregisterRepository(a1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.extraRepoDirs).toEqual([oldDir]);

        // Measured case: B's own worktree row lives under org/old.
        await addWorktreeRow('repo-b', path.join(oldDir, 'worktrees', 'wt-001-b'), 1);
        const a2 = await manager.registerRepository('/a/a');
        await addWorktreeRow(a2.id, path.join(oldDir, 'worktrees', 'wt-001-a'), 1);
        await manager.unregisterRepository(a2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.extraRepoDirs ?? []).not.toContain(oldDir);
      });

      // Reach: deleting claim (d) in findClaimedRepositoryDirs (the other
      // registration's own checkout path) fails the claimed half; the control
      // half passes either way. B's derived slug and basename are neither
      // org/old nor under it, so claims (a)-(c) cannot protect the directory.
      it('counts another registration whose checkout sits under the directory as a claimant (claim d)', async () => {
        const oldDir = path.join(reposDir(), 'org', 'old');
        const bCheckout = path.join(oldDir, 'worktrees', 'wt-a');
        mockSlugs({ '/a/a': 'org/new', [bCheckout]: 'other/b' });
        makeGitDir('/a/a');
        makeGitDir(bCheckout);
        const manager = await getRepositoryManager();

        // Control: B not registered -> the directory IS carried.
        const a1 = await manager.registerRepository('/a/a');
        await addWorktreeRow(a1.id, path.join(oldDir, 'worktrees', 'wt-a'), 1);
        await manager.unregisterRepository(a1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.extraRepoDirs).toEqual([oldDir]);

        // Measured case: B's checkout is the worktree path, with no rows of its own.
        await manager.registerRepository(bCheckout);
        const a2 = await manager.registerRepository('/a/a');
        await addWorktreeRow(a2.id, path.join(oldDir, 'worktrees', 'wt-a'), 1);
        await manager.unregisterRepository(a2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect('extraRepoDirs' in guarded.payload).toBe(false);
      });

      // Reach: replacing isProtectedByClaim with claimedDirs.has(dir) at the
      // basename-candidate site (session-data-cleanup-candidates.ts) fails the
      // registered half; the control half passes either way.
      it('does not return an org-level directory that is an ancestor of another repository\'s directory (checkout basename equals org name)', async () => {
        mockSlugs({ '/x/x': 'x/x', '/s/y': 'x/y' });
        makeGitDir('/x/x');
        makeGitDir('/s/y');
        const orgDir = path.join(reposDir(), 'x');
        fs.mkdirSync(path.join(orgDir, 'y', 'outputs'), { recursive: true });
        const manager = await getRepositoryManager();

        // Control: sibling x/y not registered -> repositories/x IS a target.
        const r1 = await manager.registerRepository('/x/x');
        await manager.unregisterRepository(r1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.sessionDataDirs).toContain(orgDir);

        // Measured case: sibling slug x/y registered.
        const r2 = await manager.registerRepository('/x/x');
        await manager.registerRepository('/s/y');
        await manager.unregisterRepository(r2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.sessionDataDirs).not.toContain(orgDir);
        expect(guarded.payload.repoDir).toBe(path.join(orgDir, 'x'));
      });

      // Claim (e). Reach: deleting the session-slug loop in findClaimedRepositoryDirs
      // fails the claimed half; the control half passes either way. Putting the
      // claim into `point` instead of `subtree` also fails it (the target is a
      // descendant of the claimed directory).
      it('does not return the canonical directory when another registration has a session row frozen under its basename (claim e), and does without that row (control)', async () => {
        mockSlugs({ '/y/x': 'org/x', '/r/r': 'x/messages' });
        makeGitDir('/r/r');
        makeGitDir('/y/x');
        const target = path.join(reposDir(), 'x', 'messages');
        const manager = await getRepositoryManager();
        const b = await manager.registerRepository('/y/x');

        // Control: B has no session row -> the canonical directory IS carried.
        const r1 = await manager.registerRepository('/r/r');
        await manager.unregisterRepository(r1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.repoDir).toBe(target);

        // Measured case: B has a repository-scope session row with slug 'x'.
        await addSessionRow(b.id, 'x');
        const r2 = await manager.registerRepository('/r/r');
        await manager.unregisterRepository(r2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.repoDir).toBeNull();
      });

      // Claim (e) from the claim columns only. Reach: reading the rows through
      // SessionRepository.findAll() (which skips a session whose worker row cannot
      // be hydrated) fails the claimed half; the control half passes either way.
      it('still counts a session row that cannot be hydrated as a claimant (claim e, corrupted worker row), and does without that row (control)', async () => {
        mockSlugs({ '/y/x': 'org/x', '/r/r': 'x/messages' });
        makeGitDir('/r/r');
        makeGitDir('/y/x');
        const target = path.join(reposDir(), 'x', 'messages');
        const manager = await getRepositoryManager();
        const b = await manager.registerRepository('/y/x');

        // Control: B has no session row -> the canonical directory IS carried.
        const r1 = await manager.registerRepository('/r/r');
        await manager.unregisterRepository(r1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.repoDir).toBe(target);

        // Measured case: B's session row records slug 'x' but its worker row is corrupt.
        await addSessionRow(b.id, 'x');
        await getDatabase()
          .insertInto('workers')
          .values({
            id: 'corrupted-worker',
            session_id: `sess-${b.id}-x`,
            type: 'agent',
            name: 'Agent',
            created_at: new Date().toISOString(),
            pid: null,
            agent_id: null,
            base_commit: null,
          })
          .execute();
        // Fixture check: findAll() skips this session.
        expect(await new SqliteSessionRepository(getDatabase()).findAll()).toEqual([]);
        const r2 = await manager.registerRepository('/r/r');
        await manager.unregisterRepository(r2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.repoDir).toBeNull();
      });

      // Fail-closed. Reach: swallowing a reader error (treating it as no rows)
      // fails this: the row delete would go ahead.
      it('aborts the unregister before any removal when the session-slug reader throws', async () => {
        mockSlugs({});
        makeGitDir('/r/r');
        const module = await import(`../repository-manager.js?v=${++importCounter}`);
        const manager = await module.RepositoryManager.create({
          repository: repositoryRepository,
          jobQueue: testJobQueue,
          db: getDatabase(),
          runAsUserImpl: runAsUserMock.runAsUserImpl,
          listSessionDataScopeSlugs: async () => {
            throw new Error('reader boom');
          },
        });
        const r = await manager.registerRepository('/r/r');

        await expect(manager.unregisterRepository(r.id)).rejects.toThrow('reader boom');

        expect(await repositoryRepository.findAll()).toHaveLength(1);
        expect(await testJobQueue!.getJobs({ type: 'cleanup:repository' })).toHaveLength(0);
      });

      // Reach: deleting the session-slug loop fails the claimed half; the control
      // half passes either way. Equality with the claimed directory, so this stays
      // green if the claim sits in `point` (that is what manager test above is for).
      it('does not carry a recorded old-slug directory that another registration\'s session row records (claim e), and does without that row (control)', async () => {
        mockSlugs({ '/r/r': 'org/new', '/y/b': 'other/b' });
        makeGitDir('/r/r');
        makeGitDir('/y/b');
        const oldDir = path.join(reposDir(), 'org', 'old');
        const manager = await getRepositoryManager();
        const b = await manager.registerRepository('/y/b');

        // Control: B has no session row -> the directory IS carried.
        const r1 = await manager.registerRepository('/r/r');
        await addWorktreeRow(r1.id, path.join(oldDir, 'worktrees', 'wt-001-r'), 1);
        await manager.unregisterRepository(r1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.extraRepoDirs).toEqual([oldDir]);

        // Measured case: B has a session row with slug org/old, no worktree rows.
        await addSessionRow(b.id, 'org/old');
        const r2 = await manager.registerRepository('/r/r');
        await addWorktreeRow(r2.id, path.join(oldDir, 'worktrees', 'wt-001-r'), 1);
        await manager.unregisterRepository(r2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect('extraRepoDirs' in guarded.payload).toBe(false);
      });

      // Reach: claimedDirs.has(canonicalRepoDir) at the canonical site fails this.
      it('sets repoDir to null when the canonical flat directory is an ancestor of another repository\'s directory', async () => {
        mockSlugs({ '/o/proj': 'acme/project' });
        makeGitDir('/r/acme');
        makeGitDir('/o/proj');
        const manager = await getRepositoryManager();
        const r = await manager.registerRepository('/r/acme');
        await manager.registerRepository('/o/proj');

        await manager.unregisterRepository(r.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.repoDir).toBeNull();
      });

      // Reach: claimedDirs.has(dir) in the worktree-derived loop fails this.
      it('does not carry a recorded flat directory that is an ancestor of another repository\'s directory', async () => {
        mockSlugs({ '/o/svc': 'acme/service' });
        makeGitDir('/r/other');
        makeGitDir('/o/svc');
        const manager = await getRepositoryManager();
        const r = await manager.registerRepository('/r/other');
        await manager.registerRepository('/o/svc');
        await addWorktreeRow(r.id, path.join(reposDir(), 'acme', 'worktrees', 'wt-001-x'), 1);

        await manager.unregisterRepository(r.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.extraRepoDirs ?? []).not.toContain(path.join(reposDir(), 'acme'));
      });

      // Reach: removing the descendant check in isProtectedByClaim fails the
      // registered-B half; the control half passes either way.
      it('does not carry a recorded directory inside a flat repository\'s directory (target x/worktrees, other has canonical flat x), and does when that repository is not registered (control)', async () => {
        mockSlugs({ '/r/r': 'org/new' });
        makeGitDir('/r/r');
        makeGitDir('/y/x');
        const dir = path.join(reposDir(), 'x', 'worktrees');
        const row = path.join(dir, 'worktrees', 'wt-001-r');
        const manager = await getRepositoryManager();

        const r1 = await manager.registerRepository('/r/r');
        await addWorktreeRow(r1.id, row, 1);
        await manager.unregisterRepository(r1.id);
        const control = await latestCleanupPayload();
        expect(control.payload.extraRepoDirs).toEqual([dir]);

        await manager.registerRepository('/y/x');
        const r2 = await manager.registerRepository('/r/r');
        await addWorktreeRow(r2.id, row, 1);
        await manager.unregisterRepository(r2.id);
        const guarded = await latestCleanupPayload([control.id]);
        expect(guarded.payload.extraRepoDirs ?? []).not.toContain(dir);
      });

      // Reach: applying the descendant check to the point set fails this; the
      // other repository's basename claim (point) does not protect x/y.
      it('carries a recorded directory x/y when the other repository only has basename x (canonical org/x)', async () => {
        mockSlugs({ '/r/r': 'org/new', '/y/x': 'org/x' });
        makeGitDir('/r/r');
        makeGitDir('/y/x');
        const dir = path.join(reposDir(), 'x', 'y');
        const manager = await getRepositoryManager();
        await manager.registerRepository('/y/x');
        const r = await manager.registerRepository('/r/r');
        await addWorktreeRow(r.id, path.join(dir, 'worktrees', 'wt-001-r'), 1);

        await manager.unregisterRepository(r.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.extraRepoDirs).toEqual([dir]);
      });

      // Reach: removing the sessionDataDirs filter against extraRepoDirs fails this.
      it('removes a recorded old-slug directory that is also the basename candidate once (extraRepoDirs only)', async () => {
        mockSlugs({ '/x/foo': 'org/foo' });
        makeGitDir('/x/foo');
        const flatDir = path.join(reposDir(), 'foo');
        fs.mkdirSync(path.join(flatDir, 'outputs'), { recursive: true });
        const manager = await getRepositoryManager();
        const r = await manager.registerRepository('/x/foo');
        await addWorktreeRow(r.id, path.join(flatDir, 'worktrees', 'wt-001-x'), 1);

        await manager.unregisterRepository(r.id);

        const { payload } = await latestCleanupPayload();
        expect(payload.extraRepoDirs).toContain(flatDir);
        expect(payload.sessionDataDirs).not.toContain(flatDir);
      });
    });

    describe('display name is not an address (repository display-name editing)', () => {
      async function unregisterAndReadSessionDataDirs(rename: string | null): Promise<string[]> {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        // Directories at the canonical slug, the basename, and one a free-text
        // display name could address (a different repository's flat dir).
        for (const slug of ['test-org/repo', 'repo', 'Other']) {
          fs.mkdirSync(path.join(TEST_CONFIG_DIR, 'repositories', slug, 'outputs'), { recursive: true });
        }
        if (rename !== null) {
          await manager.updateRepository(repo.id, { name: rename });
        }
        // Precondition: the rename took effect, so the 'Other' directory below is
        // really addressable by the display name and its absence is meaningful.
        if (rename !== null) {
          expect(manager.getRepository(repo.id)?.name).toBe(rename);
        }
        await manager.unregisterRepository(repo.id);
        const jobs = await testJobQueue!.getJobs({ type: 'cleanup:repository' });
        const payload = JSON.parse(jobs[0]!.payload) as { sessionDataDirs: string[] };
        return payload.sessionDataDirs;
      }

      const expectedDirs = () =>
        ['test-org/repo', 'repo'].map((slug) => path.join(TEST_CONFIG_DIR, 'repositories', slug)).sort();

      it('sessionDataDirs without a rename is {canonical slug, basename}', async () => {
        expect((await unregisterAndReadSessionDataDirs(null)).sort()).toEqual(expectedDirs());
      });

      it('sessionDataDirs after a rename is identical to the un-renamed set and never includes the new name', async () => {
        // A name that addresses an existing directory ('Other') must not become a delete target.
        const dirs = await unregisterAndReadSessionDataDirs('Other');

        expect(dirs.sort()).toEqual(expectedDirs());
        expect(dirs.some((dir) => dir.endsWith(`${path.sep}Other`))).toBe(false);
      });
    });

    describe('atomic cleanup-job enqueue and row delete', () => {
      const settle = <T>(p: Promise<T>): Promise<T | 'hung'> =>
        Promise.race([p, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000))]);

      // Reach (measured, each mutation reverted): dropping `{ executor: trx }`
      // from the enqueue makes the enqueue wait on the connection the
      // transaction holds, so the rejection test HANGS rather than failing an
      // assertion -- the 3 s guard in `settle` turns that into a failure
      // (design rule 3), and the happy-path test fails the same way. Dropping
      // `trx` from the row delete is NOT caught by the rejection test (its
      // mocked delete rejects before touching the connection); the happy-path
      // test catches it, again as a hang bounded by `settle`. Moving the cache
      // delete ahead of the transaction fails the `getRepository` assertion
      // here. Reverting to the separate-writes sequence fails both tests (the
      // job row exists after the injected failure).
      it('leaves no cleanup job, keeps the cache entry and the row when the row delete fails', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        spyOn(repositoryRepository, 'delete').mockRejectedValue(new Error('injected row delete failure'));

        const outcome = await settle(
          manager.unregisterRepository(repo.id).then(
            () => 'resolved' as const,
            (err: unknown) => (err instanceof Error ? err.message : 'non-error'),
          ),
        );

        expect(outcome).toBe('injected row delete failure');
        expect(await testJobQueue!.getJobs({ type: 'cleanup:repository' })).toHaveLength(0);
        expect(manager.getRepository(repo.id)).toBeDefined();
        expect(await repositoryRepository.findById(repo.id)).not.toBeNull();
      });

      it('commits one cleanup job with the row delete, and wakes the queue only after the delete resolved', async () => {
        const manager = await getRepositoryManager();
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        const order: string[] = [];
        const realDelete = repositoryRepository.delete.bind(repositoryRepository);
        spyOn(repositoryRepository, 'delete').mockImplementation(async (id: string, executor?: Parameters<typeof realDelete>[1]) => {
          await realDelete(id, executor);
          order.push('delete');
        });
        spyOn(testJobQueue!, 'wake').mockImplementation(() => {
          order.push('wake');
        });

        const outcome: unknown = await settle(manager.unregisterRepository(repo.id));
        expect(outcome).toBe(true);

        expect(await testJobQueue!.getJobs({ type: 'cleanup:repository' })).toHaveLength(1);
        expect(manager.getRepository(repo.id)).toBeUndefined();
        expect(await repositoryRepository.findById(repo.id)).toBeNull();
        expect(order).toEqual(['delete', 'wake']);
      });

      it('falls back to the separate writes, with a warning, when no db was injected', async () => {
        const manager = await getRepositoryManager([], { withoutDb: true });
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        const warnSpy = spyOn(rootLogger, 'warn');
        try {
          expect(await manager.unregisterRepository(repo.id)).toBe(true);

          expect(await testJobQueue!.getJobs({ type: 'cleanup:repository' })).toHaveLength(1);
          expect(await repositoryRepository.findById(repo.id)).toBeNull();
          const fallbackWarnings = warnSpy.mock.calls.filter((call) =>
            JSON.stringify(call).includes('no injected db'),
          );
          expect(fallbackWarnings).toHaveLength(1);
        } finally {
          warnSpy.mockRestore();
        }
      });
    });
  });

  describe('getRepository', () => {
    it('should return repository by id', async () => {
      const manager = await getRepositoryManager();

      const registered = await manager.registerRepository(TEST_REPO_DIR);
      const retrieved = manager.getRepository(registered.id);

      expect(retrieved).toEqual(registered);
    });

    it('should return undefined for unknown id', async () => {
      const manager = await getRepositoryManager();

      const result = manager.getRepository('unknown-id');
      expect(result).toBeUndefined();
    });
  });

  describe('withRegisteredRepository', () => {
    it('rejects with RepositoryNotFoundError for an unknown id without running fn', async () => {
      const manager = await getRepositoryManager();
      let ran = false;

      await expect(
        manager.withRegisteredRepository('unknown-id', async () => {
          ran = true;
        }),
      ).rejects.toThrow('Repository not found: unknown-id');
      expect(ran).toBe(false);
    });

    it('runs fn with the registered repository and returns its result', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);

      const result = await manager.withRegisteredRepository(repo.id, async (registered: Repository) => registered.id);

      expect(result).toBe(repo.id);
    });

    it('queues fn behind an in-flight unregister and then rejects, because the row is gone by the time fn would run', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);

      let releaseEnqueue!: () => void;
      const enqueueGate = new Promise<void>((resolve) => { releaseEnqueue = resolve; });
      let markEnqueueSeen!: () => void;
      const enqueueSeen = new Promise<void>((resolve) => { markEnqueueSeen = resolve; });
      const realEnqueue = testJobQueue!.enqueue.bind(testJobQueue!);
      let enqueueExecutor: unknown;
      spyOn(testJobQueue!, 'enqueue').mockImplementation(async (type, payload, options) => {
        enqueueExecutor = options?.executor;
        markEnqueueSeen();
        await enqueueGate;
        return realEnqueue(type, payload, options);
      });

      const unregisterPromise = manager.unregisterRepository(repo.id);
      await enqueueSeen;
      let ran = false;
      const guarded = manager.withRegisteredRepository(repo.id, async () => {
        ran = true;
      });
      const guardedSettled = guarded.then(() => 'settled', () => 'settled');
      await Promise.race([guardedSettled, new Promise((resolve) => setTimeout(resolve, 50))]);
      expect(ran).toBe(false);

      releaseEnqueue();
      expect(await unregisterPromise).toBe(true);
      await expect(guarded).rejects.toThrow(`Repository not found: ${repo.id}`);
      expect(ran).toBe(false);
      // The enqueue now runs on the unregister transaction's handle.
      expect(enqueueExecutor).toBeDefined();
    });
  });

  describe('getRepositorySlug', () => {
    it('returns undefined for unknown id', async () => {
      const manager = await getRepositoryManager();

      expect(await manager.getRepositorySlug('unknown-id')).toBeUndefined();
    });

    // Issue #1300: getRepositorySlug no longer returns the bare repository
    // name -- it derives org/repo from the git remote via
    // deriveRepositorySlug, falling back to path.basename when no remote
    // resolves.
    it('returns the derived org/repo slug when the repository has a resolvable remote', async () => {
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('test-org/repo'));

      const manager = await getRepositoryManager();
      const registered = await manager.registerRepository(TEST_REPO_DIR);

      expect(await manager.getRepositorySlug(registered.id)).toBe('test-org/repo');
    });

    it('falls back to the repository basename when no remote resolves', async () => {
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation((_repoPath: string, fallback: string) => Promise.resolve(fallback));

      const manager = await getRepositoryManager();
      const registered = await manager.registerRepository(TEST_REPO_DIR);

      expect(registered.name).toBe('repo');
      expect(await manager.getRepositorySlug(registered.id)).toBe('repo');
    });

    it('passes repo.path and path.basename(repo.path) to deriveRepositorySlug', async () => {
      const calls: Array<{ repoPath: string; fallback: string }> = [];
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation((repoPath: string, fallback: string) => {
        calls.push({ repoPath, fallback });
        return Promise.resolve(fallback);
      });

      const manager = await getRepositoryManager();
      const registered = await manager.registerRepository(TEST_REPO_DIR);
      await manager.getRepositorySlug(registered.id);

      expect(calls).toEqual([{ repoPath: TEST_REPO_DIR, fallback: 'repo' }]);
    });
  });

  describe('getAllRepositories', () => {
    it('should return empty array when no repositories', async () => {
      const manager = await getRepositoryManager();

      const repos = manager.getAllRepositories();
      expect(repos).toEqual([]);
    });

    it('should return all registered repositories', async () => {
      const manager = await getRepositoryManager();

      // Register first repo
      const repo1 = await manager.registerRepository(TEST_REPO_DIR);
      expect(manager.getAllRepositories().length).toBe(1);

      // Create and register second repo
      const secondRepoFiles = createMockGitRepoFiles('/test/repo2');
      for (const [path, content] of Object.entries(secondRepoFiles)) {
        fs.mkdirSync(path.substring(0, path.lastIndexOf('/')), { recursive: true });
        fs.writeFileSync(path, content);
      }

      const repo2 = await manager.registerRepository('/test/repo2');

      const repos = manager.getAllRepositories();
      expect(repos.length).toBe(2);

      const repoIds = repos.map((r: Repository) => r.id);
      expect(repoIds).toContain(repo1.id);
      expect(repoIds).toContain(repo2.id);
    });
  });

  describe('loading from repository', () => {
    it('should load repositories from repository on construction', async () => {
      // Pre-populate repository
      const preloadedRepos: Repository[] = [
        {
          id: 'existing-id',
          name: 'repo',
          path: TEST_REPO_DIR,
          createdAt: '2024-01-01T00:00:00.000Z',
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        },
      ];

      const manager = await getRepositoryManager(preloadedRepos);

      const repos = manager.getAllRepositories();
      expect(repos.length).toBe(1);
      expect(repos[0].id).toBe('existing-id');
    });

    it('should skip repositories with missing paths on load', async () => {
      // Pre-populate with a repo that points to non-existent path
      const preloadedRepos: Repository[] = [
        {
          id: 'missing-repo',
          name: 'missing',
          path: '/non/existent/path',
          createdAt: '2024-01-01T00:00:00.000Z',
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        },
      ];

      const manager = await getRepositoryManager(preloadedRepos);

      expect(manager.getAllRepositories().length).toBe(0);
    });
  });

  describe('addOrchestratorSession / removeOrchestratorSession (Issue #1716)', () => {
    function noopCallbacks() {
      return {
        onRepositoryCreated: () => {},
        onRepositoryUpdated: () => {},
        onRepositoryDeleted: () => {},
        onRepositoryNameChanged: () => {},
        onOrchestratorDesignationChanged: () => {},
      };
    }

    /**
     * `repository_orchestrator_sessions.session_id` is a real FK to
     * `sessions.id` (migration v41), so a designation-target id must
     * reference an actual row in the production, migration-backed database
     * this file uses (unlike `sqlite-repository-repository.test.ts`'s
     * manually-created schema, which omits the FK). Minimal row: only
     * `id` / `type` / `location_path` are NOT NULL without a default.
     */
    async function insertMinimalSessionRow(id: string): Promise<void> {
      await getDatabase()
        .insertInto('sessions')
        .values({ id, type: 'quick', location_path: '/tmp/test-session' })
        .execute();
    }

    it('adds the designation and broadcasts both onRepositoryUpdated and onOrchestratorDesignationChanged with action "added"', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');

      const updatedCalls: Repository[] = [];
      const designationCalls: { repositoryId: string; orchestratorSessionIds: string[]; changedSessionId: string; action: 'added' | 'removed' }[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onRepositoryUpdated: (r: Repository) => updatedCalls.push(r),
        onOrchestratorDesignationChanged: (repositoryId: string, orchestratorSessionIds: string[], changedSessionId: string, action: 'added' | 'removed') =>
          designationCalls.push({ repositoryId, orchestratorSessionIds, changedSessionId, action }),
      });

      const updated = await manager.addOrchestratorSession(repo.id, 'session-a');

      expect(updated?.orchestratorSessionIds).toEqual(['session-a']);
      expect(manager.getRepository(repo.id)?.orchestratorSessionIds).toEqual(['session-a']);
      expect(updatedCalls).toHaveLength(1);
      expect(updatedCalls[0].orchestratorSessionIds).toEqual(['session-a']);
      expect(designationCalls).toEqual([
        { repositoryId: repo.id, orchestratorSessionIds: ['session-a'], changedSessionId: 'session-a', action: 'added' },
      ]);
    });

    it('adding a second session accumulates a set -- the first designation is unaffected', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await insertMinimalSessionRow('session-b');
      await manager.addOrchestratorSession(repo.id, 'session-a');

      const updated = await manager.addOrchestratorSession(repo.id, 'session-b');

      expect(new Set(updated?.orchestratorSessionIds)).toEqual(new Set(['session-a', 'session-b']));
    });

    it('is idempotent: adding an already-designated session fires no callback', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await manager.addOrchestratorSession(repo.id, 'session-a');

      const designationCalls: unknown[] = [];
      const updatedCalls: unknown[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onRepositoryUpdated: (r: Repository) => updatedCalls.push(r),
        onOrchestratorDesignationChanged: (...args: unknown[]) => designationCalls.push(args),
      });

      const updated = await manager.addOrchestratorSession(repo.id, 'session-a');

      expect(updated?.orchestratorSessionIds).toEqual(['session-a']);
      expect(updatedCalls).toEqual([]);
      expect(designationCalls).toEqual([]);
    });

    it('returns null when the repository does not exist', async () => {
      const manager = await getRepositoryManager();
      await insertMinimalSessionRow('session-a');

      const updated = await manager.addOrchestratorSession('does-not-exist', 'session-a');

      expect(updated).toBeNull();
    });

    it('removes a designation and broadcasts the re-read set with action "removed"', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await insertMinimalSessionRow('session-b');
      await manager.addOrchestratorSession(repo.id, 'session-a');
      await manager.addOrchestratorSession(repo.id, 'session-b');

      const designationCalls: { repositoryId: string; orchestratorSessionIds: string[]; changedSessionId: string; action: 'added' | 'removed' }[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onOrchestratorDesignationChanged: (repositoryId: string, orchestratorSessionIds: string[], changedSessionId: string, action: 'added' | 'removed') =>
          designationCalls.push({ repositoryId, orchestratorSessionIds, changedSessionId, action }),
      });

      const result = await manager.removeOrchestratorSession(repo.id, 'session-a');

      expect(result.removed).toBe(true);
      expect(result.repository?.orchestratorSessionIds).toEqual(['session-b']);
      expect(designationCalls).toEqual([
        { repositoryId: repo.id, orchestratorSessionIds: ['session-b'], changedSessionId: 'session-a', action: 'removed' },
      ]);
    });

    it('is idempotent: removing an absent designation fires no callback and does not touch other designations', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await insertMinimalSessionRow('session-b');
      await manager.addOrchestratorSession(repo.id, 'session-a');

      const designationCalls: unknown[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onOrchestratorDesignationChanged: (...args: unknown[]) => designationCalls.push(args),
      });

      const result = await manager.removeOrchestratorSession(repo.id, 'session-b');

      expect(result.removed).toBe(false);
      expect(result.repository?.orchestratorSessionIds).toEqual(['session-a']);
      expect(designationCalls).toEqual([]);
    });

    it('returns removed=false and repository=null when the repository does not exist', async () => {
      const manager = await getRepositoryManager();

      const result = await manager.removeOrchestratorSession('does-not-exist', 'session-a');

      expect(result.removed).toBe(false);
      expect(result.repository).toBeNull();
    });

    // =========================================================================
    // CodeRabbit fix-up (PR #1650), preserved under the set model (Issue
    // #1716): the row store's add/remove each run an INSERT/DELETE followed
    // by a SEPARATE `findById` read-back -- not atomic within a single JS
    // operation, so a concurrent designation change on the same repository
    // could interleave between them. `addOrchestratorSession`/
    // `removeOrchestratorSession` must broadcast what was actually just read
    // back (`result.repository`), not a value derived from the request
    // argument. In the non-racing case the two values coincide, which is
    // exactly why a plain fake that echoes its input back can't distinguish
    // this fix from the bug it replaces -- the wrapper below makes the
    // repository return a DELIBERATELY DIFFERENT `orchestratorSessionIds`
    // than what was actually persisted, so only reading the return value
    // (not the argument) makes the assertions below pass.
    // =========================================================================

    /**
     * Wraps the real, migration-backed `repositoryRepository` so its
     * `addOrchestratorSession`/`removeOrchestratorSession` calls persist
     * exactly as production would, but the VALUE THEY RETURN carries
     * `canaryIds` instead of the actually-persisted set. Every other method
     * delegates unchanged.
     */
    function wrapWithDivergentDesignationEcho(canaryIds: string[]): RepositoryRepository {
      return {
        findAll: () => repositoryRepository.findAll(),
        findById: (id) => repositoryRepository.findById(id),
        findByPath: (repoPath) => repositoryRepository.findByPath(repoPath),
        save: (repository) => repositoryRepository.save(repository),
        update: (id, updates) => repositoryRepository.update(id, updates),
        delete: (id) => repositoryRepository.delete(id),
        addOrchestratorSession: async (id, sessionId) => {
          const result = await repositoryRepository.addOrchestratorSession(id, sessionId);
          return result.repository
            ? { added: result.added, repository: { ...result.repository, orchestratorSessionIds: canaryIds } }
            : result;
        },
        removeOrchestratorSession: async (id, sessionId) => {
          const result = await repositoryRepository.removeOrchestratorSession(id, sessionId);
          return result.repository
            ? { removed: result.removed, repository: { ...result.repository, orchestratorSessionIds: canaryIds } }
            : result;
        },
        listOrchestratorSessionIds: (id) => repositoryRepository.listOrchestratorSessionIds(id),
        getSharedAccountUserId: (id) => repositoryRepository.getSharedAccountUserId(id),
      };
    }

    it('addOrchestratorSession broadcasts the set read back from the repository, not a value derived from the request sessionId', async () => {
      const module = await import(`../repository-manager.js?v=${++importCounter}`);
      const manager = await module.RepositoryManager.create({
        repository: wrapWithDivergentDesignationEcho(['canary-session-id']),
        jobQueue: testJobQueue,
        runAsUserImpl: runAsUserMock.runAsUserImpl,
      });
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');

      const designationCalls: { repositoryId: string; orchestratorSessionIds: string[]; changedSessionId: string; action: 'added' | 'removed' }[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onOrchestratorDesignationChanged: (repositoryId: string, orchestratorSessionIds: string[], changedSessionId: string, action: 'added' | 'removed') =>
          designationCalls.push({ repositoryId, orchestratorSessionIds, changedSessionId, action }),
      });

      const updated = await manager.addOrchestratorSession(repo.id, 'session-a');

      // The manager's own return value and in-memory cache come from the
      // same read-back, so both carry the canary too -- this is not a
      // broadcast-only quirk, it's the whole point of reading the
      // repository's return value as the single source of truth.
      expect(updated?.orchestratorSessionIds).toEqual(['canary-session-id']);
      expect(manager.getRepository(repo.id)?.orchestratorSessionIds).toEqual(['canary-session-id']);
      expect(designationCalls).toEqual([
        { repositoryId: repo.id, orchestratorSessionIds: ['canary-session-id'], changedSessionId: 'session-a', action: 'added' },
      ]);
    });

    it('removeOrchestratorSession broadcasts the set read back from the repository, not a hardcoded value', async () => {
      const module = await import(`../repository-manager.js?v=${++importCounter}`);
      const manager = await module.RepositoryManager.create({
        repository: wrapWithDivergentDesignationEcho(['still-designated-session']),
        jobQueue: testJobQueue,
        runAsUserImpl: runAsUserMock.runAsUserImpl,
      });
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await manager.addOrchestratorSession(repo.id, 'session-a');

      const designationCalls: { repositoryId: string; orchestratorSessionIds: string[]; changedSessionId: string; action: 'added' | 'removed' }[] = [];
      manager.setLifecycleCallbacks({
        ...noopCallbacks(),
        onOrchestratorDesignationChanged: (repositoryId: string, orchestratorSessionIds: string[], changedSessionId: string, action: 'added' | 'removed') =>
          designationCalls.push({ repositoryId, orchestratorSessionIds, changedSessionId, action }),
      });

      const result = await manager.removeOrchestratorSession(repo.id, 'session-a');

      expect(result.removed).toBe(true);
      expect(result.repository?.orchestratorSessionIds).toEqual(['still-designated-session']);
      expect(designationCalls).toEqual([
        { repositoryId: repo.id, orchestratorSessionIds: ['still-designated-session'], changedSessionId: 'session-a', action: 'removed' },
      ]);
    });
  });

  describe('updateRepository (Issue #1651)', () => {
    /**
     * `repository_orchestrator_sessions.session_id` carries a real FK to
     * `sessions.id` (migration v41), so a designation-target id must
     * reference an actual row in the production, migration-backed database
     * this file uses. Shared with the `addOrchestratorSession` /
     * `removeOrchestratorSession` describe block above, duplicated here
     * because this describe block is a sibling, not a nested, scope.
     */
    async function insertMinimalSessionRow(id: string): Promise<void> {
      await getDatabase()
        .insertInto('sessions')
        .values({ id, type: 'quick', location_path: '/tmp/test-session' })
        .execute();
    }

    /**
     * Pins today's `updateRepository(id, {})` behavior as UNCHANGED by the
     * `withRepositoryLock` addition. The lock only serializes
     * access -- it does not alter what `this.repository.update` is called
     * with or what it returns, so this test is a regression guard against
     * the lock wrapper accidentally altering the empty-updates path (e.g. by
     * mis-threading the return value), not an assertion about what
     * `SqliteRepositoryRepository.update` "should" do with an empty object.
     *
     * `SqliteRepositoryRepository.update` sets only `updated_at` for `{}`
     * (see sqlite-repository-repository.ts) and `updated_at` is not part of
     * the wire-shaped `Repository` type (see `toRepository` in
     * database/mappers.ts), so the returned object is expected to be
     * field-for-field identical to the repository before the call.
     */
    it('passing an empty updates object returns the repository unchanged (no fields altered)', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');
      await manager.addOrchestratorSession(repo.id, 'session-a');
      const before = manager.getRepository(repo.id);

      const updated = await manager.updateRepository(repo.id, {});

      expect(updated).not.toBeNull();
      expect(updated).toEqual(before);
      expect(updated?.orchestratorSessionIds).toEqual(['session-a']);
    });

    /**
     * Pins the existing "unknown id -> null" path. `updateRepository` now
     * does its `this.repositories.get(id)` check INSIDE `withRepositoryLock`
     * rather than before it; this confirms that relocation did
     * not change the observable result for a repository id that was never
     * registered.
     */
    it('returns null when the repository does not exist', async () => {
      const manager = await getRepositoryManager();

      const updated = await manager.updateRepository('does-not-exist', { description: 'new description' });

      expect(updated).toBeNull();
    });
  });

  describe('updateRepository display name (onRepositoryNameChanged)', () => {
    async function setup() {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      const events: string[] = [];
      manager.setLifecycleCallbacks({
        onRepositoryCreated: () => {},
        onRepositoryUpdated: () => { events.push('updated'); },
        onRepositoryNameChanged: (r: { name: string }) => { events.push(`name-changed:${r.name}`); },
        onRepositoryDeleted: () => {},
        onOrchestratorDesignationChanged: () => {},
      });
      return { manager, repo, events };
    }

    it('persists the new name and fires onRepositoryNameChanged AFTER onRepositoryUpdated', async () => {
      const { manager, repo, events } = await setup();

      const updated = await manager.updateRepository(repo.id, { name: 'Other' });

      expect(updated?.name).toBe('Other');
      expect(manager.getRepository(repo.id)?.name).toBe('Other');
      expect(events).toEqual(['updated', 'name-changed:Other']);
    });

    it('does not fire onRepositoryNameChanged when the name is omitted', async () => {
      const { manager, repo, events } = await setup();

      await manager.updateRepository(repo.id, { description: 'd' });

      expect(events).toEqual(['updated']);
    });

    it('does not fire onRepositoryNameChanged when the name equals the current value', async () => {
      const { manager, repo, events } = await setup();

      await manager.updateRepository(repo.id, { name: repo.name });

      expect(events).toEqual(['updated']);
    });

    it('allows a name equal to another repository\'s name (no uniqueness)', async () => {
      const { manager, repo, events } = await setup();
      const secondPath = '/test/second-repo';
      for (const [filePath, content] of Object.entries(createMockGitRepoFiles(secondPath))) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
      }
      const second = await manager.registerRepository(secondPath);

      const updated = await manager.updateRepository(repo.id, { name: second.name });

      expect(updated?.name).toBe(second.name);
      expect(events.at(-1)).toBe(`name-changed:${second.name}`);
    });

    it('fires nothing for an unknown repository', async () => {
      const { manager, events } = await setup();

      expect(await manager.updateRepository('does-not-exist', { name: 'x' })).toBeNull();
      expect(events).toEqual([]);
    });
  });

  describe('withRepositoryLock (Issue #1651)', () => {
    function noopCallbacks() {
      return {
        onRepositoryCreated: () => {},
        onRepositoryUpdated: () => {},
        onRepositoryDeleted: () => {},
        onRepositoryNameChanged: () => {},
        onOrchestratorDesignationChanged: () => {},
      };
    }

    async function insertMinimalSessionRow(id: string): Promise<void> {
      await getDatabase()
        .insertInto('sessions')
        .values({ id, type: 'quick', location_path: '/tmp/test-session' })
        .execute();
    }

    /**
     * A resolvable gate: `promise` suspends until `resolve()` is called by
     * the test. Used to park the recording proxy's delegated call at an
     * exact point the test controls, so two concurrent manager calls can be
     * resumed in a chosen order.
     */
    function createGate(): { promise: Promise<void>; resolve: () => void } {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    type LockTestEvent =
      | { kind: 'write'; op: 'update' | 'addOrchestratorSession'; key: string }
      | { kind: 'readback'; op: 'update' | 'addOrchestratorSession'; key: string; orchestratorSessionIds?: string[] }
      | { kind: 'callback'; name: 'onRepositoryUpdated'; orchestratorSessionIds: string[] }
      | {
          kind: 'callback';
          name: 'onOrchestratorDesignationChanged';
          sessionId: string;
          orchestratorSessionIds: string[];
          action: 'added' | 'removed';
        };

    /**
     * Wraps the real, migration-backed `repositoryRepository` so that
     * `update` and `addOrchestratorSession` each await a per-key gate
     * (`gates.get(key)`) BEFORE delegating to the real implementation.
     * `key` is `updates` for `update` calls (there's only ever one `update`
     * call in play per test here) and `sessionId` for
     * `addOrchestratorSession` calls. A call with no matching gate proceeds
     * immediately (used by setup calls that aren't part of the race under
     * test, e.g. `registerRepository`'s own writes never reach `update`/
     * `addOrchestratorSession`).
     */
    function createGatedRepositoryRepository(
      events: LockTestEvent[],
      gates: Map<string, { promise: Promise<void>; resolve: () => void }>,
    ): RepositoryRepository {
      return {
        findAll: () => repositoryRepository.findAll(),
        findById: (id) => repositoryRepository.findById(id),
        findByPath: (p) => repositoryRepository.findByPath(p),
        save: (r) => repositoryRepository.save(r),
        update: async (id, updates) => {
          const key = 'update';
          const gate = gates.get(key);
          if (gate) await gate.promise;
          events.push({ kind: 'write', op: 'update', key });
          const result = await repositoryRepository.update(id, updates);
          events.push({ kind: 'readback', op: 'update', key });
          return result;
        },
        delete: (id) => repositoryRepository.delete(id),
        addOrchestratorSession: async (id, sessionId) => {
          const gate = gates.get(sessionId);
          if (gate) await gate.promise;
          events.push({ kind: 'write', op: 'addOrchestratorSession', key: sessionId });
          const result = await repositoryRepository.addOrchestratorSession(id, sessionId);
          events.push({
            kind: 'readback',
            op: 'addOrchestratorSession',
            key: sessionId,
            orchestratorSessionIds: result.repository?.orchestratorSessionIds,
          });
          return result;
        },
        removeOrchestratorSession: (id, sessionId) => repositoryRepository.removeOrchestratorSession(id, sessionId),
        listOrchestratorSessionIds: (id) => repositoryRepository.listOrchestratorSessionIds(id),
        getSharedAccountUserId: (id) => repositoryRepository.getSharedAccountUserId(id),
      };
    }

    /**
     * Index of the LAST event matching `predicate`, or -1 if none match.
     * Used below to find "A's final callback" without hardcoding an exact
     * event count.
     */
    function lastIndexWhere(events: LockTestEvent[], predicate: (e: LockTestEvent) => boolean): number {
      for (let i = events.length - 1; i >= 0; i--) {
        if (predicate(events[i])) return i;
      }
      return -1;
    }

    it(
      'serializes two concurrent addOrchestratorSession calls on the same repository id (Q12 First: ' +
        'fails against an unlocked withRepositoryLock, passes against the locked implementation)',
      async () => {
        const events: LockTestEvent[] = [];
        const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>([
          ['session-a', createGate()],
          ['session-b', createGate()],
        ]);

        const module = await import(`../repository-manager.js?v=${++importCounter}`);
        const manager = await module.RepositoryManager.create({
          repository: createGatedRepositoryRepository(events, gates),
          jobQueue: testJobQueue,
          runAsUserImpl: runAsUserMock.runAsUserImpl,
        });
        const repo = await manager.registerRepository(TEST_REPO_DIR);
        await insertMinimalSessionRow('session-a');
        await insertMinimalSessionRow('session-b');

        manager.setLifecycleCallbacks({
          ...noopCallbacks(),
          onRepositoryUpdated: (r: Repository) =>
            events.push({ kind: 'callback', name: 'onRepositoryUpdated', orchestratorSessionIds: r.orchestratorSessionIds }),
          onOrchestratorDesignationChanged: (
            _repositoryId: string,
            orchestratorSessionIds: string[],
            changedSessionId: string,
            action: 'added' | 'removed',
          ) =>
            events.push({
              kind: 'callback',
              name: 'onOrchestratorDesignationChanged',
              sessionId: changedSessionId,
              orchestratorSessionIds,
              action,
            }),
        });

        // Start both calls without awaiting either -- this is the
        // concurrency under test.
        const pA = manager.addOrchestratorSession(repo.id, 'session-a');
        const pB = manager.addOrchestratorSession(repo.id, 'session-b');

        // Resolve B's gate first, then A's -- the FIFO lock (keyed on
        // `repo.id`, shared by both calls) must still make A's entire
        // write -> readback -> callback sequence finish before B's body
        // ever starts, regardless of gate-resolution order.
        gates.get('session-b')!.resolve();
        gates.get('session-a')!.resolve();

        await Promise.all([pA, pB]);

        // (1) B's write must not be recorded before A's final callback
        // completes.
        const bWriteIndex = events.findIndex(
          (e) => e.kind === 'write' && e.op === 'addOrchestratorSession' && e.key === 'session-b',
        );
        const aFinalCallbackIndex = lastIndexWhere(
          events,
          (e) => e.kind === 'callback' && e.name === 'onOrchestratorDesignationChanged' && e.sessionId === 'session-a',
        );
        expect(bWriteIndex).toBeGreaterThan(-1);
        expect(aFinalCallbackIndex).toBeGreaterThan(-1);
        expect(bWriteIndex).toBeGreaterThan(aFinalCallbackIndex);

        // (2) The final in-memory cache matches a fresh read of the real
        // repository.
        const freshlyRead = await repositoryRepository.findById(repo.id);
        expect(manager.getRepository(repo.id)).toEqual(freshlyRead ?? undefined);

        // (3) Each onOrchestratorDesignationChanged payload reflects the
        // DB state at the time of ITS OWN write -- A's callback carries
        // only its own addition; B's carries both (because B's write only
        // ever runs after A's has fully committed).
        const designationEvents = events.filter(
          (e): e is LockTestEvent & { kind: 'callback'; name: 'onOrchestratorDesignationChanged' } =>
            e.kind === 'callback' && e.name === 'onOrchestratorDesignationChanged',
        );
        const aCallback = designationEvents.find((e) => e.sessionId === 'session-a');
        const bCallback = designationEvents.find((e) => e.sessionId === 'session-b');
        expect(aCallback?.orchestratorSessionIds).toEqual(['session-a']);
        expect(bCallback?.orchestratorSessionIds).toEqual(['session-a', 'session-b']);
      },
    );

    it('does not block a concurrent call for a DIFFERENT repository id', async () => {
      const events: LockTestEvent[] = [];
      const gateA = createGate();
      const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>([['session-a', gateA]]);

      const module = await import(`../repository-manager.js?v=${++importCounter}`);
      const manager = await module.RepositoryManager.create({
        repository: createGatedRepositoryRepository(events, gates),
        jobQueue: testJobQueue,
        runAsUserImpl: runAsUserMock.runAsUserImpl,
      });

      const repo1 = await manager.registerRepository(TEST_REPO_DIR);
      const otherRepoDir = `${TEST_REPO_DIR}-other`;
      fs.mkdirSync(otherRepoDir, { recursive: true });
      fs.mkdirSync(path.join(otherRepoDir, '.git'), { recursive: true });
      const repo2 = await manager.registerRepository(otherRepoDir);

      await insertMinimalSessionRow('session-a');
      await insertMinimalSessionRow('session-b');

      manager.setLifecycleCallbacks(noopCallbacks());

      // A targets repo1 and parks on its gate (never resolved in this test);
      // B targets a DIFFERENT repository id and must complete without
      // waiting on A's gate at all.
      const pA = manager.addOrchestratorSession(repo1.id, 'session-a');
      const pB = await manager.addOrchestratorSession(repo2.id, 'session-b');

      expect(pB?.orchestratorSessionIds).toEqual(['session-b']);

      // Now release A so the test doesn't leave a dangling unresolved
      // promise / open gate behind.
      gateA.resolve();
      await pA;
    });

    it('releases the lock after a rejecting call, so an ALREADY-QUEUED next call for the same id still completes', async () => {
      const manager = await getRepositoryManager();
      const repo = await manager.registerRepository(TEST_REPO_DIR);
      await insertMinimalSessionRow('session-a');

      // `repository_orchestrator_sessions.session_id` carries a real FK to
      // `sessions.id` (migration v41); `addOrchestratorSession`'s own
      // existence check only covers the repository id, not the session id
      // (see sqlite-repository-repository.ts), so targeting a session id
      // that was never inserted makes the real INSERT reject with a raw FK
      // constraint violation. This is the production rejection path
      // `withRepositoryLock`'s `fn` can take -- there is no direct public
      // seam onto the lock primitive itself.
      //
      // Both calls are fired WITHOUT awaiting the first -- this is what
      // actually exercises the `.catch(() => {})` poison-guard inside
      // `withRepositoryLock`. If the two calls were awaited sequentially
      // instead, the first call's own `finally` block would already have
      // removed its (rejected) queue entry before the second call ever
      // reads `this.locks.get(repositoryId)`, so the second call would
      // start from a fresh, empty queue regardless of whether the guard
      // exists -- that version of this test passes identically with or
      // without the guard and would not be pinning anything (measured
      // directly: see the PR body for the mutation log). Firing both calls
      // back-to-back means the SECOND call's lock chain is built directly
      // on top of the FIRST call's (still-pending, about-to-reject) promise
      // -- exactly the shape `.catch(() => {})` exists to neutralize.
      const pRejecting = manager.addOrchestratorSession(repo.id, 'no-such-session');
      const pNext = manager.addOrchestratorSession(repo.id, 'session-a');

      await expect(pRejecting).rejects.toThrow();

      // The lock for `repo.id` must be released, not left poisoned -- the
      // ALREADY-QUEUED next call against the SAME id must still succeed.
      const updated = await pNext;
      expect(updated?.orchestratorSessionIds).toEqual(['session-a']);
    });
  });
});
