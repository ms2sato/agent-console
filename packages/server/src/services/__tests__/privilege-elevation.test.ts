import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as os from 'node:os';
import type { FileSink } from 'bun';
import {
  runAsUser,
  rmRecursiveAsUser,
  writeUserOwnedSecretFile,
  killAsUser,
  killProcessGroupAsUser,
  isProcessGroupAliveAsUser,
  probeProcessGroupAsUser,
  discoverElevatedPgid,
  spawnAsUser,
  buildSpawnArgs,
  buildInnerCommand,
  CWD_FAILED_EXIT_CODE,
  TIMEOUT_DRAIN_BUDGET_MS,
  shellEscape,
  shouldElevateForUser,
  isMultiUserAuthMode,
  type RunAsUserOpts,
  type RunAsUserResult,
  type SpawnAsUserOpts,
  type SpawnFn,
  buildStdinPreambleDelivery,
} from '../privilege-elevation.js';
import { readElevatedShellText } from '../../__tests__/utils/elevated-preamble.js';
import { shellEscape as elevationArgsShellEscape, CWD_FAILED_SENTINEL } from '../elevation-args.js';

interface CapturedSpawn {
  args: string[];
  options: Parameters<typeof Bun.spawn>[1];
}

/**
 * The subset of Bun's `Subprocess` shape that `runAsUser` actually consumes.
 * Declaring it explicitly lets the fake be typed without casting through
 * `unknown` (which the repo's TypeScript guideline prohibits).
 *
 * NOTE on `exited`: Bun's `.d.ts` declares `Promise<number>`, but at runtime
 * a signal-killed process resolves to `null` (with `signalCode` carrying the
 * signal name). The fake intentionally models that runtime semantics so the
 * helper's null-normalization path is genuinely exercised; we therefore type
 * `exited` as `Promise<number | null>` here, which is the truer shape.
 * `runAsUser` is the layer responsible for re-narrowing back to `number`.
 */
interface FakeProc {
  exited: Promise<number | null>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  pid: number;
  kill: (signal?: NodeJS.Signals | number) => void;
}

/**
 * `SpawnFn` is typed to match `Bun.spawn`'s return value (`Subprocess`), but
 * `runAsUser` only touches the four properties on `FakeProc`. We bridge the
 * two via a single, deliberate cast at the fake's boundary -- this is a
 * structural-subtype escape that is allowed (no `unknown` intermediate).
 */
type FakeSpawnFn = (
  args: string[],
  options: Parameters<typeof Bun.spawn>[1],
) => FakeProc;

/**
 * Build a fake spawn that records the invocation and returns the canned
 * stdout/stderr/exitCode. Mirrors the runtime shape `Bun.spawn` returns so
 * `runAsUser` consumes it identically.
 *
 * Bun reports signal-killed processes with `exitCode === null` and
 * `signalCode` carrying the signal name. The fake reproduces that contract:
 * when `blockUntilKill` is true, `proc.exited` only resolves when `kill()`
 * fires, and it resolves with `null` (NOT 137). The helper under test is
 * responsible for normalizing that to its own timeout-exit constant.
 */
function makeFakeSpawn(
  captured: CapturedSpawn[],
  opts: {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    /**
     * When set, the FIRST spawn's `proc.exited` only resolves once `kill()` is
     * called. Later spawns (the elevated kill commands) are unaffected.
     */
    blockUntilKill?: boolean;
    /**
     * Enqueue `partial` on stdout and never close the stream: models a
     * surviving grandchild that keeps the pipe's write end open.
     */
    stdoutNeverCloses?: { partial: string };
    /** Spawns after the first (kill commands) never report an exit. */
    hangKillCommands?: boolean;
    /** Observes every `kill()` call as `(spawnIndex, signal)`. */
    onKill?: (spawnIndex: number, signal?: NodeJS.Signals | number) => void;
  } = {},
): SpawnFn {
  const stdoutText = opts.stdout ?? '';
  const stderrText = opts.stderr ?? '';
  const exitCode = opts.exitCode ?? 0;

  const fakeFn: FakeSpawnFn = (args, options) => {
    const spawnIndex = captured.length;
    captured.push({ args, options });
    const isMainSpawn = spawnIndex === 0;
    const blocksUntilKill = isMainSpawn && opts.blockUntilKill === true;

    let resolveExited!: (value: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      resolveExited = resolve;
    });
    if (!blocksUntilKill && !(opts.hangKillCommands && !isMainSpawn)) {
      resolveExited(exitCode);
    }

    const fake: FakeProc = {
      exited,
      pid: 7000 + spawnIndex,
      stdout: new ReadableStream({
        start(controller) {
          if (isMainSpawn && opts.stdoutNeverCloses) {
            controller.enqueue(new TextEncoder().encode(opts.stdoutNeverCloses.partial));
            return;
          }
          controller.enqueue(new TextEncoder().encode(stdoutText));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(stderrText));
          controller.close();
        },
      }),
      kill: (signal) => {
        opts.onKill?.(spawnIndex, signal);
        if (blocksUntilKill) {
          // Bun semantics: signal-killed -> exitCode resolves to `null`.
          // The helper under test is the layer that normalizes this to a
          // numeric timeout exit code; the fake faithfully emits the null.
          resolveExited(null);
        }
      },
    };
    return fake;
  };

  // Bridge FakeSpawnFn -> SpawnFn (which expects the full Subprocess return
  // shape). Single direct cast, no `unknown` intermediate -- allowed because
  // the helper only consumes the FakeProc subset and the cast happens once
  // at the fake's boundary.
  return fakeFn as SpawnFn;
}

function spawnedStdin(spawned: CapturedSpawn): Uint8Array {
  return (spawned.options as { stdin: Uint8Array }).stdin;
}

/** The per-call begin marker: the first line an elevated call put on stdin. */
function spawnedBeginMarker(spawned: CapturedSpawn): string {
  return new TextDecoder().decode(spawnedStdin(spawned)).split('\n', 1)[0]!;
}

const serverUsername = os.userInfo().username;
const originalAuthMode = process.env.AUTH_MODE;

describe('privilege-elevation', () => {
  beforeEach(() => {
    delete process.env.AUTH_MODE;
  });

  afterEach(() => {
    if (originalAuthMode === undefined) {
      delete process.env.AUTH_MODE;
    } else {
      process.env.AUTH_MODE = originalAuthMode;
    }
  });

  describe('shellEscape', () => {
    it('wraps plain values in single quotes', () => {
      expect(shellEscape('hello')).toBe("'hello'");
    });

    it('escapes embedded single quotes', () => {
      // foo'bar -> 'foo'\''bar'
      expect(shellEscape("foo'bar")).toBe("'foo'\\''bar'");
    });

    it('is the same function as elevation-args.ts exports (single writer, not a copy)', () => {
      expect(shellEscape).toBe(elevationArgsShellEscape);
    });
  });

  describe('isMultiUserAuthMode', () => {
    it('reads process.env at call time: true for multi-user, false for none and unset', () => {
      // AUTH_MODE deleted by beforeEach
      expect(isMultiUserAuthMode()).toBe(false);
      process.env.AUTH_MODE = 'multi-user';
      expect(isMultiUserAuthMode()).toBe(true);
      process.env.AUTH_MODE = 'none';
      expect(isMultiUserAuthMode()).toBe(false);
    });

    it('respects an injected env object over process.env', () => {
      process.env.AUTH_MODE = 'multi-user';
      expect(isMultiUserAuthMode({ AUTH_MODE: 'none' })).toBe(false);
      expect(isMultiUserAuthMode({})).toBe(false);
      delete process.env.AUTH_MODE;
      expect(isMultiUserAuthMode({ AUTH_MODE: 'multi-user' })).toBe(true);
    });

    it('rejects values other than the exact multi-user literal', () => {
      expect(isMultiUserAuthMode({ AUTH_MODE: 'Multi-User' })).toBe(false);
      expect(isMultiUserAuthMode({ AUTH_MODE: '' })).toBe(false);
    });
  });

  describe('shouldElevateForUser', () => {
    it('returns false when AUTH_MODE is unset (single-user)', () => {
      // AUTH_MODE deleted by beforeEach
      expect(shouldElevateForUser('alice')).toBe(false);
      expect(shouldElevateForUser(serverUsername)).toBe(false);
    });

    it('returns false when AUTH_MODE is set but username is null/undefined/empty', () => {
      process.env.AUTH_MODE = 'multi-user';
      expect(shouldElevateForUser(null)).toBe(false);
      expect(shouldElevateForUser(undefined)).toBe(false);
      expect(shouldElevateForUser('')).toBe(false);
    });

    it('returns false in multi-user mode when username equals the server user', () => {
      process.env.AUTH_MODE = 'multi-user';
      expect(shouldElevateForUser(serverUsername)).toBe(false);
    });

    it('returns true in multi-user mode for a different OS username', () => {
      process.env.AUTH_MODE = 'multi-user';
      const otherUser = `${serverUsername}-not-the-server-user`;
      expect(shouldElevateForUser(otherUser)).toBe(true);
    });
  });

  describe('buildInnerCommand', () => {
    it('returns the command unchanged when there is no cwd or env', () => {
      expect(buildInnerCommand('echo hi', undefined, undefined)).toBe('echo hi');
    });

    it('prepends cd when cwd is provided', () => {
      expect(buildInnerCommand('echo hi', '/path/to/dir', undefined)).toBe(
        "cd '/path/to/dir' || { echo 'agent-console: working directory /path/to/dir is not available' >&2; exit 125; }; echo hi",
      );
    });

    it('shell-escapes a cwd that contains a single quote', () => {
      expect(buildInnerCommand('echo hi', "/weird'/dir", undefined)).toBe(
        "cd '/weird'\\''/dir' || { echo 'agent-console: working directory /weird'\\''/dir is not available' >&2; exit 125; }; echo hi",
      );
    });

    it('prepends export when env is provided', () => {
      expect(buildInnerCommand('echo hi', undefined, { FOO: 'bar' })).toBe(
        "export FOO='bar'; echo hi",
      );
    });

    it('shell-escapes env values that contain single quotes', () => {
      expect(buildInnerCommand('echo hi', undefined, { FOO: "ba'r" })).toBe(
        "export FOO='ba'\\''r'; echo hi",
      );
    });

    it('guards cd with `|| { echo ... >&2; exit 125; }` so the command never runs when the cwd is unusable', () => {
      // `cd X || { echo '<sentinel> X ...' >&2; exit 125; }; export ...; <command>`
      // -- a failed cd stops the shell before the command (and before the
      // exports); the stderr line is what separates it from a user exit 125.
      expect(buildInnerCommand('echo hi', '/d', { A: '1', B: '2' })).toBe(
        "cd '/d' || { echo 'agent-console: working directory /d is not available' >&2; exit 125; }; export A='1' B='2'; echo hi",
      );
    });

    it('uses the exported CWD_FAILED_EXIT_CODE constant (125) in the guard', () => {
      expect(CWD_FAILED_EXIT_CODE).toBe(125);
      expect(buildInnerCommand('echo hi', '/d', undefined)).toContain(
        `exit ${CWD_FAILED_EXIT_CODE}; };`,
      );
    });

    it('the guard prints the exported CWD_FAILED_SENTINEL on stderr', () => {
      const inner = buildInnerCommand('echo hi', '/d', undefined);
      expect(inner).toContain(`echo '${CWD_FAILED_SENTINEL}/d is not available' >&2`);
    });

    it('cwd and env together: guard, then ONE export, then the command, joined with `;` (never `&&`)', () => {
      expect(buildInnerCommand('git status', '/work', { A: '1' })).toBe(
        "cd '/work' || { echo 'agent-console: working directory /work is not available' >&2; exit 125; }; export A='1'; git status",
      );
    });

    it('skips env keys that violate POSIX env-var naming (shell-injection guard)', () => {
      // Keys with shell metacharacters must be dropped, not interpolated.
      const result = buildInnerCommand('cmd', undefined, {
        VALID: 'ok',
        'BAD;rm -rf /': 'evil',
      });
      expect(result).toBe("export VALID='ok'; cmd");
      expect(result).not.toContain('BAD');
      expect(result).not.toContain('rm -rf');
    });

    it('skips an undefined-valued env entry entirely -- no export line, not `export KEY=undefined` (CodeRabbit MAJOR, PR #2364)', () => {
      const result = buildInnerCommand('cmd', undefined, { VALID: 'ok', GIT_DIR: undefined });
      expect(result).toBe("export VALID='ok'; cmd");
      expect(result).not.toContain('GIT_DIR');
    });

    it('returns the command unchanged when every env entry is undefined-valued', () => {
      const result = buildInnerCommand('cmd', undefined, { GIT_DIR: undefined, GIT_WORK_TREE: undefined });
      expect(result).toBe('cmd');
    });
  });

  describe('buildSpawnArgs (pure)', () => {
    it('bypasses elevation when multiUser is false even with a non-server username', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        false,
        undefined,
        undefined,
      );
      expect(result.elevated).toBe(false);
      expect(result.args).toEqual(['sh', '-c', 'echo hi']);
    });

    it('bypasses elevation when username is null in multi-user mode', () => {
      const result = buildSpawnArgs(
        null,
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        undefined,
        undefined,
      );
      expect(result.elevated).toBe(false);
      expect(result.args).toEqual(['sh', '-c', 'echo hi']);
    });

    it('bypasses elevation when username equals serverUsername in multi-user mode', () => {
      const result = buildSpawnArgs(
        'agentconsole',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        undefined,
        undefined,
      );
      expect(result.elevated).toBe(false);
      expect(result.args).toEqual(['sh', '-c', 'echo hi']);
    });

    it('non-elevated path does NOT interpolate cwd/env into the command (they ride spawn options)', () => {
      const result = buildSpawnArgs(
        'agentconsole',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        '/some/dir',
        { FOO: 'bar' },
      );
      // Outer shell runs it -- cwd / env are passed via spawn options
      // (asserted in the runAsUser integration tests below).
      expect(result.elevated).toBe(false);
      expect(result.args).toEqual(['sh', '-c', 'echo hi']);
    });

    it('elevates with default preserveEnv and no cwd/env interpolation when none are passed', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        undefined,
        undefined,
      );
      expect(result.elevated).toBe(true);
      expect(result.args).toEqual([
        'sudo',
        '-u',
        'alice',
        '--preserve-env=FORCE_COLOR',
        '-i',
        'sh',
        '-c',
        'echo hi',
      ]);
    });

    it('elevates and interpolates cwd into the inner command', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        '/path/to/work',
        undefined,
      );
      expect(result.elevated).toBe(true);
      expect(result.args).toEqual([
        'sudo',
        '-u',
        'alice',
        '--preserve-env=FORCE_COLOR',
        '-i',
        'sh',
        '-c',
        "cd '/path/to/work' || { echo 'agent-console: working directory /path/to/work is not available' >&2; exit 125; }; echo hi",
      ]);
    });

    it('elevates and interpolates env into the inner command via export statements', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        undefined,
        { GIT_AUTHOR_NAME: 'Alice' },
      );
      expect(result.elevated).toBe(true);
      // The export MUST be inside the inner command -- if it were only on the
      // outer spawn options it would be silently discarded by `sudo -i`.
      expect(result.args[result.args.length - 1]).toBe(
        "export GIT_AUTHOR_NAME='Alice'; echo hi",
      );
    });

    it('elevates with both cwd and env, combined per the user-mode.ts pattern', () => {
      const result = buildSpawnArgs(
        'alice',
        'git clone https://x',
        ['FORCE_COLOR'],
        'agentconsole',
        true,
        '/var/agentconsole/work',
        { GIT_TERMINAL_PROMPT: '0' },
      );
      expect(result.args[result.args.length - 1]).toBe(
        "cd '/var/agentconsole/work' || { echo 'agent-console: working directory /var/agentconsole/work is not available' >&2; exit 125; }; export GIT_TERMINAL_PROMPT='0'; git clone https://x",
      );
    });

    it('joins multiple preserveEnv entries with commas', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        ['FORCE_COLOR', 'NO_COLOR'],
        'agentconsole',
        true,
        undefined,
        undefined,
      );
      expect(result.args).toEqual([
        'sudo',
        '-u',
        'alice',
        '--preserve-env=FORCE_COLOR,NO_COLOR',
        '-i',
        'sh',
        '-c',
        'echo hi',
      ]);
    });

    it('omits the --preserve-env flag entirely when preserveEnv is empty', () => {
      const result = buildSpawnArgs(
        'alice',
        'echo hi',
        [],
        'agentconsole',
        true,
        undefined,
        undefined,
      );
      expect(result.args).toEqual(['sudo', '-u', 'alice', '-i', 'sh', '-c', 'echo hi']);
    });
  });

  describe('runAsUser (integration with spawn)', () => {
    it('AUTH_MODE=none: invokes sh -c directly even when username is set', async () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: 'hello\n', exitCode: 0 });

      const result = await runAsUser(
        { username: 'alice', command: 'echo hello' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual(['sh', '-c', 'echo hello']);
      expect(result).toEqual({
        stdout: 'hello\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        cwdFailed: false,
      });
    });

    it('AUTH_MODE=multi-user with a non-server username: elevates and preserves FORCE_COLOR by default', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: 'ok', exitCode: 0 });

      const result = await runAsUser(
        { username: targetUser, command: 'whoami' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual([
        'sudo',
        '-u',
        targetUser,
        '--preserve-env=FORCE_COLOR',
        '-i',
        'sh',
        '-c',
        expect.stringContaining('dd bs=1 count='),
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.stdout).toBe('ok');
    });

    it('AUTH_MODE=multi-user with username == server user: bypasses elevation (direct spawn)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: 'same', exitCode: 0 });

      const result = await runAsUser(
        { username: serverUsername, command: 'id -un' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual(['sh', '-c', 'id -un']);
      expect(result.exitCode).toBe(0);
    });

    it('returns timedOut=true and normalizes exitCode to 137 when Bun resolves exited to null after kill', async () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      // blockUntilKill keeps `proc.exited` pending until `kill()` is invoked,
      // and the fake resolves it with `null` to match Bun's actual semantics
      // for signal-killed processes. The helper must normalize that null to
      // a numeric exit code so the public `RunAsUserResult.exitCode` stays
      // typed as `number`.
      const fakeSpawn = makeFakeSpawn(captured, { blockUntilKill: true, stdout: '', stderr: '' });

      const result = await runAsUser(
        { username: null, command: 'sleep 9999', timeoutMs: 10 },
        fakeSpawn,
      );

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(137);
      expect(typeof result.exitCode).toBe('number');
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    });

    describe('timeout tears down the user-side process tree', () => {
      // Fake pids only: the descendant walk is injected and the direct branch
      // signals through a mocked `process.kill`, so no test here can signal a
      // real process. Proxy note: the fake spawn substitutes the OS; the real
      // process tree is covered by privilege-elevation-timeout-real-process.test.ts
      // and the tier-2 smoke (scripts/smoke/check-kill-as-user.ts).
      const elevatedUser = `${serverUsername}-someone-else`;
      const DESCENDANTS = [4242, 4243];
      const listTwo = async (): Promise<number[]> => DESCENDANTS;
      // The argv of the one elevated kill command, built by the same pure
      // builder the production code uses (no preserve-env, no cwd, no env).
      const killArgv = (signalName: 'TERM' | 'KILL'): string[] =>
        buildSpawnArgs(elevatedUser, `kill -s ${signalName} -- 4242 4243`, [], serverUsername, true, undefined, undefined)
          .args;
      let killSpy: ReturnType<typeof spyOn<typeof process, 'kill'>> | undefined;

      afterEach(() => {
        killSpy?.mockRestore();
        killSpy = undefined;
      });

      it('elevated timeout: snapshots descendants before killing the wrapper and signals them as the user in one kill command', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const order: string[] = [];
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, {
          blockUntilKill: true,
          onKill: (index) => {
            if (index === 0) order.push('wrapper.kill');
          },
        });
        const listDescendants = async (rootPid: number): Promise<number[]> => {
          order.push('listDescendants');
          expect(rootPid).toBe(7000);
          return DESCENDANTS;
        };

        const result = await runAsUser(
          { username: elevatedUser, command: 'sleep 9999', timeoutMs: 10 },
          fakeSpawn,
          listDescendants,
        );

        expect(order).toEqual(['listDescendants', 'wrapper.kill']);
        expect(captured).toHaveLength(2);
        expect(captured[1].args).toEqual(killArgv('TERM'));
        expect(captured[1].args.at(-1)).toBe('kill -s TERM -- 4242 4243');
        expect(result.timedOut).toBe(true);
        expect(result.exitCode).toBe(137);
      });

      it('direct timeout: signals descendants from the server process', async () => {
        process.env.AUTH_MODE = 'none';
        const order: string[] = [];
        killSpy = spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
          order.push(`${pid}:${String(signal)}`);
          return true;
        }) as typeof process.kill);
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, {
          blockUntilKill: true,
          onKill: (index) => {
            if (index === 0) order.push('wrapper.kill');
          },
        });

        const result = await runAsUser({ username: null, command: 'sleep 9999', timeoutMs: 10 }, fakeSpawn, listTwo);

        expect(order).toEqual(['4242:SIGTERM', '4243:SIGTERM', 'wrapper.kill']);
        expect(captured).toHaveLength(1);
        expect(result.timedOut).toBe(true);
      });

      it('timeout with no descendants spawns no kill command', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, { blockUntilKill: true });

        const result = await runAsUser(
          { username: elevatedUser, command: 'sleep 9999', timeoutMs: 10 },
          fakeSpawn,
          async () => [],
        );

        expect(captured).toHaveLength(1);
        expect(result.timedOut).toBe(true);
      });

      it('timeout with a pipe that never closes returns within the drain budget with the partial output', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, { blockUntilKill: true, stdoutNeverCloses: { partial: 'partial' } });

        const started = Date.now();
        const result = await runAsUser(
          { username: elevatedUser, command: 'sleep 9999', timeoutMs: 10 },
          fakeSpawn,
          listTwo,
        );
        const elapsed = Date.now() - started;

        expect(elapsed).toBeLessThan(TIMEOUT_DRAIN_BUDGET_MS * 3);
        expect(result.stdout).toBe('partial');
        expect(result.timedOut).toBe(true);
        expect(result.exitCode).toBe(137);
        expect(captured.slice(1).map((c) => c.args)).toEqual([killArgv('TERM'), killArgv('KILL')]);
      }, 3000);

      it('timeout with a pipe that never closes returns within the drain budget with the partial output (direct)', async () => {
        process.env.AUTH_MODE = 'none';
        const signals: string[] = [];
        killSpy = spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
          signals.push(`${pid}:${String(signal)}`);
          return true;
        }) as typeof process.kill);
        const wrapperSignals: Array<NodeJS.Signals | number | undefined> = [];
        const fakeSpawn = makeFakeSpawn([], {
          blockUntilKill: true,
          stdoutNeverCloses: { partial: 'partial' },
          onKill: (_index, signal) => wrapperSignals.push(signal),
        });

        const started = Date.now();
        const result = await runAsUser({ username: null, command: 'sleep 9999', timeoutMs: 10 }, fakeSpawn, listTwo);
        const elapsed = Date.now() - started;

        expect(elapsed).toBeLessThan(TIMEOUT_DRAIN_BUDGET_MS * 3);
        expect(result.stdout).toBe('partial');
        expect(signals).toEqual(['4242:SIGTERM', '4243:SIGTERM', '4242:SIGKILL', '4243:SIGKILL']);
        expect(wrapperSignals).toEqual([undefined, 'SIGKILL']);
      }, 3000);

      it('timeout whose kill command itself never exits still returns within the budget', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, { blockUntilKill: true, hangKillCommands: true });

        const started = Date.now();
        const result = await runAsUser(
          { username: elevatedUser, command: 'sleep 9999', timeoutMs: 10 },
          fakeSpawn,
          listTwo,
        );
        const elapsed = Date.now() - started;

        expect(elapsed).toBeLessThan(TIMEOUT_DRAIN_BUDGET_MS * 3);
        expect(result.timedOut).toBe(true);
        expect(captured[1].args).toEqual(killArgv('TERM'));
      }, 3000);

      describe('wrapper exits first while a background child holds the pipes', () => {
        // The wrapper exits 0 at once; stdout delivers 'partial' and never
        // closes (a surviving background child holds the write end). The timer
        // must still bound the call: no descendant walk, no drain budget, no
        // kill command, partial output, timedOut with exit code 137.
        it('elevated user: returns at timeoutMs with the partial output and spends no drain budget', async () => {
          process.env.AUTH_MODE = 'multi-user';
          const captured: CapturedSpawn[] = [];
          let walks = 0;
          const fakeSpawn = makeFakeSpawn(captured, { stdoutNeverCloses: { partial: 'partial' } });

          const started = Date.now();
          const result = await runAsUser(
            { username: elevatedUser, command: 'sleep 300 &', timeoutMs: 50 },
            fakeSpawn,
            async () => {
              walks++;
              return DESCENDANTS;
            },
          );
          const elapsed = Date.now() - started;

          expect(elapsed).toBeLessThan(TIMEOUT_DRAIN_BUDGET_MS);
          expect(result).toEqual({ stdout: 'partial', stderr: '', exitCode: 137, timedOut: true, cwdFailed: false });
          expect(walks).toBe(0);
          expect(captured).toHaveLength(1);
        }, 3000);

        it('direct (username null): returns at timeoutMs with the partial output and signals nothing', async () => {
          process.env.AUTH_MODE = 'none';
          const signals: string[] = [];
          killSpy = spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
            signals.push(`${pid}:${String(signal)}`);
            return true;
          }) as typeof process.kill);
          const captured: CapturedSpawn[] = [];
          let walks = 0;
          const fakeSpawn = makeFakeSpawn(captured, { stdoutNeverCloses: { partial: 'partial' } });

          const started = Date.now();
          const result = await runAsUser(
            { username: null, command: 'sleep 300 &', timeoutMs: 50 },
            fakeSpawn,
            async () => {
              walks++;
              return DESCENDANTS;
            },
          );
          const elapsed = Date.now() - started;

          expect(elapsed).toBeLessThan(TIMEOUT_DRAIN_BUDGET_MS);
          expect(result).toEqual({ stdout: 'partial', stderr: '', exitCode: 137, timedOut: true, cwdFailed: false });
          expect(walks).toBe(0);
          expect(captured).toHaveLength(1);
          expect(signals).toEqual([]);
        }, 3000);
      });

      it('no timeout: the descendant walk is never consulted', async () => {
        process.env.AUTH_MODE = 'multi-user';
        let walks = 0;
        const listDescendants = async (): Promise<number[]> => {
          walks++;
          return DESCENDANTS;
        };
        const captured: CapturedSpawn[] = [];

        const withTimer = await runAsUser(
          { username: elevatedUser, command: 'true', timeoutMs: 5000 },
          makeFakeSpawn(captured, { stdout: 'ok', stderr: 'warn' }),
          listDescendants,
        );
        expect(captured).toHaveLength(1);
        const withoutTimer = await runAsUser(
          { username: elevatedUser, command: 'true' },
          makeFakeSpawn(captured, { stdout: 'ok', stderr: 'warn' }),
          listDescendants,
        );

        expect(walks).toBe(0);
        expect(captured).toHaveLength(2);
        expect(withTimer).toEqual({ stdout: 'ok', stderr: 'warn', timedOut: false, exitCode: 0, cwdFailed: false });
        expect(withoutTimer).toEqual({ stdout: 'ok', stderr: 'warn', timedOut: false, exitCode: 0, cwdFailed: false });
      });
    });

    describe('cwdFailed', () => {
      const elevatedUser = `${serverUsername}-someone-else`;

      const SENTINEL_LINE = `${CWD_FAILED_SENTINEL}/gone is not available\n`;

      it('elevated + cwd + exit 125 + sentinel on stderr: cwdFailed is true and exitCode is passed through', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: CWD_FAILED_EXIT_CODE, stderr: SENTINEL_LINE });
        const result = await runAsUser(
          { username: elevatedUser, command: 'git status', cwd: '/gone' },
          fakeSpawn,
        );
        expect(result.cwdFailed).toBe(true);
        expect(result.exitCode).toBe(125);
        expect(result.timedOut).toBe(false);
      });

      it('elevated + cwd + exit 125 WITHOUT the sentinel: cwdFailed is false (a user command exiting 125 is an ordinary non-zero exit)', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: CWD_FAILED_EXIT_CODE, stderr: 'bisect: nothing to do\n' });
        const result = await runAsUser(
          { username: elevatedUser, command: 'git bisect run ./t', cwd: '/there' },
          fakeSpawn,
        );
        expect(result.exitCode).toBe(125);
        expect(result.cwdFailed).toBe(false);
      });

      it('elevated + cwd + sentinel on stderr WITHOUT exit 125: cwdFailed is false', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: 1, stderr: SENTINEL_LINE });
        const result = await runAsUser(
          { username: elevatedUser, command: 'echo x >&2; exit 1', cwd: '/there' },
          fakeSpawn,
        );
        expect(result.cwdFailed).toBe(false);
      });

      it('elevated + cwd + other non-zero exit: cwdFailed is false', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: 1 });
        const result = await runAsUser(
          { username: elevatedUser, command: 'git status', cwd: '/there' },
          fakeSpawn,
        );
        expect(result.cwdFailed).toBe(false);
      });

      it('elevated + cwd + exit 0: cwdFailed is false', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: 0 });
        const result = await runAsUser(
          { username: elevatedUser, command: 'git status', cwd: '/there' },
          fakeSpawn,
        );
        expect(result.cwdFailed).toBe(false);
      });

      it('elevated + NO cwd + a command that itself exits 125: cwdFailed is false', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { exitCode: 125 });
        const result = await runAsUser(
          { username: elevatedUser, command: 'exit 125' },
          fakeSpawn,
        );
        expect(result.exitCode).toBe(125);
        expect(result.cwdFailed).toBe(false);
      });

      it('non-elevated + cwd + exit 125: cwdFailed is false (the direct path has no cd guard; a missing cwd rejects at spawn)', async () => {
        process.env.AUTH_MODE = 'none';
        const fakeSpawn = makeFakeSpawn([], { exitCode: 125 });
        const result = await runAsUser(
          { username: elevatedUser, command: 'exit 125', cwd: '/there' },
          fakeSpawn,
        );
        expect(result.exitCode).toBe(125);
        expect(result.cwdFailed).toBe(false);
      });

      it('timeout: cwdFailed is false even with a cwd', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const fakeSpawn = makeFakeSpawn([], { blockUntilKill: true });
        const result = await runAsUser(
          { username: elevatedUser, command: 'sleep 9999', cwd: '/there', timeoutMs: 10 },
          fakeSpawn,
        );
        expect(result.timedOut).toBe(true);
        expect(result.cwdFailed).toBe(false);
      });
    });

    it('honors a custom preserveEnv list (extra entries appear in the elevation invocation)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

      await runAsUser(
        {
          username: targetUser,
          command: 'env',
          preserveEnv: ['FORCE_COLOR', 'NO_COLOR'],
        },
        fakeSpawn,
      );

      expect(captured[0].args).toEqual([
        'sudo',
        '-u',
        targetUser,
        '--preserve-env=FORCE_COLOR,NO_COLOR',
        '-i',
        'sh',
        '-c',
        expect.stringContaining('dd bs=1 count='),
      ]);
    });

    it('honors preserveEnv: [] (no --preserve-env flag at all)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

      await runAsUser(
        {
          username: targetUser,
          command: 'env',
          preserveEnv: [],
        },
        fakeSpawn,
      );

      expect(captured[0].args).toEqual([
        'sudo',
        '-u',
        targetUser,
        '-i',
        'sh',
        '-c',
        expect.stringContaining('dd bs=1 count='),
      ]);
      expect(captured[0].args.some((a) => a.startsWith('--preserve-env'))).toBe(false);
    });

    it('non-elevated: forwards cwd via spawn options AND merges opts.env over process.env (does not replace PATH/HOME)', async () => {
      // CodeRabbit MAJOR regression: Bun.spawn `env` REPLACES the child env
      // rather than merging, so passing a single override (e.g. FOO=bar)
      // without layering it over `process.env` would drop PATH/HOME and
      // typically break command resolution. The helper must merge.
      process.env.AUTH_MODE = 'none';
      // Pin a known parent-env entry the helper must preserve.
      const sentinelKey = '__PRIVILEGE_ELEVATION_TEST_SENTINEL__';
      const sentinelValue = 'parent-env-survives';
      process.env[sentinelKey] = sentinelValue;
      try {
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

        await runAsUser(
          {
            username: null,
            command: 'pwd',
            cwd: '/some/dir',
            env: { FOO: 'bar' },
          },
          fakeSpawn,
        );

        const opts = captured[0].options as { cwd?: string; env?: Record<string, string> };
        expect(opts.cwd).toBe('/some/dir');
        // Caller override is present.
        expect(opts.env?.FOO).toBe('bar');
        // Parent-env entry survived the merge (would be undefined if the
        // helper assigned `opts.env` directly instead of merging).
        expect(opts.env?.[sentinelKey]).toBe(sentinelValue);
        // PATH is the canonical example of what Bun's env-replacement would
        // drop. It is virtually always set in the parent process, so we
        // assert its presence to lock in the merge behavior.
        if (process.env.PATH !== undefined) {
          expect(opts.env?.PATH).toBe(process.env.PATH);
        }
        // The command itself is unmodified (no interpolation).
        expect(captured[0].args).toEqual(['sh', '-c', 'pwd']);
      } finally {
        delete process.env[sentinelKey];
      }
    });

    it('elevated: writes cwd/env into the stdin preamble AND pins spawn cwd to / (does NOT forward opts.env)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

      await runAsUser(
        {
          username: targetUser,
          command: 'git clone https://x',
          cwd: '/work/here',
          env: { GIT_TERMINAL_PROMPT: '0' },
        },
        fakeSpawn,
      );

      expect(readElevatedShellText(spawnedStdin(captured[0]))).toBe(
        "cd '/work/here' || { echo 'agent-console: working directory /work/here is not available' >&2; exit 125; }; export GIT_TERMINAL_PROMPT='0'; git clone https://x",
      );

      // Outer spawn options: cwd pinned to neutral '/', env NOT forwarded
      // (would be reset by the login shell and only adds noise to the spawn).
      const opts = captured[0].options as { cwd?: string; env?: Record<string, string> };
      expect(opts.cwd).toBe('/');
      expect(opts.env).toBeUndefined();
    });

    it('forwards opts.stdin as Uint8Array to spawn options (string is UTF-8 encoded)', async () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

      await runAsUser(
        {
          username: null,
          command: 'cat > /tmp/out',
          stdin: 'hello, world',
        },
        fakeSpawn,
      );

      const opts = captured[0].options as { stdin?: Uint8Array };
      expect(opts.stdin).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(opts.stdin)).toBe('hello, world');
    });

    it('forwards a Uint8Array stdin verbatim (no re-encoding for binary payloads)', async () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });
      const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xff]);

      await runAsUser(
        {
          username: null,
          command: 'cat > /tmp/binary',
          stdin: bytes,
        },
        fakeSpawn,
      );

      const opts = captured[0].options as { stdin?: Uint8Array };
      // Same reference (no copy) is acceptable; assert bytes equality.
      expect(opts.stdin).toEqual(bytes);
    });

    it('omits the stdin spawn option when opts.stdin is not set', async () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawn(captured, { stdout: '', exitCode: 0 });

      await runAsUser({ username: null, command: 'echo hi' }, fakeSpawn);

      const opts = captured[0].options as { stdin?: unknown };
      expect(opts.stdin).toBeUndefined();
    });
  });

  describe('runAsUser elevated delivery', () => {
    const targetUser = `${serverUsername}-someone-else`;
    const SECRETS = {
      command: 'echo command-marker "$HOME"\necho second-line',
      cwd: '/cwd-marker/$id',
      env: { PROBE: 'env-marker-café-\u{1F600}-$USER' },
    };
    const PREFIX = ['sudo', '-u', targetUser, '--preserve-env=FORCE_COLOR', '-i'];

    async function deliver(stdin?: string | Uint8Array): Promise<CapturedSpawn> {
      process.env.AUTH_MODE = 'multi-user';
      const captured: CapturedSpawn[] = [];
      await runAsUser({ username: targetUser, ...SECRETS, stdin }, makeFakeSpawn(captured));
      expect(captured).toHaveLength(1);
      return captured[0];
    }

    it('without caller stdin: stdin is exactly the preamble, so the command sees end-of-file', async () => {
      const spawned = await deliver();

      const { shellArgs, preamble } = buildStdinPreambleDelivery(
        SECRETS.command, SECRETS.cwd, SECRETS.env, spawnedBeginMarker(spawned),
      );
      expect(spawned.args).toEqual([...PREFIX, ...shellArgs]);
      expect(Buffer.from(spawnedStdin(spawned)).equals(Buffer.from(preamble))).toBe(true);
    });

    it('argv carries only the boot line, with no cwd, env or command text', async () => {
      const spawned = await deliver('caller');

      expect(spawned.args.slice(0, -1)).toEqual([...PREFIX, 'sh', '-c']);
      const boot = spawned.args.at(-1)!;
      for (const marker of ['command-marker', 'cwd-marker', 'env-marker', 'PROBE']) {
        expect(boot).not.toContain(marker);
      }
    });

    it.each([
      ['a string', 'caller-é\n', new TextEncoder().encode('caller-é\n')],
      ['binary bytes', new Uint8Array([0x0a, 0x00, 0xff, 0x80, 0x0a]), new Uint8Array([0x0a, 0x00, 0xff, 0x80, 0x0a])],
      ['an empty string', '', new Uint8Array()],
    ])('with caller stdin (%s): stdin is the preamble and then those bytes, and the count is the preamble byte length', async (_label, input, expectedTail) => {
      const spawned = await deliver(input);

      const { preamble } = buildStdinPreambleDelivery(
        SECRETS.command, SECRETS.cwd, SECRETS.env, spawnedBeginMarker(spawned),
      );
      const sent = Buffer.from(spawnedStdin(spawned));
      expect(sent.equals(Buffer.concat([preamble, expectedTail]))).toBe(true);

      const count = Number(/ count=(\d+) /.exec(spawned.args.at(-1)!)![1]);
      expect(count).toBe(preamble.byteLength);
      // Bytes, not UTF-16 code units: the non-ASCII env value makes them differ.
      expect(count).toBeGreaterThan(new TextDecoder().decode(preamble).length);
    });

    it('the preamble is one quoted shell holding cwd, env and command, between the begin and end markers', () => {
      const { preamble } = buildStdinPreambleDelivery(SECRETS.command, SECRETS.cwd, SECRETS.env, '#marker');

      expect(new TextDecoder().decode(preamble)).toBe(
        `#marker\nexec sh -c ${elevationArgsShellEscape(buildInnerCommand(SECRETS.command, SECRETS.cwd, SECRETS.env))}\n#ac-end`,
      );
    });

    it('uses a new random begin marker on every call', () => {
      const markers = [0, 1].map(
        () => new TextDecoder().decode(buildStdinPreambleDelivery('true', undefined, undefined).preamble).split('\n')[0],
      );

      expect(markers[0]).toMatch(/^#ac-begin-[0-9a-f]{32}$/);
      expect(markers[1]).toMatch(/^#ac-begin-[0-9a-f]{32}$/);
      expect(markers[0]).not.toBe(markers[1]);
    });

    it('refuses a command that contains the begin marker as a line', () => {
      expect(() => buildStdinPreambleDelivery('echo a\n#marker\necho b', undefined, undefined, '#marker')).toThrow(
        'reserved delimiter line',
      );
      // Only a whole line counts; the same text inside a line is fine.
      expect(() => buildStdinPreambleDelivery('echo a\necho #marker\necho b', undefined, undefined, '#marker')).not.toThrow();
    });

    it('the boot line is one line with no `$` form the login shell would expand', () => {
      const { shellArgs, preamble } = buildStdinPreambleDelivery(SECRETS.command, SECRETS.cwd, SECRETS.env, '#marker');
      const boot = shellArgs[2];

      expect(boot).toContain('${ac}');
      expect(boot).toContain("in '#marker'*'#ac-end.')");
      expect(boot).toContain(`[ "$(printf %s "\${ac}" | wc -c)" -eq ${preamble.byteLength + 1} ]`);
      expect(boot).toContain('dd bs=1 count=');
      expect(boot).not.toContain('\n');
      // The login shell's re-join leaves only alphanumerics, `_`, `-` and `$` unescaped.
      expect(boot).not.toMatch(/\$[A-Za-z0-9_$-]/);
    });

    // The delivered command must behave like `sh -c <command>`. These cases run
    // the boot line and preamble with a real shell, without the login shell's
    // re-parse (the real-shell file covers that).
    describe('the preamble runs a command as `sh -c <command>` would', () => {
      function execute(argv: string[], stdin: Uint8Array | undefined) {
        const proc = Bun.spawnSync(argv, {
          cwd: '/',
          stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        return { exitCode: proc.exitCode, stdout: proc.stdout.toString() };
      }

      const LARGE_COMMAND = ['cat | wc -l', ...Array<string>(600).fill(': padding line'), 'echo after'].join('\n');

      it.each([
        ['an unterminated heredoc', 'echo first\ncat <<EOF\nbody', { exitCode: 0 }],
        ['a trailing backslash', 'echo first\necho a \\', { exitCode: 0 }],
        ['a trailing backslash followed by a newline', 'echo first\necho a \\\n', { exitCode: 0 }],
        ['a brace escape', 'echo first\n}\necho between\n{ :', { failed: true }],
        ['a large command whose first line reads stdin', LARGE_COMMAND, { exitCode: 0, stdout: '0\nafter\n' }],
        ['an unterminated quote', 'echo first\necho "open', { failed: true }],
        ['single quotes', `echo "it's" 'a  b'`, { exitCode: 0, stdout: "it's a  b\n" }],
        ['lines that look like the markers', 'echo first\n#ac-end\n#ac-begin\necho last', { exitCode: 0, stdout: 'first\nlast\n' }],
      ] as Array<[string, string, { exitCode?: number; stdout?: string; failed?: boolean }]>)(
        'for %s',
        (_label, command, expected) => {
          const baseline = execute(['sh', '-c', command], undefined);
          // Pin the baseline itself, so a vacuous match cannot pass.
          if (expected.failed) expect(baseline.exitCode).not.toBe(0);
          if (expected.exitCode !== undefined) expect(baseline.exitCode).toBe(expected.exitCode);
          if (expected.stdout !== undefined) expect(baseline.stdout).toBe(expected.stdout);
          expect(baseline.stdout.length).toBeGreaterThan(0);

          const { shellArgs, preamble } = buildStdinPreambleDelivery(command, undefined, undefined);
          expect(execute(shellArgs, preamble)).toEqual(baseline);
        },
      );

      it('the large command exceeds 8KB', () => {
        expect(Buffer.byteLength(LARGE_COMMAND)).toBeGreaterThan(8 * 1024);
      });
    });
  });

  describe('spawnAsUser (integration with spawn)', () => {
    /**
     * Subset of Bun's `Subprocess<'pipe','pipe','pipe'>` shape exposed by
     * `spawnAsUser`'s result. Differs from `FakeProc` in that it carries a
     * `stdin` `FileSink` (spawnAsUser callers manage stdin over time) and
     * `exited: Promise<number>` rather than `Promise<number | null>` because
     * the spawnAsUser tests never resolve `exited` and never expose the
     * signal-killed-as-null path. `stdin` is typed to Bun's actual `FileSink`
     * so the outer fake -> `SpawnFn` cast structurally overlaps with
     * `Subprocess<Writable,Readable,Readable>.stdin` (one direct cast at the
     * stub boundary substitutes for the previous `as unknown as`).
     */
    interface FakeSpawnAsUserProc {
      exited: Promise<number>;
      stdout: ReadableStream<Uint8Array>;
      stderr: ReadableStream<Uint8Array>;
      stdin: FileSink;
      kill: () => void;
    }

    type FakeSpawnFn = (
      args: string[],
      options: Parameters<typeof Bun.spawn>[1],
    ) => FakeSpawnAsUserProc;

    /**
     * Build a fake spawn for spawnAsUser. Unlike the runAsUser fake above,
     * `spawnAsUser` does NOT await `proc.exited` (lifecycle belongs to the
     * caller), so we keep it simple: a recorded argv/options pair and a
     * FakeFileSink stub for `stdin` so consumers can call `.write()`/
     * `.flush()`/`.end()` without touching a real subprocess. `sink` records
     * every `write` / `flush` in order and can replace what they return.
     */
    interface FakeSinkBehaviour {
      calls?: SinkCall[];
      write?: () => number | Promise<number>;
      flush?: () => number | Promise<number>;
    }

    type SinkCall = { op: 'write'; bytes: Uint8Array } | { op: 'flush' };

    function makeFakeSpawnForSpawnAsUser(captured: CapturedSpawn[], sink: FakeSinkBehaviour = {}): SpawnFn {
      const fakeFn: FakeSpawnFn = (args, options) => {
        captured.push({ args, options });
        // At runtime Bun's sink may hand back a promise from `write` too,
        // although its type says `number`.
        const stdinStub = {
          write: (chunk: Uint8Array) => {
            sink.calls?.push({ op: 'write', bytes: new Uint8Array(chunk) });
            return sink.write ? sink.write() : 0;
          },
          end: () => 0,
          flush: () => {
            sink.calls?.push({ op: 'flush' });
            return sink.flush ? sink.flush() : Promise.resolve(0);
          },
        };
        // The fake never resolves `exited` (no caller awaits it) and never
        // emits stream bytes -- only the spawn-time argv / options shape and
        // the FileSink-shaped stdin are exercised by these tests. The stub
        // only models the three FileSink methods callers touch; a single
        // direct cast at THIS boundary widens it to `FileSink` so the outer
        // `fakeFn as SpawnFn` cast structurally overlaps without `unknown`.
        const fake: FakeSpawnAsUserProc = {
          exited: new Promise<number>(() => {}),
          stdout: new ReadableStream<Uint8Array>(),
          stderr: new ReadableStream<Uint8Array>(),
          stdin: stdinStub as FileSink,
          kill: () => {},
        };
        return fake;
      };
      // Single direct cast at the fake boundary; the fake's typed return
      // shape (FakeSpawnAsUserProc) matches the subset spawnAsUser consumes.
      return fakeFn as SpawnFn;
    }

    it('AUTH_MODE=none: invokes sh -c directly even when username is set', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      const result = spawnAsUser(
        { username: 'alice', command: 'echo hello' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual(['sh', '-c', 'echo hello']);
      expect(result.elevated).toBe(false);
      expect(result.subprocess).toBeDefined();
      expect(result.stdin).toBeDefined();
    });

    it('AUTH_MODE=multi-user with a non-server username: elevates and preserves FORCE_COLOR by default', () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      const result = spawnAsUser(
        { username: targetUser, command: 'whoami' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual([
        'sudo',
        '-u',
        targetUser,
        '--preserve-env=FORCE_COLOR',
        '-i',
        'sh',
        '-c',
        expect.stringContaining('dd bs=1 count='),
      ]);
      expect(result.elevated).toBe(true);
    });

    it('AUTH_MODE=multi-user with username === serverUsername: bypasses elevation (direct spawn)', () => {
      process.env.AUTH_MODE = 'multi-user';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      const result = spawnAsUser(
        { username: serverUsername, command: 'id -un' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual(['sh', '-c', 'id -un']);
      expect(result.elevated).toBe(false);
    });

    it('AUTH_MODE=multi-user with null username: bypasses elevation', () => {
      process.env.AUTH_MODE = 'multi-user';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      const result = spawnAsUser(
        { username: null, command: 'echo legacy' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].args).toEqual(['sh', '-c', 'echo legacy']);
      expect(result.elevated).toBe(false);
    });

    it('newProcessGroup on the direct branch sets detached and reports ownsProcessGroup', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const result = spawnAsUser(
        { username: null, command: 'echo hi', newProcessGroup: true },
        makeFakeSpawnForSpawnAsUser(captured),
      );
      expect(captured[0].options?.detached).toBe(true);
      expect(result.ownsProcessGroup).toBe(true);
    });

    it('ownSession detaches the spawn on the direct branch, and leaves the command as it is', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      spawnAsUser({ username: null, command: 'echo hi', ownSession: true }, makeFakeSpawnForSpawnAsUser(captured));
      expect(captured[0].options?.detached).toBe(true);
      expect(captured[0].args).toEqual(['sh', '-c', 'echo hi']);
    });

    it('omitting newProcessGroup leaves the spawn options and result unchanged', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const result = spawnAsUser(
        { username: null, command: 'echo hi' },
        makeFakeSpawnForSpawnAsUser(captured),
      );
      expect(captured[0].options?.detached).toBeUndefined();
      expect(result.ownsProcessGroup).toBe(false);
    });

    /** Spawns elevated and returns the argv, the sink calls and the delivered shell text. */
    function spawnElevated(opts: Omit<SpawnAsUserOpts, 'username'>) {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${serverUsername}-someone-else`;
      const captured: CapturedSpawn[] = [];
      const calls: SinkCall[] = [];
      const result = spawnAsUser({ username: targetUser, ...opts }, makeFakeSpawnForSpawnAsUser(captured, { calls }));
      // Copied synchronously: whatever is here was written before the return.
      const atReturn = [...calls];
      const first = atReturn[0];
      const preambleBytes = (): Uint8Array => {
        if (first?.op !== 'write') throw new Error('no preamble was written before spawnAsUser returned');
        return first.bytes;
      };
      return {
        result,
        targetUser,
        spawned: captured[0],
        calls,
        atReturn,
        preambleBytes,
        beginMarker: () => new TextDecoder().decode(preambleBytes()).split('\n', 1)[0]!,
        shellText: () => readElevatedShellText(preambleBytes()),
      };
    }

    // Measured reach in this file, by mutating `spawnAsUser`'s elevated
    // branch. Names: [argv] "argv is the elevation prefix and the boot line...",
    // [writes] "writes exactly the preamble and flushes it before returning",
    // [nothing-more] "writes nothing more on its own after returning",
    // [setsid] "newProcessGroup puts the setsid wrapper inside the preamble...",
    // [unwrapped] "without newProcessGroup the command is delivered unwrapped...",
    // [rej-write] / [rej-flush] "a rejecting write / flush promise is handled...",
    // [direct] "the direct branch writes nothing to stdin", and outside this
    // describe [default] "...elevates and preserves FORCE_COLOR by default",
    // [baseEnv] "elevated: ignores baseEnv...", [cwd-env] "elevated: delivers
    // cwd/env with the command on stdin...".
    // - dropping the preamble write fails [argv] [writes] [nothing-more]
    //   [setsid] [unwrapped] [rej-write] [rej-flush] [baseEnv] [cwd-env];
    // - putting the command back in argv with no preamble fails those nine and
    //   [default];
    // - removing the setsid wrapper fails [setsid]; so does putting `setsid`
    //   in argv in front of the boot line;
    // - writing the preamble in a microtask after the return fails [argv]
    //   [writes] [nothing-more] [setsid] [unwrapped] [baseEnv] [cwd-env];
    // - not catching a returned promise fails [rej-write] [rej-flush];
    // - dropping the flush fails [writes] [nothing-more] [rej-write]
    //   [rej-flush];
    // - also writing on the direct branch fails [direct].
    describe('elevated delivery', () => {
      const SECRETS = {
        command: 'echo command-marker "$HOME"\necho second-line',
        cwd: '/cwd-marker/$id',
        env: { PROBE: 'env-marker-$USER' },
      };

      it('argv is the elevation prefix and the boot line, with no cwd, env or command text', () => {
        const run = spawnElevated(SECRETS);
        const { shellArgs } = buildStdinPreambleDelivery(SECRETS.command, SECRETS.cwd, SECRETS.env, run.beginMarker());

        expect(run.spawned.args).toEqual([
          'sudo', '-u', run.targetUser, '--preserve-env=FORCE_COLOR', '-i', ...shellArgs,
        ]);
        for (const text of ['command-marker', 'cwd-marker', 'env-marker', 'PROBE']) {
          expect(run.spawned.args.join(' ')).not.toContain(text);
        }
      });

      it('writes exactly the preamble and flushes it before returning', () => {
        const run = spawnElevated(SECRETS);
        const { preamble } = buildStdinPreambleDelivery(SECRETS.command, SECRETS.cwd, SECRETS.env, run.beginMarker());

        expect(run.atReturn.map((call) => call.op)).toEqual(['write', 'flush']);
        expect(Buffer.from(run.preambleBytes()).equals(Buffer.from(preamble))).toBe(true);
      });

      it('writes nothing more on its own after returning', async () => {
        const run = spawnElevated(SECRETS);
        await Bun.sleep(0);

        expect(run.calls).toHaveLength(2);
        expect(run.calls).toEqual(run.atReturn);
      });

      it('newProcessGroup puts the setsid wrapper inside the preamble, after cd and export, and reports elevatedGroup, not detached', () => {
        const run = spawnElevated({
          command: "echo 'hi' && sleep 1",
          cwd: '/work',
          env: { A: '1' },
          newProcessGroup: true,
        });

        expect(run.shellText()).toBe(
          "cd '/work' || { echo 'agent-console: working directory /work is not available' >&2; exit 125; }; export A='1'; exec setsid sh -c 'echo '\\''hi'\\'' && sleep 1'",
        );
        expect(run.spawned.args.join(' ')).not.toContain('setsid');
        expect(run.result.elevatedGroup).toBe(true);
        expect(run.result.ownsProcessGroup).toBe(false);
        expect(run.spawned.options?.detached).toBeUndefined();
      });

      it('ownSession detaches the elevation wrapper itself, leaving the delivered command as it is', () => {
        const run = spawnElevated({ command: 'whoami', ownSession: true });

        expect(run.spawned.options?.detached).toBe(true);
        expect(run.shellText()).toBe('whoami');
        expect(run.result.elevatedGroup).toBe(false);
      });

      it('without newProcessGroup the command is delivered unwrapped and elevatedGroup is false', () => {
        const run = spawnElevated({ command: 'whoami' });

        expect(run.shellText()).toBe('whoami');
        expect(run.result.elevatedGroup).toBe(false);
      });

      it.each(['write', 'flush'] as const)('a rejecting %s promise is handled, and the spawn still returns', async (op) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
          process.env.AUTH_MODE = 'multi-user';
          const calls: SinkCall[] = [];
          const result = spawnAsUser(
            { username: `${serverUsername}-someone-else`, command: 'whoami' },
            makeFakeSpawnForSpawnAsUser([], { calls, [op]: () => Promise.reject(new Error(`EPIPE from ${op}`)) }),
          );
          await Bun.sleep(10);

          expect(result.elevated).toBe(true);
          expect(calls.map((call) => call.op)).toEqual(['write', 'flush']);
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      });

      it('the direct branch writes nothing to stdin', () => {
        process.env.AUTH_MODE = 'none';
        const calls: SinkCall[] = [];
        spawnAsUser(
          { username: 'alice', command: 'cat', cwd: '/tmp', env: { A: '1' }, newProcessGroup: true },
          makeFakeSpawnForSpawnAsUser([], { calls }),
        );

        expect(calls).toEqual([]);
      });
    });

    it('newProcessGroup on the direct branch never wraps the command and reports elevatedGroup false', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const result = spawnAsUser(
        { username: null, command: 'echo hi', newProcessGroup: true },
        makeFakeSpawnForSpawnAsUser(captured),
      );
      expect(captured[0].args).toEqual(['sh', '-c', 'echo hi']);
      expect(result.elevatedGroup).toBe(false);
    });

    it('always sets stdin/stdout/stderr to "pipe" regardless of elevation', () => {
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      // Non-elevated branch
      process.env.AUTH_MODE = 'none';
      spawnAsUser({ username: null, command: 'echo nonelev' }, fakeSpawn);

      // Elevated branch
      process.env.AUTH_MODE = 'multi-user';
      spawnAsUser(
        { username: `${serverUsername}-other`, command: 'echo elev' },
        fakeSpawn,
      );

      expect(captured).toHaveLength(2);
      for (const cap of captured) {
        const opts = cap.options as {
          stdin?: unknown;
          stdout?: unknown;
          stderr?: unknown;
        };
        expect(opts.stdin).toBe('pipe');
        expect(opts.stdout).toBe('pipe');
        expect(opts.stderr).toBe('pipe');
      }
    });

    it('non-elevated: forwards cwd via spawn options AND merges opts.env over process.env', () => {
      // Mirror of the runAsUser non-elevated env-merge regression test.
      process.env.AUTH_MODE = 'none';
      const sentinelKey = '__SPAWN_AS_USER_TEST_SENTINEL__';
      const sentinelValue = 'parent-env-survives';
      process.env[sentinelKey] = sentinelValue;
      try {
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

        spawnAsUser(
          {
            username: null,
            command: 'pwd',
            cwd: '/some/dir',
            env: { FOO: 'bar' },
          },
          fakeSpawn,
        );

        const opts = captured[0].options as {
          cwd?: string;
          env?: Record<string, string>;
        };
        expect(opts.cwd).toBe('/some/dir');
        expect(opts.env?.FOO).toBe('bar');
        expect(opts.env?.[sentinelKey]).toBe(sentinelValue);
        if (process.env.PATH !== undefined) {
          expect(opts.env?.PATH).toBe(process.env.PATH);
        }
        expect(captured[0].args).toEqual(['sh', '-c', 'pwd']);
      } finally {
        delete process.env[sentinelKey];
      }
    });

    // Issue #1694 (C1): `baseEnv` -- the non-elevated branch layers `env`
    // over a caller-supplied base instead of `process.env`, so a consumer
    // can hand in a pre-filtered base (getCleanChildProcessEnv()) and a key
    // the server's own environment carries does NOT reach the child unless
    // `env` re-adds it. Reach measured per test.
    it('non-elevated: layers opts.env over opts.baseEnv (NOT process.env) when baseEnv is given', () => {
      // Reach: reverting the branch to `{ ...process.env, ...opts.env }`
      // fails here (the sentinel leaks through); dropping the `...opts.env`
      // layer fails here (FOO absent).
      process.env.AUTH_MODE = 'none';
      const sentinelKey = '__SPAWN_AS_USER_BASE_ENV_TEST_SENTINEL__';
      process.env[sentinelKey] = 'server-only-must-not-leak';
      try {
        const captured: CapturedSpawn[] = [];
        const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

        spawnAsUser(
          {
            username: null,
            command: 'env',
            baseEnv: { PATH: '/clean/bin', KEEP: 'yes' },
            env: { FOO: 'bar' },
          },
          fakeSpawn,
        );

        const opts = captured[0].options as { env?: Record<string, string> };
        expect(opts.env).toEqual({ PATH: '/clean/bin', KEEP: 'yes', FOO: 'bar' });
        expect(opts.env?.[sentinelKey]).toBeUndefined();
      } finally {
        delete process.env[sentinelKey];
      }
    });

    it('non-elevated: baseEnv alone (no env) still replaces the inherited environment', () => {
      // Reach: reverting the guard to `if (opts.env !== undefined)` fails
      // here (spawn option env left unset, so the child would inherit
      // process.env wholesale).
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      spawnAsUser({ username: null, command: 'env', baseEnv: { ONLY: 'this' } }, fakeSpawn);

      const opts = captured[0].options as { env?: Record<string, string> };
      expect(opts.env).toEqual({ ONLY: 'this' });
    });

    it('non-elevated: with neither env nor baseEnv the spawn option env stays unset (inherit process.env, unchanged behaviour)', () => {
      process.env.AUTH_MODE = 'none';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      spawnAsUser({ username: null, command: 'env' }, fakeSpawn);

      const opts = captured[0].options as { env?: Record<string, string> };
      expect('env' in opts).toBe(false);
    });

    it('elevated: ignores baseEnv (login-shell reset is the clean base) and exports env inside the delivered shell text', () => {
      // Measured reach: forwarding baseEnv into the export list fails this
      // test only; setting spawnOptions.env on the elevated branch fails this
      // test and "elevated: delivers cwd/env with the command on stdin AND
      // pins spawn cwd to /".
      const run = spawnElevated({
        command: 'bun loop.ts',
        cwd: '/work/here',
        baseEnv: { SHOULD_NOT_EXPORT: 'x' },
        env: { AGENT_CONSOLE_SESSION_ID: 'sess-1', AGENT_CONSOLE_WORKER_ID: 'work-1' },
      });

      expect(run.shellText()).toBe(
        "cd '/work/here' || { echo 'agent-console: working directory /work/here is not available' >&2; exit 125; }; export AGENT_CONSOLE_SESSION_ID='sess-1' AGENT_CONSOLE_WORKER_ID='work-1'; bun loop.ts",
      );
      const opts = run.spawned.options as { env?: Record<string, string> };
      expect(opts.env).toBeUndefined();
    });

    it('elevated: delivers cwd/env with the command on stdin AND pins spawn cwd to /', () => {
      const run = spawnElevated({
        command: 'git clone https://x',
        cwd: '/work/here',
        env: { GIT_TERMINAL_PROMPT: '0' },
      });

      expect(run.shellText()).toBe(
        "cd '/work/here' || { echo 'agent-console: working directory /work/here is not available' >&2; exit 125; }; export GIT_TERMINAL_PROMPT='0'; git clone https://x",
      );
      const opts = run.spawned.options as {
        cwd?: string;
        env?: Record<string, string>;
      };
      expect(opts.cwd).toBe('/');
      expect(opts.env).toBeUndefined();
    });

    it('returns subprocess, stdin, and elevated boolean in the result', () => {
      process.env.AUTH_MODE = 'multi-user';
      const captured: CapturedSpawn[] = [];
      const fakeSpawn = makeFakeSpawnForSpawnAsUser(captured);

      const result = spawnAsUser(
        { username: `${serverUsername}-someone-else`, command: 'echo hi' },
        fakeSpawn,
      );

      expect(result.subprocess).toBeDefined();
      expect(result.stdin).toBeDefined();
      // stdin must point at the same FileSink the subprocess exposes -- the
      // `stdin` field is an alias so callers can store it once without
      // re-reading subprocess.stdin later.
      expect(result.stdin).toBe(result.subprocess.stdin);
      expect(result.elevated).toBe(true);
    });
  });

  // ============================================================
  // rmRecursiveAsUser (layer-correctness helper, Issue #882 owner feedback)
  // ============================================================
  //
  // The helper composes `runAsUser` with a fixed command shape
  // (`rm -rf -- '<path>'`) + cwd (`/`). It is the canonical encapsulation
  // for elevated recursive removal so consumers do not inline the
  // shellEscape + cwd-pinning + idempotency contract repeatedly.
  describe('rmRecursiveAsUser', () => {
    it('null username bypasses elevation (forwards null straight to runAsUser)', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      const result = await rmRecursiveAsUser('/some/path', null, {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBeNull();
      expect(result.exitCode).toBe(0);
    });

    it('elevated path: command contains shell-escaped path and cwd is "/"', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      // Path with a single quote forces non-trivial shellEscape behaviour.
      await rmRecursiveAsUser("/var/lib/it's-fine/wt-1", 'alice', {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      // Single-quote escape: `'it'\''s-fine'` style.
      expect(captured[0].command).toBe(`rm -rf -- '/var/lib/it'\\''s-fine/wt-1'`);
    });

    it('forwards timeoutMs to runAsUser when provided', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await rmRecursiveAsUser('/p', 'alice', {
        timeoutMs: 12345,
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured[0].timeoutMs).toBe(12345);
    });

    it('returns the underlying RunAsUserResult unchanged (caller branches on exitCode/timedOut)', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => ({
        stdout: 'OUT',
        stderr: 'ERR',
        exitCode: 137,
        timedOut: true, cwdFailed: false,
      });

      const result: RunAsUserResult = await rmRecursiveAsUser('/p', 'alice', {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(result).toEqual({
        stdout: 'OUT',
        stderr: 'ERR',
        exitCode: 137,
        timedOut: true, cwdFailed: false,
      });
    });

    it('uses the module runAsUser when no runAsUserImpl is injected (default branch)', async () => {
      // Smoke-test the default — we cannot easily intercept module-internal
      // runAsUser without spying, but we can confirm null bypass returns
      // exitCode 0 from the real `sh -c 'rm -rf -- /nonexistent-xyz...'`
      // invocation. Idempotency contract: missing paths do not fail.
      const result = await rmRecursiveAsUser(
        '/nonexistent-rm-recursive-as-user-test-path-xyz-12345',
        null,
      );
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
    });
  });

  // ============================================================
  // killAsUser (strict thin wrapper, Issue #1197 Part A)
  // ============================================================
  describe('killProcessGroupAsUser', () => {
    const ok = async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false });

    it('elevated path: SIGTERM targets the negative group id after "--", cwd "/"', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return ok();
      };
      await killProcessGroupAsUser(4321, 'SIGTERM', 'alice', { runAsUserImpl: impl, timeoutMs: 777 });
      expect(captured).toHaveLength(1);
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      expect(captured[0].timeoutMs).toBe(777);
      expect(captured[0].command).toBe('kill -s TERM -- -4321');
    });

    it('SIGKILL strips the SIG prefix', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return ok();
      };
      await killProcessGroupAsUser(9, 'SIGKILL', null, { runAsUserImpl: impl });
      expect(captured[0].command).toBe('kill -s KILL -- -9');
      expect(captured[0].username).toBeNull();
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects a non-positive-integer pgid (%p) before spawning anything', async (bad) => {
      let called = false;
      const impl: typeof runAsUser = async () => {
        called = true;
        return ok();
      };
      await expect(killProcessGroupAsUser(bad, 'SIGTERM', 'alice', { runAsUserImpl: impl })).rejects.toThrow(
        /positive integer/,
      );
      expect(called).toBe(false);
    });

    it('returns the underlying result unchanged (no semantic layering)', async () => {
      const impl: typeof runAsUser = async () => ({ stdout: '', stderr: 'no such process', exitCode: 1, timedOut: false, cwdFailed: false });
      const result = await killProcessGroupAsUser(5, 'SIGTERM', 'alice', { runAsUserImpl: impl });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe('no such process');
    });
  });

  describe('probeProcessGroupAsUser', () => {
    /** The token this invocation's status record must carry, written `@T` in the fixtures. */
    const tokenOf = (command: string) => /AC_KILL(_[0-9a-f]+)?/.exec(command)![0];
    const answering = (result: Partial<RunAsUserResult>): typeof runAsUser => {
      return async (opts) => ({
        stderr: '',
        exitCode: 0,
        timedOut: false,
        cwdFailed: false,
        ...result,
        stdout: (result.stdout ?? '').replaceAll('@T', tokenOf(opts.command)),
      });
    };
    const noSuchProcess = '@T:1:sh: 1: kill: No such process\n';

    it('runs "kill -s 0" on the group as the user, with the given bound', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await probeProcessGroupAsUser(4321, 'alice', { runAsUserImpl: impl, timeoutMs: 777 });

      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({ username: 'alice', cwd: '/', timeoutMs: 777 });
      expect(captured[0].command).toContain('kill -s 0 -- -4321');
    });

    for (const [when, result, state] of [
      ['kill found no such process', { stdout: noSuchProcess }, 'gone'],
      ['the group has a member', { stdout: '@T:0:\n' }, 'alive'],
      ['kill may not signal it', { stdout: '@T:1:kill: Operation not permitted\n' }, 'unknown'],
      ['only a login profile printed a record', { stdout: 'AC_KILL:1:kill: No such process\n' }, 'unknown'],
      ["a login profile printed a record ahead of the check's", { stdout: 'AC_KILL:1:kill: No such process\n@T:0:\n' }, 'alive'],
      ['there are two records', { stdout: `${noSuchProcess}@T:0:\n` }, 'unknown'],
      ['the record is not whole', { stdout: '@T:\n' }, 'unknown'],
      ['the probe never ran', { exitCode: 1, stderr: 'a password is required\n' }, 'unknown'],
      ['the refusal names a missing process', { exitCode: 1, stderr: 'No such process\n' }, 'unknown'],
      ['the probe timed out', { stdout: noSuchProcess, exitCode: 137, timedOut: true }, 'unknown'],
      [
        'the login output names a missing process and kill may not signal the group',
        { stdout: 'motd: foo: No such process\n@T:1:kill: Operation not permitted\n' },
        'unknown',
      ],
    ] as const) {
      it(`is ${state} when ${when}`, async () => {
        expect((await probeProcessGroupAsUser(5, 'alice', { runAsUserImpl: answering(result) })).state).toBe(state);
      });
    }

    it('marks the record of each invocation with a token of its own', async () => {
      const tokens: string[] = [];
      const impl: typeof runAsUser = async (opts) => {
        tokens.push(tokenOf(opts.command));
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await probeProcessGroupAsUser(5, 'alice', { runAsUserImpl: impl });
      await probeProcessGroupAsUser(5, 'alice', { runAsUserImpl: impl });

      expect(new Set(tokens).size).toBe(2);
    });

    it('says why it has no answer', async () => {
      const refused = answering({ exitCode: 1, stderr: 'a password is required\n' });

      expect(await probeProcessGroupAsUser(5, 'alice', { runAsUserImpl: refused })).toEqual({
        state: 'unknown',
        reason: 'the check did not run (exit code 1: a password is required)',
      });
    });

    it('refuses a group id that is not a positive integer', async () => {
      for (const bad of [0, -1, 1.5]) {
        await expect(probeProcessGroupAsUser(bad, 'alice', { runAsUserImpl: answering({}) })).rejects.toThrow('positive integer');
      }
    });
  });

  // ============================================================
  // isProcessGroupAliveAsUser (strict thin wrapper, Issue #2393)
  // ============================================================
  describe('isProcessGroupAliveAsUser', () => {
    it('null-user bypass routes through runAsUser directly', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      await isProcessGroupAliveAsUser(4321, null, { runAsUserImpl: impl });
      expect(captured).toHaveLength(1);
      expect(captured[0].username).toBeNull();
    });

    it('builds "kill -s 0 -- -<pgid>", cwd "/", and forwards timeoutMs', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      await isProcessGroupAliveAsUser(4321, 'alice', { runAsUserImpl: impl, timeoutMs: 777 });
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      expect(captured[0].timeoutMs).toBe(777);
      expect(captured[0].command).toBe('kill -s 0 -- -4321');
    });

    it('maps exitCode 0 to true (the group has a live member)', async () => {
      const impl: typeof runAsUser = async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false });
      expect(await isProcessGroupAliveAsUser(5, 'alice', { runAsUserImpl: impl })).toBe(true);
    });

    it('maps a non-zero exitCode to false (no member left)', async () => {
      const impl: typeof runAsUser = async () => ({ stdout: '', stderr: 'No such process', exitCode: 1, timedOut: false, cwdFailed: false });
      expect(await isProcessGroupAliveAsUser(5, 'alice', { runAsUserImpl: impl })).toBe(false);
    });

    it('treats a timed-out probe as still alive (cannot confirm gone), regardless of exitCode', async () => {
      const impl: typeof runAsUser = async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: true, cwdFailed: false });
      expect(await isProcessGroupAliveAsUser(5, 'alice', { runAsUserImpl: impl })).toBe(true);
    });

    it('treats a cwd-failed probe as still alive (cannot confirm gone), regardless of exitCode', async () => {
      const impl: typeof runAsUser = async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: false, cwdFailed: true });
      expect(await isProcessGroupAliveAsUser(5, 'alice', { runAsUserImpl: impl })).toBe(true);
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects a non-positive-integer pgid (%p) before spawning anything', async (bad) => {
      let called = false;
      const impl: typeof runAsUser = async () => {
        called = true;
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      await expect(isProcessGroupAliveAsUser(bad, 'alice', { runAsUserImpl: impl })).rejects.toThrow(
        /positive integer/,
      );
      expect(called).toBe(false);
    });
  });

  describe('discoverElevatedPgid', () => {
    function withOutput(stdout: string, exitCode = 0, timedOut = false): typeof runAsUser {
      return async () => ({ stdout, stderr: '', exitCode, timedOut, cwdFailed: false });
    }

    it('returns the pgid the probe prints', async () => {
      expect(await discoverElevatedPgid(100, 'alice', { runAsUserImpl: withOutput('PGID=1396\n') })).toBe(1396);
    });

    it('runs as the target user, cwd "/", and only embeds the numeric wrapper pid', async () => {
      const captured: RunAsUserOpts[] = [];
      const impl: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: 'PGID=7\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      await discoverElevatedPgid(1394, 'alice', { runAsUserImpl: impl, timeoutMs: 321 });
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      expect(captured[0].timeoutMs).toBe(321);
      // The multi-statement probe travels over stdin, never on the elevated command line.
      expect(captured[0].command).toBe('sh -s');
      expect(captured[0].stdin).toContain('pgrep -P 1394');
    });

    it('requires pgid === pid in the probe itself (a candidate that does not lead its group is never accepted)', async () => {
      let script = '';
      const impl: typeof runAsUser = async (opts) => {
        script = String(opts.stdin);
        return { stdout: '', stderr: '', exitCode: 1, timedOut: false, cwdFailed: false };
      };
      await discoverElevatedPgid(55, 'alice', { runAsUserImpl: impl });
      expect(script).toContain('[ "$g" = "$c" ]');
    });

    it.each([
      ['no output', withOutput('', 0)],
      ['non-zero exit', withOutput('PGID=5\n', 1)],
      ['timeout', withOutput('PGID=5\n', 0, true)],
      ['malformed line', withOutput('PGID=abc\n')],
      ['zero pgid', withOutput('PGID=0\n')],
    ])('resolves null on %s', async (_label, impl) => {
      expect(await discoverElevatedPgid(100, 'alice', { runAsUserImpl: impl })).toBeNull();
    });

    it.each([0, -3, 2.5])('rejects a non-positive-integer wrapper pid (%p)', async (bad) => {
      await expect(discoverElevatedPgid(bad, 'alice', { runAsUserImpl: withOutput('PGID=1\n') })).rejects.toThrow(
        /positive integer/,
      );
    });
  });

  describe('killAsUser', () => {
    it('null username bypasses elevation (forwards null straight to runAsUser)', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      const result = await killAsUser(1234, 'SIGTERM', null, {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBeNull();
      expect(result.exitCode).toBe(0);
    });

    it('elevated path: SIGTERM command strips the SIG prefix and cwd is "/"', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await killAsUser(4321, 'SIGTERM', 'alice', {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      expect(captured[0].command).toBe('kill -s TERM -- 4321');
    });

    it('elevated path: SIGKILL command strips the SIG prefix', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await killAsUser(4321, 'SIGKILL', 'alice', {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured[0].command).toBe('kill -s KILL -- 4321');
    });

    it('rejects pid 0 synchronously without ever calling runAsUserImpl', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => {
        throw new Error('runAsUserImpl should never be called for an invalid pid');
      };

      await expect(
        killAsUser(0, 'SIGTERM', 'alice', { runAsUserImpl: fakeRunAsUser }),
      ).rejects.toThrow();
    });

    it('rejects a negative pid synchronously without ever calling runAsUserImpl', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => {
        throw new Error('runAsUserImpl should never be called for an invalid pid');
      };

      await expect(
        killAsUser(-1, 'SIGTERM', 'alice', { runAsUserImpl: fakeRunAsUser }),
      ).rejects.toThrow();
    });

    it('rejects a non-integer pid synchronously without ever calling runAsUserImpl', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => {
        throw new Error('runAsUserImpl should never be called for an invalid pid');
      };

      await expect(
        killAsUser(1.5, 'SIGTERM', 'alice', { runAsUserImpl: fakeRunAsUser }),
      ).rejects.toThrow();
    });

    it('forwards timeoutMs to runAsUser when provided', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await killAsUser(999, 'SIGTERM', 'alice', {
        timeoutMs: 54321,
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured[0].timeoutMs).toBe(54321);
    });

    it('returns the underlying RunAsUserResult unchanged (no ESRCH/EPERM interpretation)', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => ({
        stdout: 'OUT',
        stderr: 'kill: (999) - No such process',
        exitCode: 1,
        timedOut: false, cwdFailed: false,
      });

      const result: RunAsUserResult = await killAsUser(999, 'SIGTERM', 'alice', {
        runAsUserImpl: fakeRunAsUser,
      });

      expect(result).toEqual({
        stdout: 'OUT',
        stderr: 'kill: (999) - No such process',
        exitCode: 1,
        timedOut: false, cwdFailed: false,
      });
    });

    it('uses the module runAsUser when no runAsUserImpl is injected (default branch)', async () => {
      // Smoke-test the default -- null bypass routes straight through to a
      // real `sh -c 'kill -s TERM -- <huge nonsense pid>'` invocation. A
      // real kill on a pid that (almost certainly) does not exist reports a
      // non-zero exit but must not throw.
      const result = await killAsUser(2_000_000_000, 'SIGTERM', null);
      expect(result.timedOut).toBe(false);
      expect(typeof result.exitCode).toBe('number');
    });
  });

  // ============================================================
  // writeUserOwnedSecretFile (strict thin wrapper, Issue #1030 workstream 2)
  // ============================================================
  //
  // The helper composes `runAsUser` with a fixed command shape
  // (`mkdir -p -- '<dir>' && umask 077 && cat > '<file>'`) + cwd (`/`) +
  // stdin=content. `umask 077` is the load-bearing difference from
  // `makeUserOwnedTemplateSink` (worktree-service.ts), which relies on the
  // ambient umask for non-secret template files.
  describe('writeUserOwnedSecretFile', () => {
    it('same-as-server-user bypasses elevation (forwards the username straight to runAsUser, unelevated)', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      // The bypass decision is entirely runAsUser's (shouldElevateForUser);
      // this helper never re-checks it. Using the actual server username here
      // exercises the same call shape a caller would produce for a bypass
      // case, without resorting to a null/undefined cast (writeUserOwnedSecretFile's
      // `username` field is a non-nullable string, unlike rmRecursiveAsUser's).
      const serverUsername = os.userInfo().username;

      const result = await writeUserOwnedSecretFile({
        username: serverUsername,
        filePath: '/home/alice/.agent-console/mcp-tokens/w-1.token',
        content: 'secret-token-value',
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBe(serverUsername);
      expect(result.exitCode).toBe(0);
    });

    it('elevated path: command shape has rm -f, mkdir -p, umask 077, cat > <shell-escaped path>, cwd is "/"', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      // Path with a single quote forces non-trivial shellEscape behaviour.
      await writeUserOwnedSecretFile({
        username: 'alice',
        filePath: "/home/it's-fine/.agent-console/mcp-tokens/w-1.token",
        content: 'secret-token-value',
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].username).toBe('alice');
      expect(captured[0].cwd).toBe('/');
      expect(captured[0].command).toBe(
        `rm -f -- '/home/it'\\''s-fine/.agent-console/mcp-tokens/w-1.token' && mkdir -p -- '/home/it'\\''s-fine/.agent-console/mcp-tokens' && umask 077 && cat > '/home/it'\\''s-fine/.agent-console/mcp-tokens/w-1.token'`,
      );
    });

    it('always removes a pre-existing file first, so a looser leftover mode cannot survive the write', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await writeUserOwnedSecretFile({
        username: 'alice',
        filePath: '/home/alice/.agent-console/mcp-tokens/w-1.token',
        content: 'secret-token-value',
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured.length).toBe(1);
      expect(captured[0].command).toStartWith(
        `rm -f -- '/home/alice/.agent-console/mcp-tokens/w-1.token' &&`,
      );
    });

    it('forwards content as stdin', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await writeUserOwnedSecretFile({
        username: 'alice',
        filePath: '/home/alice/.agent-console/mcp-tokens/w-1.token',
        content: 'the-raw-token-bytes',
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured[0].stdin).toBe('the-raw-token-bytes');
    });

    it('forwards timeoutMs to runAsUser when provided', async () => {
      const captured: RunAsUserOpts[] = [];
      const fakeRunAsUser: typeof runAsUser = async (opts) => {
        captured.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await writeUserOwnedSecretFile({
        username: 'alice',
        filePath: '/home/alice/.agent-console/mcp-tokens/w-1.token',
        content: 'token',
        timeoutMs: 12345,
        runAsUserImpl: fakeRunAsUser,
      });

      expect(captured[0].timeoutMs).toBe(12345);
    });

    it('returns the underlying RunAsUserResult unchanged (caller branches on exitCode/timedOut)', async () => {
      const fakeRunAsUser: typeof runAsUser = async () => ({
        stdout: 'OUT',
        stderr: 'ERR',
        exitCode: 137,
        timedOut: true, cwdFailed: false,
      });

      const result: RunAsUserResult = await writeUserOwnedSecretFile({
        username: 'alice',
        filePath: '/home/alice/.agent-console/mcp-tokens/w-1.token',
        content: 'token',
        runAsUserImpl: fakeRunAsUser,
      });

      expect(result).toEqual({
        stdout: 'OUT',
        stderr: 'ERR',
        exitCode: 137,
        timedOut: true, cwdFailed: false,
      });
    });

    it('uses the module runAsUser when no runAsUserImpl is injected (default branch)', async () => {
      // Smoke-test the default: same-as-server-user bypass writes the file
      // directly via the real `sh -c 'mkdir -p ... && umask 077 && cat > ...'`
      // invocation (no elevation since AUTH_MODE is not multi-user in this
      // process, and/or the username matches the server user).
      const filePath = `${os.tmpdir()}/agent-console-write-user-owned-secret-file-test-${Date.now()}.token`;
      try {
        const result = await writeUserOwnedSecretFile({
          username: os.userInfo().username,
          filePath,
          content: 'default-branch-token',
        });
        expect(result.exitCode).toBe(0);
        expect(result.timedOut).toBe(false);
        const written = await Bun.file(filePath).text();
        expect(written).toBe('default-branch-token');
      } finally {
        await Bun.file(filePath).delete().catch(() => {});
      }
    });
  });
});
