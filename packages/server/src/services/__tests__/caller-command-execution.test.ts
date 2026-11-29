import { describe, it, expect, spyOn } from 'bun:test';
import {
  spawnCallerCommand,
  runCallerHookCommand,
  buildElevatedHookStdin,
  unattributedHookCallerContext,
  hookCallerContextFromOriginSession,
  type CallerCommandContext,
} from '../caller-command-execution.js';
import type { RunAsUserOpts, RunAsUserResult, SpawnAsUserOpts } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { rootLogger } from '../../lib/logger.js';

const TEST_CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: 'session-1',
  isDesignatedOrchestrator: false,
};

/**
 * Captures `logger.info`/`logger.warn`/`logger.error` calls from this
 * module's own child logger (`createLogger('caller-command-execution')`).
 * Spying on `rootLogger.info` directly does not intercept a pino child
 * logger's own methods, so -- same pattern as
 * `worktree-service.test.ts`'s `lateSettleWarnsFor` -- `rootLogger.child`
 * itself is intercepted for the specific service name, and the spy must be
 * installed before the call under test runs.
 */
function captureServiceLogs(service: string): { calls: unknown[][]; restore: () => void } {
  const calls: unknown[][] = [];
  const original = rootLogger.child.bind(rootLogger);
  const childSpy = spyOn(rootLogger, 'child').mockImplementation(((bindings: { service?: string }) => {
    if (bindings?.service !== service) return original(bindings);
    return new Proxy({} as Record<string, unknown>, {
      get: (_t, prop) => {
        if (prop === 'info' || prop === 'warn' || prop === 'error') {
          return (...args: unknown[]) => calls.push(args);
        }
        return () => {};
      },
    });
  }) as unknown as typeof rootLogger.child);
  return { calls, restore: () => childSpy.mockRestore() };
}

/**
 * `caller-command-execution.ts`'s `logger` const is a child created at
 * STATIC import time, so a `rootLogger.child` spy installed after this test
 * file's own static import never intercepts it. A fresh, cache-busted
 * dynamic import (same pattern as `worktree-service.test.ts`'s
 * `getWorktreeService`) re-runs the module top-level AFTER the spy is
 * installed, so its `logger` binds to the mocked child.
 */
let importCounter = 0;
async function freshGateway(): Promise<typeof import('../caller-command-execution.js')> {
  return import(`../caller-command-execution.js?v=${++importCounter}`);
}

function fakeSubprocess(): FakeSubprocess {
  return {
    exited: new Promise(() => {}),
    stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    stdout: new ReadableStream(),
    stderr: new ReadableStream(),
    kill: (() => {}) as FakeSubprocess['kill'],
  };
}

describe('spawnCallerCommand (Issue #2333)', () => {
  it('passes opts through to spawnAsUserImpl unchanged (no mutation)', () => {
    const opts: SpawnAsUserOpts = { username: 'alice', command: 'echo hi', cwd: '/tmp', newProcessGroup: true };
    const captured: SpawnAsUserOpts[] = [];
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnAsUserImpl = (passed: SpawnAsUserOpts) => {
      captured.push(passed);
      return fakeResult;
    };

    const result = spawnCallerCommand(opts, TEST_CONTEXT, spawnAsUserImpl);

    expect(captured).toEqual([opts]);
    expect(captured[0]).toBe(opts); // same reference -- no copy/mutation
    expect(result).toBe(fakeResult);
  });

  it('logs the context fields and the command', async () => {
    const logs = captureServiceLogs('caller-command-execution');
    try {
      const { spawnCallerCommand: freshSpawnCallerCommand } = await freshGateway();
      const fakeResult = toSpawnAsUserResult({
        subprocess: fakeSubprocess(),
        stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      });
      freshSpawnCallerCommand(
        { username: null, command: 'echo hi' },
        { callerKind: 'embedded-agent', originSessionId: 'sess-42', isDesignatedOrchestrator: true },
        () => fakeResult,
      );

      expect(logs.calls).toHaveLength(1);
      const [context, message] = logs.calls[0]! as [Record<string, unknown>, string];
      expect(message).toBe('Executing caller-supplied command');
      expect(context).toEqual({
        callerKind: 'embedded-agent',
        originSessionId: 'sess-42',
        isDesignatedOrchestrator: true,
        command: 'echo hi',
      });
    } finally {
      logs.restore();
    }
  });
});

describe('unattributedHookCallerContext / hookCallerContextFromOriginSession (Issue #2333)', () => {
  it('unattributedHookCallerContext is the conservative placeholder', () => {
    expect(unattributedHookCallerContext()).toEqual({
      callerKind: 'terminal-agent',
      originSessionId: null,
      isDesignatedOrchestrator: false,
    });
  });

  it('hookCallerContextFromOriginSession(null) falls back to the unattributed placeholder', () => {
    expect(hookCallerContextFromOriginSession(null)).toEqual(unattributedHookCallerContext());
  });

  it('hookCallerContextFromOriginSession(id) carries the known origin session id', () => {
    expect(hookCallerContextFromOriginSession('parent-session-1')).toEqual({
      callerKind: 'terminal-agent',
      originSessionId: 'parent-session-1',
      isDesignatedOrchestrator: false,
    });
  });
});

describe('runCallerHookCommand (Issue #2333)', () => {
  const HOOK_ENV = { WORKTREE_NUM: '1', BRANCH: 'main', REPO: 'r', WORKTREE_PATH: '/test/worktree' };

  describe('non-elevated branch (requestUsername null/undefined, or single-user)', () => {
    const originalBunSpawn = Bun.spawn;
    let spawnCalls: Array<{ args: string[]; options: Record<string, unknown> }>;

    function mockSpawn(stdout: string, exitCode = 0, stderr = ''): void {
      spawnCalls = [];
      (Bun as { spawn: typeof Bun.spawn }).spawn = ((args: string[], options?: Record<string, unknown>) => {
        spawnCalls.push({ args, options: options ?? {} });
        return {
          pid: 12345,
          exited: Promise.resolve(exitCode),
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(stdout));
              controller.close();
            },
          }),
          stderr: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(stderr));
              controller.close();
            },
          }),
        };
      }) as typeof Bun.spawn;
    }

    function restoreBunSpawn(): void {
      (Bun as { spawn: typeof Bun.spawn }).spawn = originalBunSpawn;
    }

    it('success: exit 0 returns stdout as output', async () => {
      mockSpawn('hello\n');
      try {
        const result = await runCallerHookCommand({
          command: 'echo hello',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          context: TEST_CONTEXT,
        });
        expect(result).toEqual({ success: true, output: 'hello\n' });
      } finally {
        restoreBunSpawn();
      }
    });

    it('failure: non-zero exit returns stderr as error', async () => {
      mockSpawn('partial', 1, 'boom');
      try {
        const result = await runCallerHookCommand({
          command: 'false',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          context: TEST_CONTEXT,
        });
        expect(result).toEqual({ success: false, output: 'partial', error: 'boom' });
      } finally {
        restoreBunSpawn();
      }
    });

    it('timeout: returns a timeout error within the time box even if the pipes never close', async () => {
      spawnCalls = [];
      (Bun as { spawn: typeof Bun.spawn }).spawn = ((args: string[], options?: Record<string, unknown>) => {
        spawnCalls.push({ args, options: options ?? {} });
        return {
          pid: 99999,
          exited: new Promise(() => {}), // never settles
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
        };
      }) as typeof Bun.spawn;
      try {
        const result = await runCallerHookCommand({
          command: 'sleep 100',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          context: TEST_CONTEXT,
          timeoutMs: 50,
        });
        expect(result).toEqual({ success: false, error: 'Command timed out after 50 ms' });
      } finally {
        restoreBunSpawn();
      }
    });

    // Issue #883 / elevation-helpers.md "Caller-side pre-filter discipline":
    // the non-elevated branch's env is getCleanChildProcessEnv() merged with
    // the hook's own env vars -- this is the nuance the gateway must preserve
    // verbatim from the pre-move WorktreeService.executeHookCommand.
    it('merges getCleanChildProcessEnv() with the hook env (regression for the env-filter nuance)', async () => {
      mockSpawn('');
      try {
        await runCallerHookCommand({
          command: 'echo hi',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          context: TEST_CONTEXT,
        });
        const passedEnv = spawnCalls[0]!.options.env as Record<string, string>;
        // The hook's own vars are present.
        expect(passedEnv.WORKTREE_NUM).toBe('1');
        expect(passedEnv.BRANCH).toBe('main');
        // getCleanChildProcessEnv() strips AGENT_CONSOLE_*/SERVER_ONLY_ENV_VARS
        // from process.env before merging -- a planted server-only var must
        // not reach the spawned child.
        const previous = process.env.AGENT_CONSOLE_TEST_LEAK_PROBE;
        process.env.AGENT_CONSOLE_TEST_LEAK_PROBE = 'should-not-leak';
        try {
          spawnCalls = [];
          await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context: TEST_CONTEXT,
          });
          const envAfterPlant = spawnCalls[0]!.options.env as Record<string, string>;
          expect(envAfterPlant.AGENT_CONSOLE_TEST_LEAK_PROBE).toBeUndefined();
        } finally {
          if (previous === undefined) delete process.env.AGENT_CONSOLE_TEST_LEAK_PROBE;
          else process.env.AGENT_CONSOLE_TEST_LEAK_PROBE = previous;
        }
      } finally {
        restoreBunSpawn();
      }
    });
  });

  describe('elevated branch (AUTH_MODE=multi-user, requestUsername differs from the server user)', () => {
    let originalAuthMode: string | undefined;

    function withMultiUser<T>(fn: () => Promise<T>): Promise<T> {
      originalAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      return fn().finally(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });
    }

    it('success: exit 0 returns stdout, and env is NOT filtered (no getCleanChildProcessEnv merge)', async () => {
      const calls: RunAsUserOpts[] = [];
      const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
        calls.push(opts);
        return { stdout: 'elevated output', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };

      await withMultiUser(async () => {
        const result = await runCallerHookCommand({
          command: 'echo hi',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context: TEST_CONTEXT,
          runAsUserImpl,
        });
        expect(result).toEqual({ success: true, output: 'elevated output' });
      });

      expect(calls).toHaveLength(1);
      // The elevated branch passes `hookEnv` directly -- no
      // getCleanChildProcessEnv() merge, per elevation-helpers.md.
      expect(calls[0]!.env).toEqual(HOOK_ENV);
    });

    it('failure: non-zero exit returns stderr as error', async () => {
      const runAsUserImpl = async (): Promise<RunAsUserResult> => ({
        stdout: 'partial',
        stderr: 'elevated boom',
        exitCode: 1,
        timedOut: false,
        cwdFailed: false,
      });

      await withMultiUser(async () => {
        const result = await runCallerHookCommand({
          command: 'false',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context: TEST_CONTEXT,
          runAsUserImpl,
        });
        expect(result).toEqual({ success: false, output: 'partial', error: 'elevated boom' });
      });
    });

    it('timeout: returns within the time box even when runAsUser never settles', async () => {
      const runAsUserImpl = (): Promise<RunAsUserResult> => new Promise(() => {});

      await withMultiUser(async () => {
        const startedAt = Date.now();
        const result = await runCallerHookCommand({
          command: 'sleep 300 &',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context: TEST_CONTEXT,
          timeoutMs: 200,
          runAsUserImpl,
        });
        expect(result).toEqual({ success: false, error: 'Command timed out after 200 ms' });
        expect(Date.now() - startedAt).toBeLessThan(1000);
      });
    }, 3000);

    it('logs no late-settle warn when the command settles inside the deadline', async () => {
      const logs = captureServiceLogs('caller-command-execution');
      const { runCallerHookCommand: freshRunCallerHookCommand } = await freshGateway();
      try {
        await withMultiUser(async () => {
          const runAsUserImpl = async (): Promise<RunAsUserResult> => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
          };
          await freshRunCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            requestUsername: 'alice-multiuser-test',
            context: TEST_CONTEXT,
            timeoutMs: 2000,
            runAsUserImpl,
          });
          // Let a late settle (if any) run its handler.
          await new Promise((resolve) => setTimeout(resolve, 110));
        });
        const lateWarns = logs.calls.filter((args) => String(args[1]).includes('finished after its deadline'));
        expect(lateWarns).toHaveLength(0);
      } finally {
        logs.restore();
      }
    });

    it('logs exactly one late-settle warn when the command settles after the deadline', async () => {
      const logs = captureServiceLogs('caller-command-execution');
      const { runCallerHookCommand: freshRunCallerHookCommand } = await freshGateway();
      try {
        await withMultiUser(async () => {
          const runAsUserImpl = async (): Promise<RunAsUserResult> => {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
          };
          await freshRunCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            requestUsername: 'alice-multiuser-test',
            context: TEST_CONTEXT,
            timeoutMs: 100,
            runAsUserImpl,
          });
          // Let the late settle run its handler.
          await new Promise((resolve) => setTimeout(resolve, 400));
        });
        const lateWarns = logs.calls.filter((args) => String(args[1]).includes('finished after its deadline'));
        expect(lateWarns).toHaveLength(1);
      } finally {
        logs.restore();
      }
    }, 3000);

    it('cwdFailed: maps to "working directory not available"', async () => {
      const runAsUserImpl = async (): Promise<RunAsUserResult> => ({
        stdout: '',
        stderr: '',
        exitCode: 1,
        timedOut: false,
        cwdFailed: true,
      });

      await withMultiUser(async () => {
        const result = await runCallerHookCommand({
          command: 'echo hi',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context: TEST_CONTEXT,
          runAsUserImpl,
        });
        expect(result).toEqual({ success: false, error: 'working directory not available' });
      });
    });

    it('logs the context fields and the (already-substituted) command', async () => {
      const logs = captureServiceLogs('caller-command-execution');
      const { runCallerHookCommand: freshRunCallerHookCommand } = await freshGateway();
      const runAsUserImpl = async (): Promise<RunAsUserResult> => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        cwdFailed: false,
      });
      try {
        await withMultiUser(async () => {
          await freshRunCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            requestUsername: 'alice-multiuser-test',
            context: { callerKind: 'embedded-agent', originSessionId: 'sess-7', isDesignatedOrchestrator: false },
            runAsUserImpl,
          });
        });
        const [context, message] = logs.calls[0]! as [Record<string, unknown>, string];
        expect(message).toBe('Executing caller-supplied command');
        expect(context).toMatchObject({
          callerKind: 'embedded-agent',
          originSessionId: 'sess-7',
          isDesignatedOrchestrator: false,
          command: 'echo hi',
        });
      } finally {
        logs.restore();
      }
    });

    /** Runs the elevated branch with a capturing runAsUser and returns the opts it received. */
    async function captureElevatedOpts(command: string): Promise<RunAsUserOpts> {
      const calls: RunAsUserOpts[] = [];
      const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
        calls.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      await withMultiUser(async () => {
        await runCallerHookCommand({
          command,
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context: TEST_CONTEXT,
          runAsUserImpl,
        });
      });
      expect(calls).toHaveLength(1);
      return calls[0]!;
    }

    // Groups: 1 = heredoc delimiter, 2 = command, 3 = end sentinel.
    const WRAPPED_STDIN =
      /^ac_hook_script=\$\(cat <<'(AC_HOOK_[0-9a-f]{32})'\n([\s\S]*)\n(AC_HOOK_END_[0-9a-f]{32})\n\1\n\) \|\| exit\nexec sh -c "\$\{ac_hook_script%\?\3\}" <\/dev\/null\n$/;

    it.each([
      ['a multi-line command', 'echo line-one\necho line-two'],
      ['a command that assigns and reads a variable', 'x=assigned; echo "x=$x"'],
    ])('delivers %s over stdin, not on the command line', async (_label, command) => {
      const opts = await captureElevatedOpts(command);

      expect(opts.command).toBe('sh -s');
      const match = WRAPPED_STDIN.exec(String(opts.stdin));
      expect(match).not.toBeNull();
      expect(match![2]).toBe(command);
    });

    it('uses a new delimiter and a new, independent sentinel on every call', async () => {
      const first = WRAPPED_STDIN.exec(String((await captureElevatedOpts('echo hi')).stdin));
      const second = WRAPPED_STDIN.exec(String((await captureElevatedOpts('echo hi')).stdin));

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(first![1]).not.toBe(second![1]);
      expect(first![3]).not.toBe(second![3]);
      expect(first![3]!.slice('AC_HOOK_END_'.length)).not.toBe(first![1]!.slice('AC_HOOK_'.length));
    });

    it.each(['DELIM', 'SENTINEL'])('refuses a command that contains %s as a line', (reserved) => {
      expect(() => buildElevatedHookStdin(`echo a\n${reserved}\necho b`, 'DELIM', 'SENTINEL')).toThrow(
        'reserved delimiter line',
      );
      // Only a whole line counts; the same text inside a line is fine.
      expect(() => buildElevatedHookStdin(`echo ${reserved}`, 'DELIM', 'SENTINEL')).not.toThrow();
    });

    // The delivered script must behave like the non-elevated branch's
    // `sh -c <command>`. These cases also pass when the command is passed
    // directly as `command`: they guard the shape of the stdin wrapper, not the
    // login shell's re-parsing, which only a real user switch reproduces.
    //
    // Measured reach, by replacing the wrapper in `buildElevatedHookStdin`:
    // - the bare command as stdin fails "a large script whose first command
    //   reads stdin";
    // - a brace group with `</dev/null` fails "an unterminated heredoc",
    //   "a trailing backslash", "a brace escape" and "an unterminated quote";
    // - removing the sentinel (the command inline as `"$(cat <<...)"`) fails
    //   "a trailing backslash followed by a newline";
    // - removing `|| exit` fails "fails without running anything when the
    //   command cannot be captured";
    // - dropping only `</dev/null` fails nothing here (the outer shell has
    //   already read the whole pipe); the exact-shape cases above catch it.
    describe('delivered script matches `sh -c <command>` when really executed', () => {
      function execute(argv: string[], stdin: string | Uint8Array | undefined) {
        const proc = Bun.spawnSync(argv, {
          cwd: '/',
          stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        return { exitCode: proc.exitCode, stdout: proc.stdout.toString() };
      }

      const LARGE_SCRIPT = ['cat | wc -l', ...Array<string>(600).fill(': padding line'), 'echo after'].join('\n');

      it.each([
        ['an unterminated heredoc', 'echo first\ncat <<EOF\nbody', { exitCode: 0 }],
        ['a trailing backslash', 'echo first\necho a \\', { exitCode: 0 }],
        ['a trailing backslash followed by a newline', 'echo first\necho a \\\n', { exitCode: 0 }],
        ['a brace escape', 'echo first\n}\necho between\n{ :', { failed: true }],
        ['a large script whose first command reads stdin', LARGE_SCRIPT, { exitCode: 0, stdout: '0\nafter\n' }],
        ['an unterminated quote', 'echo first\necho "open', { failed: true }],
      ] as Array<[string, string, { exitCode?: number; stdout?: string; failed?: boolean }]>)(
        'for %s',
        async (_label, command, expected) => {
          const baseline = execute(['sh', '-c', command], undefined);
          // Pin the baseline itself, so a vacuous match cannot pass.
          if (expected.failed) expect(baseline.exitCode).not.toBe(0);
          if (expected.exitCode !== undefined) expect(baseline.exitCode).toBe(expected.exitCode);
          if (expected.stdout !== undefined) expect(baseline.stdout).toBe(expected.stdout);
          expect(baseline.stdout.length).toBeGreaterThan(0);

          const opts = await captureElevatedOpts(command);
          const delivered = execute(['sh', '-c', opts.command], opts.stdin);

          expect(delivered).toEqual(baseline);
        },
      );

      it('fails without running anything when the command cannot be captured', () => {
        // A shell function shadows `cat`, so only the capture fails and `sh` stays reachable.
        const script = `cat() { return 1; }\n${buildElevatedHookStdin('echo ran')}`;

        const result = execute(['sh', '-s'], script);

        expect(result.exitCode).not.toBe(0);
        expect(result.stdout).toBe('');
      });

      it('the large script exceeds 8KB', () => {
        expect(Buffer.byteLength(LARGE_SCRIPT)).toBeGreaterThan(8 * 1024);
      });
    });
  });

  // A5: omitting `context` on either gateway function is a TypeScript
  // compile error (no runtime test possible/needed -- the type system
  // enforces this per design-principles.md's "Enforce constraints through
  // structure, not convention"). Verified manually by temporarily removing
  // the `context` argument from a call site of each function and confirming
  // `bun run typecheck` fails with "Property 'context' is missing", then
  // restoring -- not left in this diff. See the PR body's A6 mutation M2
  // for the measured confirmation.
});
