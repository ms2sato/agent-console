/**
 * Real-git test of adding a lost worktree again (topic-split sibling of `worktree-service.test.ts`). What
 * `git worktree add -f` does to a folder that is there, and what stays registered, are git's behaviour and
 * cannot be seen on a mock.
 *
 * It runs in `packages/server`'s second (real-fs) `bun test` invocation, must not load a module that calls
 * `mock.module`, and calls `assertRealFs` first. A lost folder is one that was moved aside.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { createScratchGitRepo } from '../../__tests__/utils/scratch-git.js';
import type { WorktreeRepository } from '../../repositories/worktree-repository.js';
import type { RunAsUserOpts, RunAsUserResult } from '../privilege-elevation.js';
import { WorktreeService } from '../worktree-service.js';

const unusedRepository: WorktreeRepository = {
  findByRepositoryId: async () => [],
  findByPath: async () => null,
  save: async () => {},
  deleteByPath: async () => {},
};

const exists = async (target: string) => {
  try {
    await fsPromises.lstat(target);
    return true;
  } catch {
    return false;
  }
};

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fsPromises.rm(root, { recursive: true, force: true })));
});

/** A repository with two worktrees, `wt` on `work` and `other` on `other-work`. */
async function scratch(label: string) {
  await assertRealFs(`worktree-service-lost-worktree-real-git: ${label}`);
  const root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lost-worktree-')));
  roots.push(root);
  const repo = await createScratchGitRepo({ parentDir: root });
  await Bun.write(path.join(repo.dir, '.gitignore'), 'ignored.txt\n');
  await repo.git(['add', '.gitignore']);
  await repo.git(['commit', '-m', 'ignore']);
  const parent = path.join(root, 'worktrees');
  const wt = path.join(parent, 'wt');
  const other = path.join(parent, 'other');
  await repo.git(['worktree', 'add', '-b', 'work', wt]);
  await repo.git(['worktree', 'add', '-b', 'other-work', other]);

  const commands: string[] = [];
  /** Runs once, right before the first git command holding `match` runs. */
  let pending: { match: string; run: () => Promise<unknown> } | undefined;
  const before = (match: string, run: () => Promise<unknown>) => {
    pending = { match, run };
  };
  /** The add runs, then is reported as stopped by its time limit, with git's lock still on it or not. */
  let stopped: { locked: boolean } | undefined;
  const stopTheAdd = (locked: boolean) => {
    stopped = { locked };
  };
  /** What the server's own environment would add; `opts.env` is laid over it as `runAsUser` does. */
  const inherited: Record<string, string> = {};
  const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
    commands.push(opts.command);
    if (pending && opts.command.includes(pending.match)) {
      const { run } = pending;
      pending = undefined;
      await run();
    }
    const proc = Bun.spawn(['sh', '-c', opts.command], {
      cwd: opts.cwd,
      env: { ...repo.env, ...inherited, ...opts.env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    if (stopped && opts.command.includes("'worktree' 'add'")) {
      const { locked } = stopped;
      stopped = undefined;
      if (locked) await repo.git(['worktree', 'lock', '--reason', 'initializing', path.join(root, 'worktrees', 'wt')]);
      return { stdout, stderr, exitCode: 137, timedOut: true, cwdFailed: false };
    }
    return { stdout, stderr, exitCode, timedOut: false, cwdFailed: false };
  };
  const service = new WorktreeService({ worktreeRepository: unusedRepository, runAsUserImpl });

  let moved = 0;
  /** The folder is lost; the returned path is where its files are now. */
  const lose = async (target: string) => {
    const aside = path.join(root, `aside-${(moved += 1)}`);
    await fsPromises.rename(target, aside);
    return aside;
  };
  const registered = async () => await repo.git(['worktree', 'list', '--porcelain']);
  const obstacle = () => service.findLostWorktreeObstacle(repo.dir, wt, 'work', null);
  const recreate = () => service.recreateLostWorktree(repo.dir, wt, 'work', null);
  const adds = () => commands.filter((command) => command.includes("'worktree' 'add'"));
  return { root, repo, parent, wt, other, lose, registered, obstacle, recreate, commands, adds, before, stopTheAdd, inherited };
}

describe('WorktreeService: a lost worktree against real git', () => {
  it('adds it again on its branch, and leaves the registration of another lost folder', async () => {
    const s = await scratch('recreate');
    await s.lose(s.wt);
    await s.lose(s.other);

    expect(await s.obstacle()).toBeNull();
    expect(await s.recreate()).toEqual({ outcome: 'created' });

    expect(await exists(path.join(s.wt, '.gitignore'))).toBe(true);
    const registered = await s.registered();
    expect(registered).toContain('branch refs/heads/work');
    expect(registered).toContain(`worktree ${s.other}\n`);
    expect(s.adds()).toEqual([`'git' 'worktree' 'add' '-f' '${s.wt}' 'work'`]);
    expect(s.commands.filter((command) => /'remove'|prune|--force/.test(command))).toEqual([]);
  });

  it('is not led to another repository by a git location variable of the server', async () => {
    const s = await scratch('location variable');
    await s.lose(s.wt);
    s.inherited.GIT_DIR = path.join(s.root, 'no-repository-here');

    expect(await s.obstacle()).toBeNull();
    expect(await s.recreate()).toEqual({ outcome: 'created' });
  });

  it('uses no force option when git has no registration of the folder', async () => {
    const s = await scratch('no registration');
    await s.lose(s.wt);
    await fsPromises.rename(path.join(s.repo.dir, '.git', 'worktrees', 'wt'), path.join(s.root, 'registration'));

    expect(await s.recreate()).toEqual({ outcome: 'created' });
    expect(s.adds()).toEqual([`'git' 'worktree' 'add' '${s.wt}' 'work'`]);
  });

  for (const [file, why] of [
    ['uncommitted.txt', 'an uncommitted file'],
    ['ignored.txt', 'nothing but an ignored file'],
  ] as const) {
    it(`does nothing for a folder that came back before the last look, holding ${why}`, async () => {
      const s = await scratch(`came back ${file}`);
      const aside = await s.lose(s.wt);
      expect(await s.obstacle()).toBeNull();
      await fsPromises.rename(aside, s.wt);
      await Bun.write(path.join(s.wt, file), 'keep me');

      expect(await s.recreate()).toEqual({ outcome: 'not-lost' });

      expect(await exists(path.join(s.wt, file))).toBe(true);
      expect(s.adds()).toEqual([]);
    });

    it(`keeps a folder that came back right before the add, holding ${why}`, async () => {
      const s = await scratch(`came back late ${file}`);
      const aside = await s.lose(s.wt);
      await Bun.write(path.join(aside, file), 'keep me');
      s.before("'worktree' 'add'", () => fsPromises.rename(aside, s.wt));

      // Not `created`: a set-up would then be run over these files.
      expect(await s.recreate()).toEqual({ outcome: 'failed' });

      expect(s.adds()).toHaveLength(1);
      expect(await Bun.file(path.join(s.wt, file)).text()).toBe('keep me');
    });
  }

  it('does nothing when the parent directory cannot be seen', async () => {
    const s = await scratch('parent away');
    await s.lose(s.parent);

    expect(await s.recreate()).toEqual({ outcome: 'not-lost' });
    expect(await s.registered()).toContain(`worktree ${s.wt}\n`);
  });

  for (const [name, arrange] of [
    ['a file at the path', (wt: string) => Bun.write(wt, 'x')],
    ['a link that leads nowhere at the path', (wt: string) => fsPromises.symlink(`${wt}-nowhere`, wt)],
  ] as const) {
    it(`reports path-taken for ${name}`, async () => {
      const s = await scratch(name);
      await s.lose(s.wt);
      await arrange(s.wt);

      expect(await s.obstacle()).toBe('path-taken');
      expect(await s.recreate()).toEqual({ outcome: 'not-lost' });
      expect(await s.registered()).toContain(`worktree ${s.wt}\n`);
    });
  }

  it('reports branch-gone for a branch that does not exist, and for none', async () => {
    const s = await scratch('branch gone');
    await s.lose(s.wt);
    await s.repo.git(['update-ref', '-d', 'refs/heads/work']);

    expect(await s.obstacle()).toBe('branch-gone');
    expect(await s.repo.git(['worktree', 'list'])).toContain(s.wt);
  });

  it('reports branch-in-use when the branch is checked out elsewhere', async () => {
    const s = await scratch('branch in use');
    await s.lose(s.wt);
    await s.repo.git(['-C', s.other, 'checkout', '--ignore-other-worktrees', 'work']);

    expect(await s.obstacle()).toBe('branch-in-use');
  });

  it('refuses a branch that was checked out elsewhere right before the add', async () => {
    const s = await scratch('branch taken late');
    await s.lose(s.wt);
    expect(await s.obstacle()).toBeNull();
    s.before("'worktree' 'list'", () => s.repo.git(['-C', s.other, 'checkout', '--ignore-other-worktrees', 'work']));

    expect(await s.recreate()).toEqual({ outcome: 'obstacle', obstacle: 'branch-in-use' });
    expect(s.adds()).toEqual([]);
  });

  it('reports worktree-locked and leaves the registration', async () => {
    const s = await scratch('locked');
    await s.repo.git(['worktree', 'lock', s.wt]);
    await s.lose(s.wt);

    expect(await s.obstacle()).toBe('worktree-locked');
    expect(await s.recreate()).toEqual({ outcome: 'obstacle', obstacle: 'worktree-locked' });
    expect(await s.registered()).toContain(`worktree ${s.wt}\n`);
  });

  it('does not add over a registration that is on another branch', async () => {
    const s = await scratch('other branch');
    await s.repo.git(['-C', s.wt, 'checkout', '-b', 'elsewhere']);
    await s.lose(s.wt);

    expect(await s.obstacle()).toBe('path-taken');
    expect(await s.recreate()).toEqual({ outcome: 'obstacle', obstacle: 'path-taken' });
    expect(await s.registered()).toContain('branch refs/heads/elsewhere');
  });

  it('leaves at most the registration of the missing folder after a failed add, which the next one replaces', async () => {
    const s = await scratch('failed add');
    await s.lose(s.wt);
    await fsPromises.chmod(s.parent, 0o555);
    try {
      expect(await s.recreate()).toEqual({ outcome: 'failed' });
    } finally {
      await fsPromises.chmod(s.parent, 0o755);
    }

    expect((await s.registered()).split(`worktree ${s.wt}\n`).length).toBeLessThanOrEqual(2);
    expect(await s.recreate()).toEqual({ outcome: 'created' });
    expect((await s.registered()).split(`worktree ${s.wt}\n`)).toHaveLength(2);
  });

  for (const locked of [false, true]) {
    it(`never counts an add stopped by its time limit as created (${locked ? 'still locked' : 'on its branch'})`, async () => {
      const s = await scratch(`stopped add ${locked}`);
      await s.lose(s.wt);
      s.stopTheAdd(locked);

      // `failed` runs no set-up and gets a person told.
      expect(await s.recreate()).toEqual({ outcome: 'failed' });

      expect(await exists(path.join(s.wt, '.gitignore'))).toBe(true);
      expect(await s.registered()).toContain('branch refs/heads/work');
    });
  }

  it('counts a folder that was checked out although the checkout hook failed', async () => {
    const s = await scratch('failing hook');
    await s.lose(s.wt);
    const hooks = path.join(s.root, 'hooks');
    await fsPromises.mkdir(hooks);
    await Bun.write(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n');
    await fsPromises.chmod(path.join(hooks, 'post-checkout'), 0o755);
    await s.repo.git(['config', 'core.hooksPath', hooks]);

    expect(await s.recreate()).toEqual({ outcome: 'created' });
  });
});
