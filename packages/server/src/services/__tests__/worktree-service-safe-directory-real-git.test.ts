/**
 * Real-git, real-shell test for the `safe.directory` bootstrap of
 * `WorktreeService` (topic-split sibling of `worktree-service.test.ts`).
 *
 * The produced command is run in a REAL `sh` against a scratch global git
 * config, because the property under test -- an exact whole-value comparison
 * that a path containing a newline cannot split -- is a property of git and
 * the shell, not of the command string. `worktree-service.test.ts` asserts
 * the string against memfs and mocked git; it cannot observe this.
 *
 * It therefore runs in `packages/server`'s second (real-fs) `bun test`
 * invocation (`package.json`), must not load `mock-fs-helper.ts`,
 * `mock-git-helper.ts` or any other module that calls `mock.module` (that
 * would replace `lib/git.js` for every later file in the shared process;
 * `real-fs-invocation.test.ts` (iv) enforces it), and calls `assertRealFs`
 * before anything else.
 */
import { describe, it, expect } from 'bun:test';
import * as os from 'node:os';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import type { WorktreeRepository } from '../../repositories/worktree-repository.js';
import type { RunAsUserOpts, RunAsUserResult } from '../privilege-elevation.js';
import { WorktreeService } from '../worktree-service.js';

const unusedRepository: WorktreeRepository = {
  findByRepositoryId: async () => [],
  findByPath: async () => null,
  save: async () => {},
  deleteByPath: async () => {},
};

describe('WorktreeService safe.directory bootstrap against real git', () => {
  it('adds a path containing a newline when only one of its lines is already an entry, and does not add an exact entry twice', async () => {
    await assertRealFs('worktree-service-safe-directory-real-git: newline path');

    const configFile = `${os.tmpdir()}/safe-directory-test-${crypto.randomUUID()}.gitconfig`;
    await Bun.write(configFile, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: configFile, GIT_CONFIG_NOSYSTEM: '1' };
    const git = async (...args: string[]) => {
      const proc = Bun.spawn(['git', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      return out;
    };
    // The injected elevation seam runs the produced command in a real shell against the scratch config.
    const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
      const proc = Bun.spawn(['sh', '-c', opts.command], { env, stdout: 'pipe', stderr: 'pipe' });
      const exitCode = await proc.exited;
      return { stdout: '', stderr: '', exitCode, timedOut: false, cwdFailed: false };
    };
    try {
      await git('config', '--global', '--add', 'safe.directory', '/wt/a');
      const service = new WorktreeService({ worktreeRepository: unusedRepository, runAsUserImpl });
      const multiLine = '/wt/a\n/wt/b';

      await service.ensureSafeDirectoryForUser('shared-acct', multiLine);
      await service.ensureSafeDirectoryForUser('shared-acct', multiLine); // exact entry: no second add

      const stored = (await git('config', '--global', '-z', '--get-all', 'safe.directory')).split('\0').filter(Boolean);
      expect(stored).toEqual(['/wt/a', multiLine]);
    } finally {
      await Bun.file(configFile).delete();
    }
  });

  it('reports an entry as added only when this call added it, and removing it leaves every other value', async () => {
    await assertRealFs('worktree-service-safe-directory-real-git: added and removed');

    const configFile = `${os.tmpdir()}/safe-directory-test-${crypto.randomUUID()}.gitconfig`;
    await Bun.write(configFile, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: configFile, GIT_CONFIG_NOSYSTEM: '1' };
    const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
      const proc = Bun.spawn(['sh', '-c', opts.command], { env, stdout: 'pipe', stderr: 'pipe' });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      return { stdout, stderr: '', exitCode, timedOut: false, cwdFailed: false };
    };
    const stored = async () => {
      const proc = Bun.spawn(['git', 'config', '--global', '--get-all', 'safe.directory'], { env, stdout: 'pipe' });
      return (await new Response(proc.stdout).text()).split('\n').filter(Boolean);
    };
    try {
      const service = new WorktreeService({ worktreeRepository: unusedRepository, runAsUserImpl });
      // A value that the removed path is a prefix of, and a path with pattern characters.
      await service.ensureSafeDirectoryForUser('shared-acct', '/wt/a.b/child');

      expect(await service.ensureSafeDirectoryForUser('shared-acct', '/wt/a.b')).toEqual({ added: true });
      expect(await service.ensureSafeDirectoryForUser('shared-acct', '/wt/a.b')).toEqual({ added: false });

      await service.removeSafeDirectoryForUser('shared-acct', '/wt/a.b');

      expect(await stored()).toEqual(['/wt/a.b/child']);
    } finally {
      await Bun.file(configFile).delete();
    }
  });
});
