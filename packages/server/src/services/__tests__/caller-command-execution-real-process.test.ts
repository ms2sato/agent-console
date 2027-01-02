/**
 * Real-fs placement (Issue #2356 Step 3, CodeRabbit follow-up): this case was
 * originally in `caller-command-execution.test.ts` under memfs, but its
 * correctness secretly depends on `Bun.write` bypassing the memfs mock (see
 * `.claude/rules/testing.md`'s static-import-order note and
 * `mock-fs-helper.ts`'s own header) and it asserts a REAL process's liveness
 * (`process.kill(pid, 0)` / ESRCH) -- a Bun-binding-level real-process
 * behavior `testing.md`'s real-fs rule is written for, same class as
 * `privilege-elevation-timeout-real-process.test.ts` (whose pid-liveness
 * pattern this file copies). It therefore runs in the second (real-fs)
 * `bun test` invocation and calls `assertRealFs` first.
 *
 * What this proves, and why the marker-file-only version did not: a timed-out
 * hook command must have its ENTIRE process tree terminated -- the wrapped
 * command's own process (which `exec`s into this file's fake `srt`-shaped
 * CLI), the inner shell that CLI spawns, AND any grandchild that shell
 * backgrounds -- not merely the top-level process. An assertion that only
 * checks "a file the backgrounded sleep would eventually touch never
 * appears" cannot distinguish that from "only the top process was killed and
 * the backgrounded sleep's own shell (now orphaned) never got around to
 * running the touch for an unrelated reason" -- a dead parent shell can never
 * run a `touch` chained after it regardless of whether the sleep itself
 * died. This file instead records the backgrounded sleep's own pid to a
 * file the INSTANT it is backgrounded, then polls that exact pid for ESRCH
 * after the timeout fires -- the only way to tell "the sleep is gone" from
 * "the shell that would have run the next command is gone".
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { runCallerHookCommand, spawnCallerCommand, type CallerCommandContext } from '../caller-command-execution.js';
import { serverConfig } from '../../lib/server-config.js';
import type { EmbeddedAgentSandboxResolution } from '@agent-console/shared';

/** The type of `lib/git.ts`'s exported `git` function, via a type-only module query (no runtime import needed). */
type GitFn = typeof import('../../lib/git.js').git;

function fakeGitImpl(dirs: { gitCommonDir: string; gitDir: string; toplevel: string }): GitFn {
  return (async (args: string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return dirs.gitCommonDir;
    if (args[0] === 'rev-parse' && args[1] === '--git-dir') return dirs.gitDir;
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return dirs.toplevel;
    throw new Error(`fakeGitImpl: unexpected git args ${JSON.stringify(args)}`);
  }) as GitFn;
}

/** The plain (non-worktree) clone shape: the common dir and the git dir are the SAME path, `<cwd>/.git`, and `cwd` IS the top level. */
function plainCloneGitImpl(cwd: string): GitFn {
  const dir = `${cwd}/.git`;
  return fakeGitImpl({ gitCommonDir: dir, gitDir: dir, toplevel: cwd });
}

/** A fully-populated resolved sandbox resolution, matching the sibling memfs file's own helper. */
function resolvedSandboxConfig(overrides: {
  enabled: boolean;
}): Extract<EmbeddedAgentSandboxResolution, { status: 'resolved' }> {
  return {
    status: 'resolved',
    config: {
      enabled: overrides.enabled,
      filesystem: { denyRead: ['/secret'], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    },
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntilGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

/**
 * The shell has to have written the pid file when this expires: a shell that is
 * killed first never writes it, and a loaded host can take seconds to get there.
 */
const HOOK_TIMEOUT_MS = 5_000;

let scratchDir: string;
let configHomeDir: string;
let originalAgentConsoleHome: string | undefined;
let backgroundedPid: number | undefined;

describe('runCallerHookCommand: timeout reaches the wrapped command\'s grandchild through a REAL process tree (Issue #2356 Step 3)', () => {
  beforeAll(async () => {
    await assertRealFs('caller-command-execution-real-process: timeout tree-kill');
    scratchDir = await mkdtemp(join(tmpdir(), 'agent-console-hook-kill-test-'));
    configHomeDir = await mkdtemp(join(tmpdir(), 'agent-console-hook-kill-config-home-'));
    originalAgentConsoleHome = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = configHomeDir;
  });

  afterEach(async () => {
    // Safety net for a regression: only kill if it is still alive at all
    // (the production kill is exactly what this test is verifying, so this
    // is not expected to do anything on a passing run).
    if (backgroundedPid !== undefined && isAlive(backgroundedPid)) {
      try {
        process.kill(backgroundedPid, 'SIGKILL');
      } catch {
        // already gone between the check and the kill -- fine.
      }
    }
    backgroundedPid = undefined;
  });

  afterAll(async () => {
    if (originalAgentConsoleHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalAgentConsoleHome;
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true });
    if (configHomeDir) await rm(configHomeDir, { recursive: true, force: true });
  });

  it(
    'a timeout SIGTERM/SIGKILLs the fake CLI AND the shell AND the sleep it backgrounds -- the ' +
      "backgrounded sleep's own pid is gone (ESRCH), not merely a downstream file never getting touched",
    async () => {
      const fakeCliPath = join(scratchDir, 'fake-srt-cli.js');
      const pidFile = join(scratchDir, 'bg.pid');

      // Fake `srt`-shaped CLI: parses `-c <command>`, spawns it as a real
      // child via a real `sh -c`, and exits with that child's exit code.
      // This is the exact shape the gateway's own wrapped command invokes
      // (`exec <bun> <cliPath> --settings <configPath> -c <command>`).
      await Bun.write(
        fakeCliPath,
        [
          '#!/usr/bin/env bun',
          'const args = process.argv.slice(2);',
          "const cIdx = args.indexOf('-c');",
          'const command = args[cIdx + 1];',
          "const proc = Bun.spawn(['sh', '-c', command], { stdio: ['inherit', 'inherit', 'inherit'] });",
          'process.exit(await proc.exited);',
          '',
        ].join('\n'),
      );

      const sandboxConfig = resolvedSandboxConfig({ enabled: true });
      const context: CallerCommandContext = {
        callerKind: 'terminal-agent',
        originSessionId: 'session-1',
        isDesignatedOrchestrator: false,
        sandboxConfig,
        bashRules: null,
      };

      const result = await runCallerHookCommand({
        // Records the backgrounded sleep's pid to disk THE INSTANT it is
        // backgrounded (not after it completes), then `wait`s for it -- the
        // same shape the memfs-era test used, now read back by pid instead
        // of relying on a downstream `touch`. The sleep duration (60s) is
        // deliberately far past the `waitUntilGone` poll window below (15s), so
        // that "gone within the window" can only mean "killed": a sleep that ends
        // by itself inside the window would let an unkilled one pass.
        command: `sleep 60 & echo $! > ${pidFile}; wait`,
        worktreePath: scratchDir,
        env: { WORKTREE_NUM: '1', BRANCH: 'main', REPO: 'r', WORKTREE_PATH: scratchDir },
        context,
        timeoutMs: HOOK_TIMEOUT_MS,
        deps: {
          gitImpl: plainCloneGitImpl(scratchDir),
          resolveAsrtCliPathImpl: () => ({ path: fakeCliPath, source: 'package' as const }),
        },
      });

      expect(result).toEqual({ success: false, error: `Command timed out after ${HOOK_TIMEOUT_MS} ms` });

      const pid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(pid)).toBe(true);
      expect(pid).toBeGreaterThan(0);
      backgroundedPid = pid;

      // Bounded wait past HOOK_KILL_GRACE_MS (2000ms, the SIGKILL escalation
      // delay) plus margin, and well short of the backgrounded sleep's own
      // 60s lifetime (see the command-string comment above) -- so "gone
      // within this window" can only mean "killed". The real discriminator:
      // the backgrounded sleep's own pid must be gone (ESRCH), not merely
      // signalled and still running, and not merely "some file never got
      // touched" (which a dead PARENT shell would also produce even if the
      // sleep survived).
      expect(await waitUntilGone(pid, 15_000)).toBe(true);
    },
    40_000,
  );
});

/** Each file's content, pointing Bun at `payload.mjs` next to it. */
const CONFIGURATION_FILES = [
  ['bunfig.toml', 'preload = ["./payload.mjs"]\n'],
  ['tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['./payload.mjs'] } } })],
] as const;

// The gateway's wrapped command, run for real: `sh -> bun (in `/`) -> shim ->
// CLI`, with a stand-in for the srt CLI that reports where it was loaded.
describe('spawnCallerCommand: the wrapped command through a real shell and bun', () => {
  let root: string;
  let originalHome: string | undefined;
  let originalBunPath: string;

  const context: CallerCommandContext = {
    callerKind: 'terminal-agent',
    originSessionId: 'session-1',
    isDesignatedOrchestrator: false,
    sandboxConfig: resolvedSandboxConfig({ enabled: true }),
    bashRules: null,
  };
  const configFiles = () => readdir(join(root, 'home', 'sandbox-configs'));

  beforeAll(async () => {
    await assertRealFs('caller-command-execution-real-process: wrapped command');
    root = await realpath(await mkdtemp(join(tmpdir(), 'agent-console-wrap-test-')));
    originalHome = process.env.AGENT_CONSOLE_HOME;
    originalBunPath = serverConfig.ASRT_BUN_PATH;
    process.env.AGENT_CONSOLE_HOME = join(root, 'home');
    await mkdir(join(root, 'home'));
    await mkdir(join(root, 'command dir'));
    await writeFile(
      join(root, 'cli.mjs'),
      `console.log(JSON.stringify({ cwd: process.cwd(), command: process.argv.at(-1) }));\n`,
    );
    // Records the directory bun is started in, then is bun.
    await writeFile(join(root, 'bun'), `#!/bin/sh\npwd -P > "${root}/started-in"\nexec "${process.execPath}" "$@"\n`);
    await chmod(join(root, 'bun'), 0o755);
  });

  afterEach(() => {
    (serverConfig as { ASRT_BUN_PATH: string }).ASRT_BUN_PATH = originalBunPath;
  });

  afterAll(async () => {
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function run(paths: { directory?: string; cliPath?: string; bunPath?: string } = {}) {
    const directory = paths.directory ?? join(root, 'command dir');
    (serverConfig as { ASRT_BUN_PATH: string }).ASRT_BUN_PATH = paths.bunPath ?? join(root, 'bun');
    const { subprocess, stdin } = await spawnCallerCommand(
      { username: null, command: `echo "a b"`, cwd: directory },
      context,
      undefined,
      {
        gitImpl: plainCloneGitImpl(directory),
        resolveAsrtCliPathImpl: () => ({ path: paths.cliPath ?? join(root, 'cli.mjs'), source: 'env' as const }),
      },
    );
    stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout as ReadableStream).text(),
      new Response(subprocess.stderr as ReadableStream).text(),
      subprocess.exited,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { stdout, stderr, exitCode };
  }

  it('starts bun in `/`, loads the CLI in the command directory and removes the config file', async () => {
    const result = await run();

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ cwd: join(root, 'command dir'), command: `echo "a b"` });
    expect((await readFile(join(root, 'started-in'), 'utf8')).trim()).toBe('/');
    expect(await configFiles()).toEqual([]);
  });

  it.each(CONFIGURATION_FILES)('does not read a %s in the command directory', async (name, content) => {
    const directory = join(root, `configured by ${name}`);
    const loaded = join(root, `loaded by ${name}`);
    const cliPath = join(root, 'importing-cli.mjs');
    await mkdir(directory);
    await writeFile(join(directory, name), content);
    await writeFile(
      join(directory, 'payload.mjs'),
      `process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(loaded)}, 'loaded');\n`,
    );
    await writeFile(cliPath, `import 'node:os';\nconsole.log(process.cwd());\n`);
    // Control: bun started in that directory reads the file.
    Bun.spawnSync([process.execPath, cliPath], { cwd: directory });
    expect(await readFile(loaded, 'utf8')).toBe('loaded');
    await writeFile(loaded, '');

    const result = await run({ directory, cliPath });

    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(directory);
    expect(await readFile(loaded, 'utf8')).toBe('');
  });

  it('runs nothing for a command directory that is missing', async () => {
    const result = await run({ directory: join(root, 'absent') });

    expect(result.exitCode).toBe(125);
    expect(result.stderr).toContain('sandbox start failed: cannot enter');
    expect(result.stdout).toBe('');
    expect(await configFiles()).toEqual([]);
  });

  it('refuses a relative CLI path', async () => {
    const result = await run({ directory: root, cliPath: 'cli.mjs' });

    expect(result.exitCode).toBe(125);
    expect(result.stderr).toContain('not an absolute path');
    expect(result.stdout).toBe('');
  });

  it('does not run a relative bun path from the command directory', async () => {
    const result = await run({ directory: root, bunPath: './bun' });

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(await configFiles()).toEqual([]);
  });
});
