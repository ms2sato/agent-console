import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSandboxShimArgs, SANDBOX_SHIM_CWD, SANDBOX_SHIM_SOURCE, SANDBOX_SHIM_START } from '../sandbox-shim.js';

describe('the sandbox shim source', () => {
  it('is one line with no character a shell would need quoting for inside single quotes', () => {
    expect(SANDBOX_SHIM_SOURCE).not.toMatch(/['\n\r$`\\!]/);
  });

  it('keeps the directory and the CLI path out of the source', () => {
    expect(buildSandboxShimArgs({ directory: '/command/dir', cliPath: '/cli.js' }).slice(-4)).toEqual([
      SANDBOX_SHIM_SOURCE,
      SANDBOX_SHIM_START,
      '/command/dir',
      '/cli.js',
    ]);
  });
});

describe('the sandbox shim, run by bun', () => {
  let root: string;
  let cliPath: string;
  let directory: string;
  let marker: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-shim-')));
    cliPath = join(root, 'cli.mjs');
    directory = join(root, 'command dir');
    marker = join(root, 'ran');
    mkdirSync(directory);
    // Stands in for the CLI: records that it ran, then reports where and with what.
    writeFileSync(
      cliPath,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, '');
console.log(
  JSON.stringify({ cwd: process.cwd(), script: process.argv[1], execArgv: process.execArgv, args: process.argv.slice(2) }),
);
`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(paths: { directory?: string; cliPath?: string } = {}, args: string[] = [], cwd = SANDBOX_SHIM_CWD) {
    const shimArgs = buildSandboxShimArgs({ directory, cliPath, ...paths });
    const result = Bun.spawnSync([process.execPath, ...shimArgs, ...args], { cwd });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }

  function expectRefused(result: ReturnType<typeof run>, message: string) {
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toContain(`sandbox start failed: ${message}`);
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stdout).toBe('');
    expect(existsSync(marker)).toBe(false);
  }

  it('enters the directory and hands the CLI its own arguments unchanged', () => {
    const args = ['--settings', '/a b/config.json', '-c', `echo "a b" 'c' $HOME`, '-leading', '--', '', 'sandbox-start'];

    const result = run({}, args);

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ cwd: directory, script: cliPath, execArgv: [], args });
    expect(existsSync(marker)).toBe(true);
  });

  it('refuses a directory that is missing', () => {
    expectRefused(run({ directory: join(root, 'absent') }), 'cannot enter');
  });

  it('refuses a directory that is a file', () => {
    expectRefused(run({ directory: cliPath }), 'cannot enter');
  });

  it.skipIf(process.getuid?.() === 0)('refuses a directory that cannot be entered', () => {
    chmodSync(directory, 0o000);
    try {
      expectRefused(run(), 'cannot enter');
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it('refuses a CLI path that does not exist', () => {
    expectRefused(run({ cliPath: join(root, 'absent.js') }), 'cannot load');
  });

  it('refuses a relative CLI path, though the command directory holds a file of that name', () => {
    writeFileSync(join(directory, 'cli.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, '');`);

    expectRefused(run({ cliPath: 'cli.mjs' }), 'not an absolute path');
    expectRefused(run({ cliPath: './cli.mjs' }, [], directory), 'not an absolute path');
  });

  it('refuses a relative directory', () => {
    expectRefused(run({ directory: 'command dir' }, [], root), 'not an absolute path');
  });
});
