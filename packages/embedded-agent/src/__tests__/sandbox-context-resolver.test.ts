import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as path from 'node:path';
import { resolveSandboxContext, SandboxGitResolutionError } from '../sandbox-context-resolver.js';
import { GIT_LOCATION_ENV_VARS } from '@agent-console/shared';

const dirs: string[] = [];

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Mirrors `sandbox-options-builder.test.ts`'s own fixture helper (same
 * package, so no TS6059 cross-package import restriction applies here --
 * duplicated anyway to keep each test file's fixture self-contained, same
 * convention that file's own header documents for its cross-package case).
 */
async function isolatedGitEnv(): Promise<Record<string, string>> {
  const configDir = await mkTmp('sandbox-context-gitconfig-');
  const configPath = path.join(configDir, 'gitconfig');
  await writeFile(configPath, '[user]\n\tname = test\n\temail = test@example.com\n');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GIT_CONFIG_GLOBAL: configPath,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of GIT_LOCATION_ENV_VARS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG' || key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CONFIG_COUNT') {
      delete env[key];
    } else if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

const HOME = '/home/sandbox-context-test-user';

describe('resolveSandboxContext', () => {
  it('runs git in the given directory, not the process directory', async () => {
    const dir = await realpath(await mkTmp('sandbox-context-cwd-'));
    Bun.spawnSync(['git', 'init'], { cwd: dir, env: await isolatedGitEnv(), stdout: 'ignore', stderr: 'ignore' });

    const result = await resolveSandboxContext(dir, { homeDirImpl: () => HOME });

    expect(process.cwd()).not.toBe(dir);
    expect(result.gitDir).toBe(join(dir, '.git'));
    expect(result.gitRedirectFile).toBeNull();
  });

  it('returns the homeDir from homeDirImpl and resolves no git overlay for a "not a git repository" cwd, without throwing', async () => {
    const dir = await mkTmp('sandbox-context-no-git-');
    const result = await resolveSandboxContext(dir, { homeDirImpl: () => HOME });
    expect(result.homeDir).toBe(HOME);
    expect(result.gitCommonDir).toBeNull();
    expect(result.gitDir).toBeNull();
    expect(result.gitRedirectFile).toBeNull();
  });

  it('a plain clone resolves gitCommonDir/gitDir to <cwd>/.git and no redirect file', async () => {
    const dir = await mkTmp('sandbox-context-plain-clone-');
    const env = await isolatedGitEnv();
    const init = Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
    expect(init.exitCode).toBe(0);

    const result = await resolveSandboxContext(dir, { homeDirImpl: () => HOME });
    expect(result.gitCommonDir).toBe(path.join(dir, '.git'));
    expect(result.gitDir).toBe(path.join(dir, '.git'));
    expect(result.gitRedirectFile).toBeNull();
  });

  it('a linked worktree resolves the gitdir-redirect-file at the worktree root, with gitCommonDir/gitDir pointing at the MAIN repo', async () => {
    const mainDir = await mkTmp('sandbox-context-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-context-worktree-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'ctx-wt-branch', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);

    const result = await resolveSandboxContext(worktreeDir, { homeDirImpl: () => HOME });
    expect(result.gitRedirectFile).toBe(path.join(worktreeDir, '.git'));
    expect(result.gitCommonDir).toBe(path.join(mainDir, '.git'));
  });

  it('a SUBDIRECTORY of a linked worktree still anchors the redirect file on the real worktree ROOT, not the subdirectory', async () => {
    const mainDir = await mkTmp('sandbox-context-main-sub-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-context-worktree-sub-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'ctx-wt-branch-sub', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);
    const subDir = path.join(worktreeDir, 'subdir');
    await Bun.$`mkdir -p ${subDir}`.quiet();

    const result = await resolveSandboxContext(subDir, { homeDirImpl: () => HOME });
    expect(result.gitRedirectFile).toBe(path.join(worktreeDir, '.git'));
    expect(result.gitRedirectFile).not.toBe(path.join(subDir, '.git'));
  });

  it('ignores GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE/GIT_CEILING_DIRECTORIES/GIT_OBJECT_DIRECTORY set in the environment -- resolution stays anchored on the real cwd, never an env-redirected decoy repository', async () => {
    const mainDir = await mkTmp('sandbox-context-envleak-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-context-envleak-worktree-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'ctx-wt-branch-envleak', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);

    const decoyDir = await mkTmp('sandbox-context-envleak-decoy-');
    Bun.spawnSync(['git', 'init'], { cwd: decoyDir, env, stdout: 'ignore', stderr: 'ignore' });

    const saved: Record<string, string | undefined> = {};
    const poison: Record<string, string> = {
      GIT_DIR: path.join(decoyDir, '.git'),
      GIT_WORK_TREE: decoyDir,
      GIT_COMMON_DIR: path.join(decoyDir, '.git'),
      GIT_INDEX_FILE: path.join(decoyDir, '.git', 'index'),
      GIT_CEILING_DIRECTORIES: decoyDir,
      GIT_OBJECT_DIRECTORY: path.join(decoyDir, '.git', 'objects'),
    };
    for (const [key, value] of Object.entries(poison)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      const result = await resolveSandboxContext(worktreeDir, { homeDirImpl: () => HOME });
      expect(result.gitRedirectFile).toBe(path.join(worktreeDir, '.git'));
      expect(result.gitCommonDir).toBe(path.join(mainDir, '.git'));
      expect(result.gitCommonDir).not.toContain(decoyDir);
      expect(result.gitRedirectFile).not.toContain(decoyDir);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('a git failure that is NOT "not a git repository" throws SandboxGitResolutionError', async () => {
    const dir = await mkTmp('sandbox-context-git-failure-');
    await expect(
      resolveSandboxContext(dir, {
        homeDirImpl: () => HOME,
        gitRevParseImpl: async () => {
          throw new SandboxGitResolutionError('git rev-parse failed (exit 128): some other fatal error');
        },
      }),
    ).rejects.toThrow(SandboxGitResolutionError);
  });
});
