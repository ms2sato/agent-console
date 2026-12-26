import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  ClaudeCodeRefusalError,
  DECLARED_CLAUDE_CODE_VERSION,
  findClaudeCode,
  parseClaudeCodeVersion,
  resolveClaudeCode,
} from '../claude-code-resolver.js';

const UNREADABLE =
  'The version of the installed Claude Code could not be read. Update or reinstall it, then start the agent again.';
const NOT_INSTALLED = 'Claude Code is not installed for this account. Install it, then start the agent again.';

let root: string;
let home: string;
let pathDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-resolver-')));
  home = join(root, 'home');
  pathDir = join(root, 'bin');
  mkdirSync(home);
  mkdirSync(pathDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeScript(file: string, body: string, mode = 0o755): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, mode);
  return file;
}

const homeCandidate = () => join(home, '.local', 'bin', 'claude');
const printing = (output: string) => `printf '%s\\n' '${output}'`;

async function refusalOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(ClaudeCodeRefusalError);
  return (error as ClaudeCodeRefusalError).message;
}

describe('findClaudeCode', () => {
  it('prefers <home>/.local/bin/claude over one on PATH', () => {
    writeScript(homeCandidate(), 'exit 0');
    writeScript(join(pathDir, 'claude'), 'exit 0');

    expect(findClaudeCode({ homeDir: home, pathEnv: pathDir })).toBe(homeCandidate());
  });

  it('falls back to PATH when the home candidate is not executable', () => {
    writeScript(homeCandidate(), 'exit 0', 0o644);
    const onPath = writeScript(join(pathDir, 'claude'), 'exit 0');

    expect(findClaudeCode({ homeDir: home, pathEnv: pathDir })).toBe(onPath);
  });

  it('falls back to PATH when the home candidate is a directory', () => {
    mkdirSync(homeCandidate(), { recursive: true });
    const onPath = writeScript(join(pathDir, 'claude'), 'exit 0');

    expect(findClaudeCode({ homeDir: home, pathEnv: pathDir })).toBe(onPath);
  });

  it('takes the first PATH entry that holds an executable file', () => {
    const skipped = join(root, 'first');
    writeScript(join(skipped, 'claude'), 'exit 0', 0o644);
    const second = writeScript(join(pathDir, 'claude'), 'exit 0');
    writeScript(join(root, 'third', 'claude'), 'exit 0');

    expect(findClaudeCode({ homeDir: home, pathEnv: [skipped, pathDir, join(root, 'third')].join(':') })).toBe(second);
  });

  it('follows symlinks, and skips one that points nowhere', () => {
    const target = writeScript(join(root, 'versions', '2.1.300'), 'exit 0');
    mkdirSync(dirname(homeCandidate()), { recursive: true });
    symlinkSync(join(root, 'missing'), homeCandidate());
    symlinkSync(target, join(pathDir, 'claude'));

    expect(findClaudeCode({ homeDir: home, pathEnv: pathDir })).toBe(join(pathDir, 'claude'));

    rmSync(homeCandidate());
    symlinkSync(target, homeCandidate());
    expect(findClaudeCode({ homeDir: home, pathEnv: pathDir })).toBe(homeCandidate());
  });

  it('skips relative and empty PATH entries: they would be resolved against the working directory', () => {
    const workingDir = join(root, 'workingDir');
    writeScript(join(workingDir, 'claude'), 'exit 0');
    writeScript(join(workingDir, 'tools', 'claude'), 'exit 0');
    const previousCwd = process.cwd();
    process.chdir(workingDir);
    try {
      expect(findClaudeCode({ homeDir: home, pathEnv: ':.:tools:' })).toBeNull();
      const onPath = writeScript(join(pathDir, 'claude'), 'exit 0');
      expect(findClaudeCode({ homeDir: home, pathEnv: `:.:tools::${pathDir}` })).toBe(onPath);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('skips a relative home directory', () => {
    writeScript(homeCandidate(), 'exit 0');

    expect(findClaudeCode({ homeDir: relative(process.cwd(), home), pathEnv: '' })).toBeNull();
  });

  it('finds none with an empty PATH and no home candidate', () => {
    expect(findClaudeCode({ homeDir: home, pathEnv: '' })).toBeNull();
  });
});

describe('parseClaudeCodeVersion', () => {
  it('reads the leading major.minor.patch', () => {
    expect(parseClaudeCodeVersion('2.1.358 (Claude Code)\n')).toBe('2.1.358');
  });

  it.each(['', 'claude', '2.1', 'v2.1.238', 'version 2.1.238'])('reads nothing from %p', (output) => {
    expect(parseClaudeCodeVersion(output)).toBeNull();
  });
});

describe('resolveClaudeCode', () => {
  const resolveWith = (body: string, versionTimeoutMs?: number) => {
    writeScript(homeCandidate(), body);
    return resolveClaudeCode({ homeDir: home, pathEnv: '', versionTimeoutMs });
  };

  it('declares the version the installed SDK declares', () => {
    const sdkEntry = Bun.resolveSync('@anthropic-ai/claude-agent-sdk', import.meta.dir);
    const sdkPackage = JSON.parse(readFileSync(join(dirname(sdkEntry), 'package.json'), 'utf8')) as {
      claudeCodeVersion: string;
    };

    expect(DECLARED_CLAUDE_CODE_VERSION).toBe(sdkPackage.claudeCodeVersion);
  });

  // The floor under test is 2.1.238 (pinned to the SDK above).
  it.each(['2.1.238', '2.1.239', '2.1.1000', '2.2.0', '3.0.0'])('accepts %s', async (version) => {
    expect(await resolveWith(printing(`${version} (Claude Code)`))).toEqual({ path: homeCandidate(), version });
  });

  it.each(['2.1.237', '2.1.99', '2.0.999', '1.9.999'])('refuses %s as older', async (version) => {
    expect(await refusalOf(resolveWith(printing(`${version} (Claude Code)`)))).toBe(
      `The installed Claude Code (${version}) is older than this server supports (2.1.238 or newer). Update it, then start the agent again.`,
    );
  });

  it.each([
    ['no output', 'exit 0'],
    ['garbage', printing('not a version')],
    ['two-part version', printing('2.1')],
    ['a non-zero exit, even with a version printed', `${printing('2.1.300')}; exit 1`],
  ])('reports the version unreadable on %s', async (_case, body) => {
    expect(await refusalOf(resolveWith(body))).toBe(UNREADABLE);
  });

  it.each([
    ['accepted', '2.1.300'],
    ['refused as older', '2.1.99'],
  ])('reports a read version once when it is %s', async (_case, version) => {
    const read: string[] = [];
    writeScript(homeCandidate(), printing(version));

    await resolveClaudeCode({ homeDir: home, pathEnv: '', onVersionRead: (v) => read.push(v) }).catch(() => {});

    expect(read).toEqual([version]);
  });

  it.each([
    ['none is installed', null],
    ['the version is unreadable', `${printing('2.1.300')}; exit 1`],
  ])('reports no version when %s', async (_case, body) => {
    const read: string[] = [];
    if (body !== null) writeScript(homeCandidate(), body);

    await refusalOf(resolveClaudeCode({ homeDir: home, pathEnv: '', onVersionRead: (v) => read.push(v) }));

    expect(read).toEqual([]);
  });

  it('reports the version unreadable when the file cannot be started', async () => {
    writeScript(homeCandidate(), 'exit 0');
    writeFileSync(homeCandidate(), '#!/nonexistent/interpreter\n');

    expect(await refusalOf(resolveClaudeCode({ homeDir: home, pathEnv: '' }))).toBe(UNREADABLE);
  });

  it('gives up at the time limit, even while a child process holds the output open', async () => {
    const startedAt = Date.now();

    expect(await refusalOf(resolveWith(`${printing('2.1.300')}; sleep 4`, 200))).toBe(UNREADABLE);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('runs --version from the home directory', async () => {
    await resolveWith(`pwd -P > args; printf '%s' "$*" >> args; ${printing('2.1.300')}`);

    expect(readFileSync(join(home, 'args'), 'utf8')).toBe(`${home}\n--version`);
  });

  it('runs a binary whose path a shell would split or expand', async () => {
    const oddHome = join(root, 'a $HOME; dir');
    writeScript(join(oddHome, '.local', 'bin', 'claude'), printing('2.1.300'));

    expect((await resolveClaudeCode({ homeDir: oddHome, pathEnv: '' })).version).toBe('2.1.300');
  });

  it('refuses when none is installed', async () => {
    expect(await refusalOf(resolveClaudeCode({ homeDir: home, pathEnv: pathDir }))).toBe(NOT_INSTALLED);
  });
});
