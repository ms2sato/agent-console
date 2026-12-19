/**
 * The default `inspectRepositoryPath` against real git: in a dry run it is the only validation, so it
 * must refuse what `registerRepository` would refuse read-only. It needs a real temp directory and real
 * git, so it runs in the second (real-fs) `bun test` invocation listed in `package.json`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertRealFs } from '../../../__tests__/utils/memfs-detection.js';
import { createScratchGitRepo, type ScratchGitRepo } from '../../../__tests__/utils/scratch-git.js';
import { inspectRepositoryPath } from '../apply.js';

describe('inspectRepositoryPath (real git)', () => {
  let workDir: string;
  let scratch: ScratchGitRepo;

  beforeEach(async () => {
    await assertRealFs('inspect-repository-path-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'inspect-repository-path-')));
    scratch = await createScratchGitRepo({ parentDir: workDir });
  });

  afterEach(async () => {
    await scratch.cleanup();
    await rm(workDir, { recursive: true, force: true });
  });

  it('accepts a normal checkout', async () => {
    expect(await inspectRepositoryPath(scratch.dir)).toBeNull();
  });

  it('reports a path that does not exist and a directory that is not a repository', async () => {
    expect(await inspectRepositoryPath(path.join(workDir, 'nope'))).toBe('missing');
    expect(await inspectRepositoryPath(workDir)).toBe('not-a-git-repository');
  });

  it('refuses a bare clone without remote.origin.fetch, as registration does', async () => {
    const bare = path.join(workDir, 'bare.git');
    await scratch.git(['clone', '--bare', scratch.dir, bare]);

    expect(await inspectRepositoryPath(bare)).toBe('bare-missing-refspec');
  });

  it('accepts a bare clone once remote.origin.fetch is configured', async () => {
    const bare = path.join(workDir, 'bare.git');
    await scratch.git(['clone', '--bare', scratch.dir, bare]);
    await scratch.git(['-C', bare, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);

    expect(await inspectRepositoryPath(bare)).toBeNull();
  });

  it('accepts a bare repository that has no remote at all', async () => {
    const bare = path.join(workDir, 'local-bare.git');
    await scratch.git(['init', '--bare', bare]);

    expect(await inspectRepositoryPath(bare)).toBeNull();
  });
});
