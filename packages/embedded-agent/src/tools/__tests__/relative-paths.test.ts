/**
 * Every builtin file tool given a relative path acts in the session directory,
 * not the process directory. The process directory is a second directory holding
 * same-named files with other contents.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { bashTool } from '../bash.js';
import { editTool } from '../edit.js';
import { globTool } from '../glob.js';
import { grepTool } from '../grep.js';
import { readTool } from '../read.js';
import { writeTool } from '../write.js';
import type { BuiltinToolContext } from '../types.js';

describe('builtin tools with a relative path', () => {
  let previousDir: string;
  let sessionDir: string;
  let processDir: string;
  let ctx: BuiltinToolContext;

  const makeDir = async (marker: string) => {
    const dir = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), `ea-${marker}-`)));
    await fsPromises.mkdir(path.join(dir, 'sub'));
    await fsPromises.writeFile(path.join(dir, 'sub', 'note.txt'), `marker ${marker}`);
    await fsPromises.writeFile(path.join(dir, 'sub', `only-${marker}.txt`), 'x');
    return dir;
  };
  const read = (dir: string, file: string) => fsPromises.readFile(path.join(dir, file), 'utf8');

  beforeEach(async () => {
    previousDir = process.cwd();
    sessionDir = await makeDir('session');
    processDir = await makeDir('process');
    process.chdir(processDir);
    ctx = { locationPath: sessionDir, bashRules: { deny: [], ask: [], allow: [] } };
  });

  afterEach(async () => {
    process.chdir(previousDir);
    await fsPromises.rm(sessionDir, { recursive: true, force: true });
    await fsPromises.rm(processDir, { recursive: true, force: true });
  });

  it('runs with the process directory different from the session directory', () => {
    expect(process.cwd()).toBe(processDir);
    expect(processDir).not.toBe(sessionDir);
  });

  it('Read reads the session file', async () => {
    const result = await readTool.execute({ path: 'sub/note.txt' }, ctx);

    expect(result).toEqual({ ok: true, result: '1\tmarker session' });
  });

  it('Write writes into the session directory', async () => {
    const result = await writeTool.execute({ file_path: 'sub/new.txt', content: 'written' }, ctx);

    expect(result.ok).toBe(true);
    expect(await read(sessionDir, 'sub/new.txt')).toBe('written');
    expect(await fsPromises.exists(path.join(processDir, 'sub/new.txt'))).toBe(false);
  });

  it('Edit edits the session file', async () => {
    const result = await editTool.execute(
      { file_path: 'sub/note.txt', old_string: 'marker', new_string: 'edited' },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(await read(sessionDir, 'sub/note.txt')).toBe('edited session');
    expect(await read(processDir, 'sub/note.txt')).toBe('marker process');
  });

  it.each([
    ['a relative path argument', { pattern: 'only-*.txt', path: 'sub' }],
    ['no path argument', { pattern: 'sub/only-*.txt' }],
  ])(
    'Glob searches the session directory with %s',
    async (_label, args) => {
      const result = await globTool.execute(args, ctx);

      expect(result).toEqual({ ok: true, result: path.join(sessionDir, 'sub/only-session.txt') });
    },
  );

  it.each([
    ['a relative path argument', { pattern: 'marker', path: 'sub' }],
    ['no path argument', { pattern: 'marker' }],
  ])(
    'Grep searches the session directory with %s',
    async (_label, args) => {
      const result = await grepTool.execute(args, ctx);

      expect(result).toEqual({ ok: true, result: path.join(sessionDir, 'sub/note.txt') });
    },
  );

  it('Bash runs in the session directory', async () => {
    const result = await bashTool.execute({ command: 'pwd -P && cat sub/note.txt' }, ctx);

    expect(result).toEqual({ ok: true, result: `${sessionDir}\nmarker session` });
  });
});
