import { describe, it, expect, spyOn, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import {
  spawnCallerCommand,
  runCallerHookCommand,
  unattributedHookCallerContext,
  hookCallerContextFromOriginSession,
  BashPermissionDeniedError,
  type CallerCommandContext,
} from '../caller-command-execution.js';
import type { RunAsUserOpts, RunAsUserResult, SpawnAsUserOpts } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { rootLogger } from '../../lib/logger.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { getConfigDir } from '../../lib/config.js';
import { buildAsrtSandboxConfig } from '../embedded-agent-sandbox-runtime.js';
import type { EmbeddedAgentSandboxResolution } from '@agent-console/shared';

const TEST_CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: 'session-1',
  isDesignatedOrchestrator: false,
  sandboxConfig: null,
  bashRules: null,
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

/** Like {@link fakeSubprocess}, but `exited` resolves immediately (exit code 0) -- used by the ASRT sandbox-wrap tests below, which assert config-file cleanup after the subprocess exits. */
function fakeSubprocessWithResolvedExit(): FakeSubprocess {
  return {
    exited: Promise.resolve(0),
    stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    stdout: new ReadableStream(),
    stderr: new ReadableStream(),
    kill: (() => {}) as FakeSubprocess['kill'],
  };
}

/** A fully-populated resolved sandbox resolution, for the ASRT wrap tests. Return type is narrowed to `status: 'resolved'` (rather than the full `EmbeddedAgentSandboxResolution` union) so callers can read `.config` without re-narrowing. */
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

describe('spawnCallerCommand: Bash permission gate (Issue #2348)', () => {
  it('context.bashRules: null -> unchanged behavior (spawn mock IS invoked, no new code path)', async () => {
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return fakeResult;
    };

    const result = await spawnCallerCommand(
      { username: null, command: 'rm -rf /tmp/x' },
      TEST_CONTEXT, // bashRules: null
      spawnAsUserImpl,
    );

    expect(spawnCalls).toHaveLength(1);
    expect(result).toBe(fakeResult);
  });

  it('context.bashRules non-null + blocking deny match -> throws BashPermissionDeniedError, never invokes the spawn primitive', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      throw new Error('spawnAsUserImpl must not be called when the command is blocked');
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      bashRules: { deny: ['rm -rf /tmp/x'], ask: [], allow: [] },
    };

    await expect(
      spawnCallerCommand({ username: null, command: 'rm -rf /tmp/x' }, context, spawnAsUserImpl),
    ).rejects.toThrow(BashPermissionDeniedError);
    expect(spawnCalls).toHaveLength(0);
  });

  it('context.bashRules non-null + no match -> passes through to spawnAsUserImpl', async () => {
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return fakeResult;
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      bashRules: { deny: ['rm -rf /other'], ask: [], allow: [] },
    };

    const result = await spawnCallerCommand({ username: null, command: 'echo hi' }, context, spawnAsUserImpl);

    expect(spawnCalls).toHaveLength(1);
    expect(result).toBe(fakeResult);
  });
});

describe('spawnCallerCommand: ASRT sandbox wrap (Issue #2353)', () => {
  const CONFIG_DIR_ROOT = getConfigDir();

  beforeEach(() => {
    setupMemfs({ [`${CONFIG_DIR_ROOT}/.keep`]: '' });
  });

  afterEach(() => {
    cleanupMemfs();
  });

  /** Extracts the `--settings '<path>'` argument from a wrapped command string. */
  function extractSettingsPath(wrappedCommand: string): string {
    const match = /--settings '([^']*)'/.exec(wrappedCommand);
    if (!match) throw new Error(`no --settings flag found in: ${wrappedCommand}`);
    return match[1]!;
  }

  it('sandboxConfig resolved + enabled:true -> wraps the command with --settings and the fixed CLI path, writes the config file, and deletes it after the subprocess exits', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return toSpawnAsUserResult({
        subprocess: fakeSubprocessWithResolvedExit(),
        stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      });
    };
    const sandboxConfig = resolvedSandboxConfig({ enabled: true });
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig,
    };

    const result = await spawnCallerCommand(
      { username: null, command: 'echo hi', cwd: '/some/worktree' },
      context,
      spawnAsUserImpl,
    );

    expect(spawnCalls).toHaveLength(1);
    const wrappedCommand = spawnCalls[0]!.command;
    expect(wrappedCommand).toContain('--settings');
    expect(wrappedCommand).toContain(' -c ');
    expect(wrappedCommand).toContain("'echo hi'");

    const configFilePath = extractSettingsPath(wrappedCommand);
    expect(configFilePath.startsWith(`${CONFIG_DIR_ROOT}/sandbox-configs/`)).toBe(true);
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    const expectedConfig = buildAsrtSandboxConfig(sandboxConfig.config, { cwd: '/some/worktree' });
    expect(written).toEqual(expectedConfig);

    // The cleanup is attached to the returned subprocess's `exited` promise
    // via `.finally()`, not run synchronously -- wait for that microtask to
    // settle before asserting the file is gone.
    await result.subprocess.exited;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fs.existsSync(configFilePath)).toBe(false);
  });

  it('sandboxConfig resolved + enabled:false -> passes the command through unchanged, writes no config file', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return fakeResult;
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: resolvedSandboxConfig({ enabled: false }),
    };

    const result = await spawnCallerCommand({ username: null, command: 'echo hi' }, context, spawnAsUserImpl);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.command).toBe('echo hi');
    expect(result).toBe(fakeResult);
    expect(fs.existsSync(`${CONFIG_DIR_ROOT}/sandbox-configs`)).toBe(false);
  });

  it("sandboxConfig {status:'unresolved'} -> passes the command through unchanged", async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return fakeResult;
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: { status: 'unresolved', reason: 'settings.json read failed' },
    };

    const result = await spawnCallerCommand({ username: null, command: 'echo hi' }, context, spawnAsUserImpl);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.command).toBe('echo hi');
    expect(result).toBe(fakeResult);
    expect(fs.existsSync(`${CONFIG_DIR_ROOT}/sandbox-configs`)).toBe(false);
  });

  it(
    'resolveAsrtCliPath throws (e.g. ASRT_CLI_PATH absent in a bundled production ' +
      'deploy, Issue #2353 follow-up) -> rejects, never calls spawnAsUserImpl ' +
      '(fail-closed, not fail-open), and leaves the already-written config file on ' +
      'disk as documented residue (docs/design/embedded-agent-os-sandbox.md)',
    async () => {
      const spawnCalls: SpawnAsUserOpts[] = [];
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        throw new Error('spawnAsUserImpl must not be called when resolveAsrtCliPath throws');
      };
      const resolveAsrtCliPathThatThrows = () => {
        throw new Error(
          "Cannot find package '@anthropic-ai/sandbox-runtime' imported from <dist dir> (simulated bundled-production failure)",
        );
      };
      const context: CallerCommandContext = {
        ...TEST_CONTEXT,
        sandboxConfig: resolvedSandboxConfig({ enabled: true }),
      };

      await expect(
        spawnCallerCommand(
          { username: null, command: 'echo hi', cwd: '/some/worktree' },
          context,
          spawnAsUserImpl,
          resolveAsrtCliPathThatThrows,
        ),
      ).rejects.toThrow("Cannot find package '@anthropic-ai/sandbox-runtime'");

      // The command genuinely never ran -- this is the assertion that
      // distinguishes fail-closed from fail-open. A fail-open bug would
      // still call spawnAsUserImpl (with the unwrapped, unsandboxed
      // command); this asserts it is never called at all.
      expect(spawnCalls).toHaveLength(0);

      // Known residue (documented, not fixed by this PR, see the design
      // doc's "Fail-closed behavior when ASRT_CLI_PATH is absent" section):
      // the config file is written BEFORE resolveAsrtCliPath is called, and
      // its cleanup is registered on spawnAsUserImpl's returned
      // subprocess's `exited` promise -- which never happens when
      // resolveAsrtCliPath throws first. The already-written file is left
      // on disk. This is the opposite of what a naive reading of
      // "fail-closed" might assume (that nothing on disk changes at all);
      // confirmed here by reading the directory directly rather than
      // assumed.
      const files = fs.readdirSync(`${CONFIG_DIR_ROOT}/sandbox-configs`);
      expect(files).toHaveLength(1);
    },
  );

  it('sandboxConfig null -> passes the command through unchanged (today\'s default)', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const fakeResult = toSpawnAsUserResult({
      subprocess: fakeSubprocess(),
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
    });
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return fakeResult;
    };

    const result = await spawnCallerCommand(
      { username: null, command: 'echo hi' },
      TEST_CONTEXT, // sandboxConfig: null
      spawnAsUserImpl,
    );

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.command).toBe('echo hi');
    expect(result).toBe(fakeResult);
    expect(fs.existsSync(`${CONFIG_DIR_ROOT}/sandbox-configs`)).toBe(false);
  });
});

describe('spawnCallerCommand (Issue #2333)', () => {
  it('passes opts through to spawnAsUserImpl unchanged (no mutation)', async () => {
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

    const result = await spawnCallerCommand(opts, TEST_CONTEXT, spawnAsUserImpl);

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
      await freshSpawnCallerCommand(
        { username: null, command: 'echo hi' },
        {
          callerKind: 'embedded-agent',
          originSessionId: 'sess-42',
          isDesignatedOrchestrator: true,
          sandboxConfig: null,
          bashRules: null,
        },
        () => fakeResult,
      );

      expect(logs.calls).toHaveLength(1);
      const [context, message] = logs.calls[0]! as [Record<string, unknown>, string];
      expect(message).toBe('Executing caller-supplied command');
      expect(context).toEqual({
        callerKind: 'embedded-agent',
        originSessionId: 'sess-42',
        isDesignatedOrchestrator: true,
        sandboxConfig: null,
        bashRules: null,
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
      sandboxConfig: null,
      bashRules: null,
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
      sandboxConfig: null,
      bashRules: null,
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
            context: {
              callerKind: 'embedded-agent',
              originSessionId: 'sess-7',
              isDesignatedOrchestrator: false,
              sandboxConfig: null,
              bashRules: null,
            },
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

    it.each([
      ['a multi-line command', 'echo line-one\necho line-two'],
      ['a command that assigns and reads a variable', 'x=assigned; echo "x=$x"'],
    ])('hands %s to runAsUser as is, with no stdin of its own', async (_label, command) => {
      const opts = await captureElevatedOpts(command);

      expect(opts.command).toBe(command);
      expect(opts.stdin).toBeUndefined();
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
