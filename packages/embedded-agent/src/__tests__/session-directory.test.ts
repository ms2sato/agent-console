import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findSessionDirectoryProblem } from '../session-directory.js';

// Root may search any directory, so a mode-based denial cannot be observed as root.
const isRoot = process.getuid?.() === 0;

describe('findSessionDirectoryProblem', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'embedded-agent-session-directory-'));
    await mkdir(join(root, 'dir'));
    await mkdir(join(root, 'closed'), { mode: 0o600 });
    await mkdir(join(root, 'closed-parent'));
    await mkdir(join(root, 'closed-parent', 'child'));
    await chmod(join(root, 'closed-parent'), 0o600);
    await writeFile(join(root, 'file'), '');
    await symlink(join(root, 'dir'), join(root, 'link'));
  });

  afterAll(async () => {
    await chmod(join(root, 'closed'), 0o700);
    await chmod(join(root, 'closed-parent'), 0o700);
    await rm(root, { recursive: true, force: true });
  });

  it('accepts a directory, directly or through a symlink', async () => {
    expect(await findSessionDirectoryProblem(join(root, 'dir'))).toBeNull();
    expect(await findSessionDirectoryProblem(join(root, 'link'))).toBeNull();
  });

  it('reports a missing directory', async () => {
    const path = join(root, 'missing');
    expect(await findSessionDirectoryProblem(path)).toBe(`Session directory does not exist: ${path}`);
  });

  it('reports a path that is a file', async () => {
    const path = join(root, 'file');
    expect(await findSessionDirectoryProblem(path)).toBe(`Session directory is not a directory: ${path}`);
  });

  it.skipIf(isRoot)('reports a directory that cannot be entered', async () => {
    const path = join(root, 'closed');
    expect(await findSessionDirectoryProblem(path)).toBe(`Session directory cannot be entered (EACCES): ${path}`);
  });

  it.skipIf(isRoot)('reports a directory behind a parent that cannot be searched', async () => {
    const path = join(root, 'closed-parent', 'child');
    expect(await findSessionDirectoryProblem(path)).toBe(`Session directory cannot be accessed (EACCES): ${path}`);
  });
});
