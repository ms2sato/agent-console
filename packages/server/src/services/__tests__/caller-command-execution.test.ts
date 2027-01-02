import { describe, it, expect, spyOn, beforeEach, afterEach, afterAll } from 'bun:test';
import * as fs from 'fs';
import { homedir, userInfo } from 'node:os';
import {
  spawnCallerCommand,
  runCallerHookCommand,
  hookCallerContextFromOriginSession,
  assertBashPermissionAllowed,
  resolveAsrtWrapMaterials,
  BashPermissionDeniedError,
  BashPolicyUnresolvedError,
  SandboxPreparationError,
  type CallerCommandContext,
  type SpawnCallerCommandDeps,
} from '../caller-command-execution.js';
import type { RunAsUserOpts, RunAsUserResult, SpawnAsUserOpts, SpawnAsUserResult } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { rootLogger } from '../../lib/logger.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { getConfigDir } from '../../lib/config.js';
import { GitError } from '../../lib/git.js';
import { serverConfig, resolveAsrtCliPath } from '../../lib/server-config.js';
import { buildAsrtSandboxConfig, resolveSrtConfigScratchDirForUid } from '../embedded-agent-sandbox-runtime.js';
import { resolveSandboxConfigScratchDir, writeSandboxConfigFile } from '../../lib/sandbox-config-file.js';
import * as osUserLookup from '../os-user-lookup.js';
import type { OsUserInfo } from '../os-user-lookup.js';
import { SANDBOX_SHIM_SOURCE, SANDBOX_SHIM_START } from '@agent-console/shared';
import type { EmbeddedAgentSandboxResolution } from '@agent-console/shared';

/** The type of `lib/git.ts`'s exported `git` function, via a type-only module query (no runtime import needed). */
type GitFn = typeof import('../../lib/git.js').git;

/**
 * A `deps.gitImpl` test seam returning fixed `git rev-parse --git-common-dir`
 * / `--git-dir` / `--show-toplevel` responses, never spawning a real `git`
 * process -- Overlay 2's real-git resolution behavior is proven separately
 * by `check-asrt-docker-socket-and-git-protection.ts` (the smoke) and by
 * this file's dedicated "git-directory resolution" tests below, which
 * exercise `resolveSandboxGitDirs`'s shape through this same seam with
 * deliberately DIFFERENT common-dir/git-dir/toplevel fixture values.
 * `toplevel` defaults to `gitDir`'s own directory analogue only when the
 * caller omits it is NOT assumed here -- every call site either passes it
 * explicitly or uses {@link plainCloneGitImpl} / {@link linkedWorktreeGitImpl},
 * which both do.
 */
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

/**
 * The linked-worktree shape, parameterized by the REAL worktree top level
 * (which may differ from `cwd` -- the MAJOR-finding regression this helper
 * exists to let tests construct: a `cwd` below the worktree root).
 */
function linkedWorktreeGitImpl(opts: { gitCommonDir: string; gitDir: string; toplevel: string }): GitFn {
  return fakeGitImpl(opts);
}

/** Toggles `AUTH_MODE=multi-user` for the duration of `fn`, restoring the previous value afterward. */
function withMultiUser<T>(fn: () => Promise<T>): Promise<T> {
  const originalAuthMode = process.env.AUTH_MODE;
  process.env.AUTH_MODE = 'multi-user';
  return fn().finally(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });
}

const TEST_CONFIG_DIR = '/test/config';
const previousConfigHome = process.env.AGENT_CONSOLE_HOME;

// Set before each test because cleanupMemfs() deletes the variable.
beforeEach(() => {
  process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
});

afterAll(() => {
  if (previousConfigHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
  else process.env.AGENT_CONSOLE_HOME = previousConfigHome;
});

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

/**
 * Like {@link fakeSubprocessWithResolvedExit}, but `exited` is a DEFERRED
 * promise that only rejects once the test calls the returned
 * `rejectExited(error)` -- used by the "subprocess exited REJECTS" test
 * below, which pins that `spawnCallerCommand`'s
 * `result.subprocess.exited.finally(...)` cleanup
 * (`caller-command-execution.ts`) runs on a rejection just as it does on a
 * resolution, per `docs/design/embedded-agent-os-sandbox.md`.
 *
 * Deferring the rejection (rather than building an already-rejected
 * `Promise.reject(error)` up front, as an earlier revision did) is load-
 * bearing: it lets the test assert the config file is STILL present while
 * `exited` is genuinely pending, which an already-settled promise cannot
 * do -- by the time the test could check anything, the rejection (and
 * whatever `.finally()` callback it triggers) would already have happened,
 * so that version of the test could not distinguish "cleanup correctly
 * waits for the subprocess to end" from "cleanup runs eagerly right after
 * spawn, regardless of `exited`" (CodeRabbit review on PR #2354).
 *
 * `.finally()`'s own derived promise (not `exited` itself) is what's
 * actually unhandled here: production calls `.finally(cb)` on `exited` and
 * discards the promise `.finally()` returns, and that discarded promise
 * independently rejects with the same reason. No reference the TEST holds
 * to `exited` -- awaiting it, `.catch()`-ing it -- reaches that separate,
 * production-internal promise, so it is flagged as an unhandled rejection
 * (confirmed empirically: `bun:test` fails the test on it) regardless of
 * what the test does with `exited` on its own. The fix wraps this ONE
 * promise instance's `.finally` so every derived promise it ever produces
 * (including production's) is also quietly caught -- production's
 * observable behavior (the cleanup callback still runs before the subprocess
 * promise settles) is unchanged; only the bookkeeping of "does something,
 * somewhere, catch this derived promise" differs.
 */
function fakeSubprocessWithDeferredRejectedExit(): {
  subprocess: FakeSubprocess;
  rejectExited: (error: Error) => void;
} {
  let rejectFn!: (error: Error) => void;
  const exited = new Promise<number>((_resolve, reject) => {
    rejectFn = reject;
  });
  const originalFinally = exited.finally.bind(exited);
  (exited as unknown as { finally: typeof exited.finally }).finally = ((
    onFinally?: (() => void) | undefined | null,
  ) => {
    const derived = originalFinally(onFinally);
    derived.catch(() => {});
    return derived;
  }) as typeof exited.finally;
  return {
    subprocess: {
      exited,
      stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      stdout: new ReadableStream(),
      stderr: new ReadableStream(),
      kill: (() => {}) as FakeSubprocess['kill'],
    },
    rejectExited: (error: Error) => rejectFn(error),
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

  it("context.bashRules: 'unresolved' -> throws BashPolicyUnresolvedError, never invokes the spawn primitive", async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      throw new Error('spawnAsUserImpl must not be called when the Bash permission policy is unresolved');
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      bashRules: 'unresolved',
    };

    await expect(
      spawnCallerCommand({ username: null, command: 'echo hi' }, context, spawnAsUserImpl),
    ).rejects.toThrow(BashPolicyUnresolvedError);
    expect(spawnCalls).toHaveLength(0);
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

describe('assertBashPermissionAllowed (Issue #2376)', () => {
  it('bashRules: null -> does not throw', () => {
    expect(() => assertBashPermissionAllowed('echo hi', { bashRules: null })).not.toThrow();
  });

  it('bashRules: a real object with no matching deny/ask rule -> does not throw', () => {
    expect(() =>
      assertBashPermissionAllowed('echo hi', { bashRules: { deny: ['rm -rf /other'], ask: [], allow: [] } }),
    ).not.toThrow();
  });

  it('bashRules with a deny rule matching command -> throws BashPermissionDeniedError', () => {
    expect(() =>
      assertBashPermissionAllowed('rm -rf /tmp/x', { bashRules: { deny: ['rm -rf /tmp/x'], ask: [], allow: [] } }),
    ).toThrow(BashPermissionDeniedError);
  });

  it('bashRules with an EMPTY deny list but a matching ask rule -> still throws BashPermissionDeniedError (ask is treated identically to deny)', () => {
    expect(() =>
      assertBashPermissionAllowed('rm -rf /tmp/x', { bashRules: { deny: [], ask: ['rm -rf /tmp/x'], allow: [] } }),
    ).toThrow(BashPermissionDeniedError);
  });

  it("bashRules: 'unresolved' -> throws BashPolicyUnresolvedError", () => {
    expect(() => assertBashPermissionAllowed('echo hi', { bashRules: 'unresolved' })).toThrow(
      BashPolicyUnresolvedError,
    );
  });
});

describe('resolveAsrtWrapMaterials (Issue #2376)', () => {
  it("sandboxConfig null -> returns null without calling any resolution seam", async () => {
    const lookupOsUserCalls: string[] = [];
    const lookupOsUserImpl = async (username: string): Promise<OsUserInfo | null> => {
      lookupOsUserCalls.push(username);
      return { uid: 0, homeDir: '/should-never-be-used' };
    };
    let resolveAsrtCliPathCalls = 0;
    const resolveAsrtCliPathImpl = () => {
      resolveAsrtCliPathCalls += 1;
      return { path: '/should-never-be-used/cli.js', source: 'package' as const };
    };

    const materials = await resolveAsrtWrapMaterials(
      { username: null, cwd: '/some/worktree' },
      { sandboxConfig: null },
      { lookupOsUserImpl, resolveAsrtCliPathImpl },
    );

    expect(materials).toBeNull();
    expect(lookupOsUserCalls).toHaveLength(0);
    // A null `sandboxConfig` means there is nothing to prepare -- none of
    // the ASRT-wrap resolution steps run, including CLI path resolution.
    expect(resolveAsrtCliPathCalls).toBe(0);
  });

  it("sandboxConfig {status:'unresolved'} -> returns null", async () => {
    const materials = await resolveAsrtWrapMaterials(
      { username: null, cwd: '/some/worktree' },
      { sandboxConfig: { status: 'unresolved', reason: 'settings.json read failed' } },
    );
    expect(materials).toBeNull();
  });

  it('sandboxConfig resolved + enabled:false -> returns null', async () => {
    const materials = await resolveAsrtWrapMaterials(
      { username: null, cwd: '/some/worktree' },
      { sandboxConfig: resolvedSandboxConfig({ enabled: false }) },
    );
    expect(materials).toBeNull();
  });

  it('sandboxConfig resolved + enabled:true, every resolution step succeeds -> returns the materials object', async () => {
    const sandboxConfig = resolvedSandboxConfig({ enabled: true });

    const materials = await resolveAsrtWrapMaterials(
      { username: null, cwd: '/some/worktree' },
      { sandboxConfig },
      { gitImpl: plainCloneGitImpl('/some/worktree') },
    );

    expect(materials).not.toBeNull();
    expect(materials!.asrtBunPath).toBe(serverConfig.ASRT_BUN_PATH);
    expect(materials!.asrtCliPath).toBe(resolveAsrtCliPath().path);
    const expectedConfig = buildAsrtSandboxConfig(sandboxConfig.config, {
      homeDir: homedir(),
      gitCommonDir: '/some/worktree/.git',
      gitDir: '/some/worktree/.git',
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [
        resolveSandboxConfigScratchDir(),
        resolveSrtConfigScratchDirForUid(process.getuid?.() ?? process.pid),
      ],
    });
    expect(materials!.asrtConfig).toEqual(expectedConfig);
  });

  it(
    'sandboxConfig resolved + enabled:true, an injected resolution dep throws -> rejects with the ' +
      'fixed-message SandboxPreparationError, and the rejection message does NOT contain the raw ' +
      'injected error text',
    async () => {
      const rawFailureText =
        "Cannot find package '@anthropic-ai/sandbox-runtime' imported from <dist dir> (simulated bundled-production failure, SECRET_MARKER_1234)";
      const resolveAsrtCliPathThatThrows = () => {
        throw new Error(rawFailureText);
      };
      const sandboxConfig = resolvedSandboxConfig({ enabled: true });

      let caught: unknown;
      try {
        await resolveAsrtWrapMaterials(
          { username: null, cwd: '/some/worktree' },
          { sandboxConfig },
          { resolveAsrtCliPathImpl: resolveAsrtCliPathThatThrows, gitImpl: plainCloneGitImpl('/some/worktree') },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SandboxPreparationError);
      const message = (caught as Error).message;
      expect(message).toBe(
        "This agent's OS-level sandbox could not be prepared; refusing to run this command.",
      );
      expect(message).not.toContain('SECRET_MARKER_1234');
      expect(message).not.toContain('@anthropic-ai/sandbox-runtime');
    },
  );
});

describe('spawnCallerCommand: ASRT sandbox wrap (Issue #2353)', () => {
  beforeEach(() => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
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
      { gitImpl: plainCloneGitImpl('/some/worktree') },
    );

    expect(spawnCalls).toHaveLength(1);
    const wrappedCommand = spawnCalls[0]!.command;
    expect(wrappedCommand).toContain('--settings');
    expect(wrappedCommand).toContain(' -c ');
    expect(wrappedCommand).toContain("'echo hi'");

    const configFilePath = extractSettingsPath(wrappedCommand);
    expect(configFilePath.startsWith(`${TEST_CONFIG_DIR}/sandbox-configs/`)).toBe(true);
    // Started in `/` with the session bun flags; the command's directory is the shim's argument.
    expect(spawnCalls[0]!.cwd).toBe('/');
    expect(wrappedCommand).toStartWith(
      `exec '${serverConfig.ASRT_BUN_PATH}' '--config=/dev/null' '--no-env-file' '--no-install' ` +
        `'-e' '${SANDBOX_SHIM_SOURCE}' '${SANDBOX_SHIM_START}' '/some/worktree' '`,
    );
    expect(wrappedCommand).not.toContain('cd ');
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    // username is null (no elevation ever engages) -- the home-directory
    // AND uid anchors are this process's OWN identity, matching the
    // non-elevated branch of resolveSandboxIdentity; see the dedicated
    // "home directory resolution" describe block below for the elevated
    // case.
    const expectedConfig = buildAsrtSandboxConfig(sandboxConfig.config, {
      homeDir: homedir(),
      gitCommonDir: '/some/worktree/.git',
      gitDir: '/some/worktree/.git',
      // Plain clone, cwd IS the top level -- no redirect file.
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [
        resolveSandboxConfigScratchDir(),
        resolveSrtConfigScratchDirForUid(process.getuid?.() ?? process.pid),
      ],
    });
    expect(written).toEqual(expectedConfig);
    // Finding 3 (Overlay 4, widened by Major 2): directly, not merely via
    // the `expectedConfig` round trip above -- the written config's own
    // denyWrite must name BOTH the FIXED gateway scratch directory this
    // very call's file lives under, AND PR E's own known root for this
    // (non-elevated) uid.
    expect(written.filesystem.denyWrite).toContain(resolveSandboxConfigScratchDir());
    expect(written.filesystem.denyWrite).toContain(
      resolveSrtConfigScratchDirForUid(process.getuid?.() ?? process.pid),
    );
    expect(configFilePath.startsWith(`${resolveSandboxConfigScratchDir()}/`)).toBe(true);

    // The cleanup is attached to the returned subprocess's `exited` promise
    // via `.finally()`, not run synchronously -- wait for that microtask to
    // settle before asserting the file is gone.
    await result.subprocess.exited;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fs.existsSync(configFilePath)).toBe(false);
  });

  it(
    'sandboxConfig resolved + enabled:true, subprocess exited REJECTS -> config file is still deleted ' +
      '(Issue #2353 design doc: finally covers failure too)',
    async () => {
      const spawnCalls: SpawnAsUserOpts[] = [];
      const { subprocess, rejectExited } = fakeSubprocessWithDeferredRejectedExit();
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        return toSpawnAsUserResult({
          subprocess,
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
        { gitImpl: plainCloneGitImpl('/some/worktree') },
      );

      expect(spawnCalls).toHaveLength(1);
      const configFilePath = extractSettingsPath(spawnCalls[0]!.command);
      expect(fs.existsSync(configFilePath)).toBe(true);

      // `exited` is still genuinely pending here -- nothing has rejected it
      // yet. Flushing a microtask tick and re-checking proves cleanup is
      // gated on `exited` settling rather than firing eagerly right after
      // spawn (the gap CodeRabbit's review flagged in an earlier revision,
      // where `exited` was already-rejected and this distinction could not
      // be observed).
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fs.existsSync(configFilePath)).toBe(true);

      // Now trigger the rejection. `.finally()` runs on a REJECTING `exited`
      // exactly as it does on a resolving one -- await it through a
      // `.catch()` so the rejection itself doesn't propagate into this test,
      // then flush the same microtask the resolved-exit test above waits for.
      rejectExited(new Error('child process crashed'));
      await result.subprocess.exited.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fs.existsSync(configFilePath)).toBe(false);
    },
  );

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
    expect(fs.existsSync(`${TEST_CONFIG_DIR}/sandbox-configs`)).toBe(false);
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
    expect(fs.existsSync(`${TEST_CONFIG_DIR}/sandbox-configs`)).toBe(false);
  });

  it(
    'resolveAsrtCliPath throws (e.g. ASRT_CLI_PATH absent in a bundled production ' +
      'deploy, Issue #2353 follow-up) -> rejects with the fixed-message ' +
      'SandboxPreparationError (Issue #2376: the raw resolver failure never ' +
      'reaches the caller), never calls spawnAsUserImpl (fail-closed, not ' +
      'fail-open), and leaves NO config file on disk',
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
      const deps: SpawnCallerCommandDeps = {
        resolveAsrtCliPathImpl: resolveAsrtCliPathThatThrows,
        gitImpl: plainCloneGitImpl('/some/worktree'),
      };

      await expect(
        spawnCallerCommand(
          { username: null, command: 'echo hi', cwd: '/some/worktree' },
          context,
          spawnAsUserImpl,
          deps,
        ),
      ).rejects.toThrow(SandboxPreparationError);

      // The command genuinely never ran -- this is the assertion that
      // distinguishes fail-closed from fail-open. A fail-open bug would
      // still call spawnAsUserImpl (with the unwrapped, unsandboxed
      // command); this asserts it is never called at all.
      expect(spawnCalls).toHaveLength(0);

      // Fixed (Issue #2353 CodeRabbit review, caller-command-execution.ts:219):
      // `resolveAsrtCliPathImpl()` now runs BEFORE `writeSandboxConfigFile`,
      // so a throw here leaves NO file behind at all -- the
      // `sandbox-configs` directory is never even created. This replaces
      // this test's previous "known residue" expectation (one file left on
      // disk), which was true before this reordering fix.
      expect(fs.existsSync(`${TEST_CONFIG_DIR}/sandbox-configs`)).toBe(false);
    },
  );

  it(
    'writeSandboxConfigFile throws (e.g. a disk write failure, CodeRabbit MINOR follow-up to ' +
      'Issue #2356) -> rejects with the fixed-message SandboxPreparationError, never a raw ' +
      'Error, and never calls spawnAsUserImpl',
    async () => {
      const spawnCalls: SpawnAsUserOpts[] = [];
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        throw new Error('spawnAsUserImpl must not be called when writeSandboxConfigFile throws');
      };
      const writeSandboxConfigFileThatThrows = (): Promise<string> => {
        throw new Error('simulated disk write failure, SECRET_MARKER_1234');
      };
      const context: CallerCommandContext = {
        ...TEST_CONTEXT,
        sandboxConfig: resolvedSandboxConfig({ enabled: true }),
      };
      const deps: SpawnCallerCommandDeps = {
        writeSandboxConfigFileImpl: writeSandboxConfigFileThatThrows,
        gitImpl: plainCloneGitImpl('/some/worktree'),
      };

      let caught: unknown;
      try {
        await spawnCallerCommand(
          { username: null, command: 'echo hi', cwd: '/some/worktree' },
          context,
          spawnAsUserImpl,
          deps,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SandboxPreparationError);
      expect((caught as Error).message).not.toContain('SECRET_MARKER_1234');
      expect(spawnCalls).toHaveLength(0);
    },
  );

  it('spawnAsUserImpl throws after the config file is already written -> deletes the file before rethrowing (Issue #2353 CodeRabbit review)', async () => {
    const spawnAsUserImpl = (): SpawnAsUserResult => {
      throw new Error('spawnAsUserImpl boom');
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
        { gitImpl: plainCloneGitImpl('/some/worktree') },
      ),
    ).rejects.toThrow('spawnAsUserImpl boom');

    // Unlike the resolveAsrtCliPath-throws case above, the config file WAS
    // written (both path resolutions succeeded) before spawnAsUserImpl
    // threw -- the fix is the inner try/catch deleting it before
    // rethrowing, rather than leaking it until the process restarts.
    const sandboxConfigsDir = `${TEST_CONFIG_DIR}/sandbox-configs`;
    const filesAfter = fs.existsSync(sandboxConfigsDir) ? fs.readdirSync(sandboxConfigsDir) : [];
    expect(filesAfter).toHaveLength(0);
  });

  it('shell-escapes ASRT_BUN_PATH and the resolved CLI path in the wrapped command (Issue #2353 CodeRabbit review)', async () => {
    const originalAsrtBunPath = serverConfig.ASRT_BUN_PATH;
    (serverConfig as { ASRT_BUN_PATH: string }).ASRT_BUN_PATH = '/weird path/with space/bun';
    try {
      const spawnCalls: SpawnAsUserOpts[] = [];
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        return toSpawnAsUserResult({
          subprocess: fakeSubprocessWithResolvedExit(),
          stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
        });
      };
      const resolveAsrtCliPathWithSpace = () => ({
        path: "/weird path/with 'quote'/dist/cli.js",
        source: 'env' as const,
      });
      const context: CallerCommandContext = {
        ...TEST_CONTEXT,
        sandboxConfig: resolvedSandboxConfig({ enabled: true }),
      };

      await spawnCallerCommand(
        { username: null, command: 'echo hi', cwd: '/some/worktree' },
        context,
        spawnAsUserImpl,
        { resolveAsrtCliPathImpl: resolveAsrtCliPathWithSpace, gitImpl: plainCloneGitImpl('/some/worktree') },
      );

      expect(spawnCalls).toHaveLength(1);
      const wrappedCommand = spawnCalls[0]!.command;
      // Both paths must be shell-quoted so the embedded space (and, for the
      // CLI path, the embedded single quote) do not split the command or
      // run extra shell text -- shellEscape's own quoting convention
      // (single-quote the whole value, '\'' for an embedded quote).
      expect(wrappedCommand).toContain("exec '/weird path/with space/bun'");
      expect(wrappedCommand).toContain("'/weird path/with '\\''quote'\\''/dist/cli.js'");
    } finally {
      (serverConfig as { ASRT_BUN_PATH: string }).ASRT_BUN_PATH = originalAsrtBunPath;
    }
  });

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
    expect(fs.existsSync(`${TEST_CONFIG_DIR}/sandbox-configs`)).toBe(false);
  });
});

describe('spawnCallerCommand: beforeSpawn', () => {
  const sandboxConfigsDir = `${TEST_CONFIG_DIR}/sandbox-configs`;
  const configFiles = (): string[] => fs.readdirSync(sandboxConfigsDir) as string[];

  beforeEach(() => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
  });

  afterEach(() => {
    cleanupMemfs();
  });

  const paths = [
    { name: 'plain, direct user', sandboxed: false, elevated: false },
    { name: 'sandboxed, direct user', sandboxed: true, elevated: false },
    { name: 'plain, elevated user', sandboxed: false, elevated: true },
    { name: 'sandboxed, elevated user', sandboxed: true, elevated: true },
  ];

  /** Runs the gateway on one path, recording the order of the config write, `beforeSpawn` and the spawn. */
  async function run(
    path: (typeof paths)[number],
    beforeSpawn: ((events: string[]) => void) | undefined,
  ): Promise<{ events: string[]; error: unknown }> {
    const events: string[] = [];
    const spawnAsUserImpl = (): SpawnAsUserResult => {
      events.push('spawn');
      return toSpawnAsUserResult({
        subprocess: fakeSubprocess(),
        stdin: { write: () => 0, end: () => 0, flush: () => 0 },
      });
    };
    const invoke = () =>
      spawnCallerCommand(
        { username: path.elevated ? 'alice-multiuser-test' : null, command: 'echo hi', cwd: '/some/worktree' },
        { ...TEST_CONTEXT, sandboxConfig: path.sandboxed ? resolvedSandboxConfig({ enabled: true }) : null },
        spawnAsUserImpl,
        {
          gitImpl: plainCloneGitImpl('/some/worktree'),
          lookupOsUserImpl: async () => ({ uid: 4242, homeDir: '/home/alice-multiuser-test' }),
          writeSandboxConfigFileImpl: async (config) => {
            const filePath = await writeSandboxConfigFile(config);
            events.push('config-written');
            return filePath;
          },
          ...(beforeSpawn ? { beforeSpawn: () => beforeSpawn(events) } : {}),
        },
      );
    let error: unknown;
    try {
      await (path.elevated ? withMultiUser(invoke) : invoke());
    } catch (caught) {
      error = caught;
    }
    return { events, error };
  }

  for (const path of paths) {
    const prepared = path.sandboxed ? ['config-written'] : [];

    // Catches: the call removed or skipped on this path, its error wrapped or
    // swallowed, and a refused command leaving its sandbox config file behind.
    it(`${path.name}: a throw stops the spawn, reaches the caller as is and leaves no config file`, async () => {
      const refusal = new Error('refused');
      let filesAtRefusal: string[] = [];

      const { events, error } = await run(path, (log) => {
        log.push('beforeSpawn');
        if (path.sandboxed) filesAtRefusal = configFiles();
        throw refusal;
      });

      expect(error).toBe(refusal);
      expect(events).toEqual([...prepared, 'beforeSpawn']);
      expect(filesAtRefusal).toHaveLength(path.sandboxed ? 1 : 0);
      if (path.sandboxed) expect(configFiles()).toHaveLength(0);
    });

    // Catches: the call moved ahead of the preparation, or an await added
    // between it and the spawn (the queued microtask would run first).
    it(`${path.name}: is called after the preparation, with nothing awaited before the spawn`, async () => {
      const { events, error } = await run(path, (log) => {
        log.push('beforeSpawn');
        queueMicrotask(() => log.push('microtask'));
      });

      expect(error).toBeUndefined();
      expect(events).toEqual([...prepared, 'beforeSpawn', 'spawn', 'microtask']);
    });

    // Catches: the gateway requiring `beforeSpawn` in order to spawn.
    it(`${path.name}: spawns as before when not given`, async () => {
      const { events, error } = await run(path, undefined);

      expect(error).toBeUndefined();
      expect(events).toEqual([...prepared, 'spawn']);
    });
  }
});

describe('spawnCallerCommand: ASRT Overlay 3 home-directory resolution (Issue #2353 CodeRabbit review)', () => {
  beforeEach(() => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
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

  it('same-user (no elevation) -> resolves to THIS process\'s real os.homedir(), pinned explicitly, without calling lookupOsUserFn', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return toSpawnAsUserResult({
        subprocess: fakeSubprocessWithResolvedExit(),
        stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      });
    };
    const lookupOsUserCalls: string[] = [];
    const lookupOsUserImpl = async (username: string): Promise<OsUserInfo | null> => {
      lookupOsUserCalls.push(username);
      return { uid: 0, homeDir: '/should-never-be-used' };
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: resolvedSandboxConfig({ enabled: true }),
    };

    await spawnCallerCommand(
      { username: null, command: 'echo hi', cwd: '/some/worktree' },
      context,
      spawnAsUserImpl,
      { gitImpl: plainCloneGitImpl('/some/worktree'), lookupOsUserImpl },
    );

    expect(lookupOsUserCalls).toHaveLength(0);
    const configFilePath = extractSettingsPath(spawnCalls[0]!.command);
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    expect(written.filesystem.denyRead).toContain(`${homedir()}/.claude.json`);
    expect(written.filesystem.denyRead).toContain(`${homedir()}/.ssh`);
  });

  it('elevated + successful lookupOsUser -> resolves to the TARGET user\'s home, not the server\'s own', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return toSpawnAsUserResult({
        subprocess: fakeSubprocessWithResolvedExit(),
        stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      });
    };
    const targetHomeDir = '/home/alice-multiuser-test';
    const lookupOsUserImpl = async (username: string): Promise<OsUserInfo | null> => {
      expect(username).toBe('alice-multiuser-test');
      return { uid: 4242, homeDir: targetHomeDir };
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: resolvedSandboxConfig({ enabled: true }),
    };

    // Read the written config file INSIDE the withMultiUser callback,
    // immediately after spawnCallerCommand resolves -- withMultiUser's own
    // async wrapping adds enough extra microtask ticks that, read from
    // outside it, the `.finally()`-scheduled cleanup (attached to the
    // already-resolved `subprocess.exited`) can run first and delete the
    // file before this test ever reads it.
    const written = await withMultiUser(async () => {
      await spawnCallerCommand(
        { username: 'alice-multiuser-test', command: 'echo hi', cwd: '/some/worktree' },
        context,
        spawnAsUserImpl,
        { gitImpl: plainCloneGitImpl('/some/worktree'), lookupOsUserImpl },
      );
      const configFilePath = extractSettingsPath(spawnCalls[0]!.command);
      return JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    });

    expect(written.filesystem.denyRead).toContain(`${targetHomeDir}/.claude.json`);
    expect(written.filesystem.denyRead).toContain(`${targetHomeDir}/.ssh`);
    // The bug this fixes: it must NOT be the gateway/server process's own
    // home (what `os.homedir()` would have returned on the elevated branch
    // before this fix).
    expect(written.filesystem.denyRead).not.toContain(`${homedir()}/.claude.json`);
    expect(written.filesystem.denyRead).not.toContain(`${homedir()}/.ssh`);
    // Major 2: the SAME `lookupOsUserFn` result's `uid` (4242, the TARGET
    // user's, not the gateway's own) resolves PR E's own known scratch
    // root for this call -- never a second lookup.
    expect(written.filesystem.denyWrite).toContain(resolveSrtConfigScratchDirForUid(4242));
  });

  it('elevated + lookupOsUser returns null -> rejects with the fixed-message SandboxPreparationError (Issue #2376), never calls spawnAsUserImpl, writes no config file', async () => {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      throw new Error('spawnAsUserImpl must not be called when the home directory cannot be resolved');
    };
    const lookupOsUserImpl = async (): Promise<OsUserInfo | null> => null;
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: resolvedSandboxConfig({ enabled: true }),
    };

    await withMultiUser(async () => {
      await expect(
        spawnCallerCommand(
          { username: 'alice-multiuser-test', command: 'echo hi', cwd: '/some/worktree' },
          context,
          spawnAsUserImpl,
          { gitImpl: plainCloneGitImpl('/some/worktree'), lookupOsUserImpl },
        ),
      ).rejects.toThrow(SandboxPreparationError);

      // Check the root the code under test uses, while AUTH_MODE is still 'multi-user'.
      expect(fs.existsSync(`${getConfigDir()}/sandbox-configs`)).toBe(false);
    });

    expect(spawnCalls).toHaveLength(0);
  });
});

describe('spawnCallerCommand: ASRT Overlay 2 git-directory resolution (Issue #2353 CodeRabbit review)', () => {
  beforeEach(() => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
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

  interface WrittenSandboxConfig {
    filesystem: { denyRead: string[]; denyWrite: string[] };
  }

  async function runWithGitDirs(
    dirs: { gitCommonDir: string; gitDir: string; toplevel?: string },
    cwd = '/some/worktree',
  ): Promise<WrittenSandboxConfig> {
    const spawnCalls: SpawnAsUserOpts[] = [];
    const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
      spawnCalls.push(opts);
      return toSpawnAsUserResult({
        subprocess: fakeSubprocessWithResolvedExit(),
        stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
      });
    };
    const context: CallerCommandContext = {
      ...TEST_CONTEXT,
      sandboxConfig: resolvedSandboxConfig({ enabled: true }),
    };
    await spawnCallerCommand(
      { username: null, command: 'echo hi', cwd },
      context,
      spawnAsUserImpl,
      // `toplevel` defaults to `cwd` itself -- every pre-existing test here
      // constructs a fixture where `cwd` IS the worktree's own top level
      // (the common case, and the one the MAJOR-finding bug happened to
      // produce the SAME answer for by coincidence). The dedicated
      // "redirect-file anchor" describe block below is what exercises
      // `cwd` and `toplevel` genuinely DIFFERING.
      { gitImpl: fakeGitImpl({ toplevel: cwd, ...dirs }) },
    );
    const configFilePath = extractSettingsPath(spawnCalls[0]!.command);
    return JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
  }

  it('plain clone (gitCommonDir === gitDir === <cwd>/.git) -> denies the common-dir hooks/config/config.worktree, never the whole <cwd>/.git directory', async () => {
    const written = await runWithGitDirs({
      gitCommonDir: '/some/worktree/.git',
      gitDir: '/some/worktree/.git',
    });
    expect(written.filesystem.denyWrite).toContain('/some/worktree/.git/hooks');
    expect(written.filesystem.denyWrite).toContain('/some/worktree/.git/config');
    expect(written.filesystem.denyWrite).toContain('/some/worktree/.git/config.worktree');
    // Denying the whole directory would block every legitimate write under
    // it (git's own objects/refs/index) -- must never appear as its own
    // entry for a plain clone.
    expect(written.filesystem.denyWrite).not.toContain('/some/worktree/.git');
  });

  it('linked worktree (gitDir differs from <cwd>/.git) -> denies the MAIN repo\'s shared hooks/config, the per-worktree config.worktree, AND the <cwd>/.git pointer file', async () => {
    const written = await runWithGitDirs({
      gitCommonDir: '/some/main-repo/.git',
      gitDir: '/some/main-repo/.git/worktrees/fixture-worktree',
    });
    expect(written.filesystem.denyWrite).toContain('/some/main-repo/.git/hooks');
    expect(written.filesystem.denyWrite).toContain('/some/main-repo/.git/config');
    expect(written.filesystem.denyWrite).toContain('/some/main-repo/.git/worktrees/fixture-worktree/config.worktree');
    // The worktree-pointer FILE itself must also be denied -- rewriting it
    // to repoint `gitdir:` elsewhere would redirect which hooks/config
    // apply, bypassing the three denies above entirely.
    expect(written.filesystem.denyWrite).toContain('/some/worktree/.git');
    // The literal (non-existent, for a linked worktree) <cwd>/.git/hooks
    // and <cwd>/.git/config paths a pre-fix revision of this overlay
    // computed must NOT appear.
    expect(written.filesystem.denyWrite).not.toContain('/some/worktree/.git/hooks');
    expect(written.filesystem.denyWrite).not.toContain('/some/worktree/.git/config');
  });

  it(
    'gitImpl throws a confirmed "not a git repository" GitError (cwd is not inside any git working ' +
      'tree at all) -> falls back to the synthetic <cwd>/.git for BOTH anchors, SUCCEEDS, and ' +
      'spawnAsUserImpl IS called (nothing to protect)',
    async () => {
      const spawnCalls: SpawnAsUserOpts[] = [];
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        return toSpawnAsUserResult({
          subprocess: fakeSubprocessWithResolvedExit(),
          stdin: { write: () => 0, end: () => {}, flush: () => 0 } as unknown as FakeFileSink,
        });
      };
      // Realistic shape git actually produces for a cwd with no repository
      // at all, matching the fixture other tests in this codebase use for
      // this exact message (worktree-service.test.ts, worktree-removal.test.ts).
      const notAGitRepositoryGitImpl = (async () => {
        throw new GitError(
          'git rev-parse failed: fatal: not a git repository (or any of the parent directories): .git',
          128,
          'fatal: not a git repository (or any of the parent directories): .git',
        );
      }) as GitFn;
      const sandboxConfig = resolvedSandboxConfig({ enabled: true });
      const context: CallerCommandContext = {
        ...TEST_CONTEXT,
        sandboxConfig,
      };

      const result = await spawnCallerCommand(
        { username: null, command: 'echo hi', cwd: '/some/worktree' },
        context,
        spawnAsUserImpl,
        { gitImpl: notAGitRepositoryGitImpl },
      );

      // The command actually runs -- a cwd that is not a git repository at
      // all has nothing for Overlay 2 to protect, so this must not be
      // mistaken for a fail-closed case (contrast with the dubious-ownership
      // test immediately below, which must reject instead).
      expect(spawnCalls).toHaveLength(1);
      const configFilePath = extractSettingsPath(spawnCalls[0]!.command);
      const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
      // Both anchors fall back to the same synthetic `<cwd>/.git` -- the
      // identical shape `buildAsrtSandboxConfig` produces for a plain clone
      // (gitCommonDir === gitDir), so no git-specific overlay protection
      // beyond the generic synthetic path is added.
      const expectedConfig = buildAsrtSandboxConfig(sandboxConfig.config, {
        homeDir: homedir(),
        gitCommonDir: '/some/worktree/.git',
        gitDir: '/some/worktree/.git',
        // "Not a git repository" -- synthetic fallback, no redirect file.
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [
          resolveSandboxConfigScratchDir(),
          resolveSrtConfigScratchDirForUid(process.getuid?.() ?? process.pid),
        ],
      });
      expect(written).toEqual(expectedConfig);

      await result.subprocess.exited;
    },
  );

  it(
    'gitImpl throws a non-"not a git repository" GitError (e.g. dubious ownership under a real ' +
      'cross-user run) -> rejects (fail-closed), never calls spawnAsUserImpl, writes no config file ' +
      '(CodeRabbit review, linked-worktree smoke extension)',
    async () => {
      // `resolveSandboxGitDirs`'s catch block distinguishes exactly two cases:
      // the confirmed "not a git repository" shape (synthetic `<cwd>/.git`
      // fallback -- nothing to protect) and every other git failure. A
      // "dubious ownership" rejection -- git's real refusal shape when a
      // repository's uid differs from the running user's, exactly what a
      // cross-user `run_process`/elevated call can hit -- must NOT be
      // mistaken for the first case: silently wrapping without the git
      // overlay here would drop `.git` protection. It must propagate and
      // make `spawnCallerCommand` reject before `spawnAsUserImpl` is ever
      // called -- fail-closed, never fail-open, same shape as this file's
      // `resolveAsrtCliPath`-throws and Overlay-3 `lookupOsUser`-returns-null
      // tests above.
      const spawnCalls: SpawnAsUserOpts[] = [];
      const spawnAsUserImpl = (opts: SpawnAsUserOpts) => {
        spawnCalls.push(opts);
        throw new Error('spawnAsUserImpl must not be called when git-directory resolution fails closed');
      };
      const dubiousOwnershipGitImpl = (async () => {
        throw new GitError(
          "git rev-parse failed: fatal: detected dubious ownership in repository at '/some/worktree'",
          128,
          "fatal: detected dubious ownership in repository at '/some/worktree'",
        );
      }) as GitFn;
      const context: CallerCommandContext = {
        ...TEST_CONTEXT,
        sandboxConfig: resolvedSandboxConfig({ enabled: true }),
      };

      await expect(
        spawnCallerCommand(
          { username: null, command: 'echo hi', cwd: '/some/worktree' },
          context,
          spawnAsUserImpl,
          { gitImpl: dubiousOwnershipGitImpl },
        ),
      ).rejects.toThrow(SandboxPreparationError);

      expect(spawnCalls).toHaveLength(0);
      expect(fs.existsSync(`${TEST_CONFIG_DIR}/sandbox-configs`)).toBe(false);
    },
  );

  describe('redirect-file anchor: resolved from the real worktree TOP LEVEL, never from `cwd` directly (CodeRabbit MAJOR, PR #2364)', () => {
    it('cwd below a linked worktree root -> gitRedirectFile is <toplevel>/.git, NOT <cwd>/.git', async () => {
      // `run_process` lets the caller choose ANY cwd for the spawned
      // command, including a subdirectory of a linked worktree. The real
      // `gitdir:` redirect file always lives at `<worktree-root>/.git` --
      // deriving it from `cwd` directly (the pre-fix bug) names a path
      // that does not exist for this cwd, leaving the real file
      // unprotected.
      const cwd = '/some/worktree/subdir';
      const toplevel = '/some/worktree';
      const written = await runWithGitDirs(
        {
          gitCommonDir: '/some/main-repo/.git',
          gitDir: '/some/main-repo/.git/worktrees/fixture-worktree',
          toplevel,
        },
        cwd,
      );
      expect(written.filesystem.denyWrite).toContain(`${toplevel}/.git`);
      // The wrong, cwd-anchored path the pre-fix bug would have denied
      // instead -- must NOT appear.
      expect(written.filesystem.denyWrite).not.toContain(`${cwd}/.git`);
    });

    it('cwd below a PLAIN clone root (no linked worktree) -> gitRedirectFile is null, anchored on the real top level, not accidentally null via the wrong cwd-relative path', async () => {
      // Distinct fixture from the subdirectory-of-plain-clone case already
      // covered above (`runWithGitDirs`'s default `toplevel = cwd`): here
      // `<cwd>/.git` and `<toplevel>/.git` are DELIBERATELY different
      // strings, so a test that happened to pass under the old bug by
      // coincidence (cwd-relative path also evaluating to null) cannot
      // pass by coincidence here too.
      const cwd = '/some/worktree/subdir';
      const toplevel = '/some/worktree';
      const written = await runWithGitDirs(
        {
          gitCommonDir: `${toplevel}/.git`,
          gitDir: `${toplevel}/.git`,
          toplevel,
        },
        cwd,
      );
      expect(written.filesystem.denyWrite).not.toContain(`${toplevel}/.git`);
      expect(written.filesystem.denyWrite).not.toContain(`${cwd}/.git`);
    });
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
          callerVerified: false,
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
        callerVerified: false,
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

describe('hookCallerContextFromOriginSession (Issue #2356)', () => {
  const WORKTREE_PATH = '/test/hook-worktree-path';

  beforeEach(() => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
  });

  afterEach(() => {
    cleanupMemfs();
  });

  it('carries the known origin session id, and the conservative callerKind/isDesignatedOrchestrator placeholders', async () => {
    const context = await hookCallerContextFromOriginSession('parent-session-1', undefined, WORKTREE_PATH);
    expect(context.callerKind).toBe('terminal-agent');
    expect(context.originSessionId).toBe('parent-session-1');
    expect(context.isDesignatedOrchestrator).toBe(false);
  });

  it('originSessionId: null resolves sandboxConfig/bashRules identically to a known origin session (attribution does not change the resolution)', async () => {
    const withSession = await hookCallerContextFromOriginSession('parent-session-1', undefined, WORKTREE_PATH);
    const withoutSession = await hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH);

    expect(withSession.sandboxConfig).toEqual(withoutSession.sandboxConfig);
    expect(withSession.bashRules).toEqual(withoutSession.bashRules);
  });

  it('absent settings everywhere -> resolves successfully to empty bashRules (positive control, not unresolved)', async () => {
    const context = await hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH);
    expect(context.sandboxConfig).toEqual({
      status: 'resolved',
      config: {
        enabled: false,
        filesystem: {
          denyRead: [],
          allowRead: [],
          allowWrite: [],
          // Every candidate settings path, although none of the files exist.
          denyWrite: [
            '/etc/claude-code/managed-settings.json',
            '/etc/claude-code/managed-settings.d',
            `${WORKTREE_PATH}/.claude/settings.local.json`,
            `${WORKTREE_PATH}/.claude/settings.json`,
            expect.stringMatching(/\/\.claude\/settings\.json$/),
          ],
        },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      },
    });
    expect(context.bashRules).toEqual({ deny: [], allow: [], ask: [] });
  });

  it('a deny rule in the worktree settings.json resolves into bashRules.deny', async () => {
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      [`${WORKTREE_PATH}/.claude/settings.json`]: JSON.stringify({
        permissions: { deny: ['Bash(rm -rf /tmp/x)'] },
      }),
    });

    const context = await hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH);

    expect(context.bashRules).toEqual({ deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    expect(context.sandboxConfig).toEqual({
      status: 'resolved',
      config: expect.objectContaining({ bashRules: { deny: ['rm -rf /tmp/x'], ask: [], allow: [] } }),
    });
  });

  // A directory (not a file) at the managed-settings path makes the
  // underlying read throw EISDIR -- NOT ENOENT -- so
  // `resolveEmbeddedAgentSandboxConfig` genuinely rejects, independent of
  // elevation (this is the non-elevated branch's own throw shape; see
  // `embedded-agent-sandbox-config.test.ts`'s identical EISDIR case).
  it('a resolver failure resolves sandboxConfig to {status: "unresolved"} and bashRules to "unresolved"', async () => {
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      '/etc/claude-code/managed-settings.json': null,
    });

    const context = await hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH);

    expect(context.bashRules).toBe('unresolved');
    expect(context.sandboxConfig).toEqual({
      status: 'unresolved',
      reason: expect.any(String),
      findings: [expect.objectContaining({ class: 'blocks' })],
    });
  });

  // CodeRabbit follow-up (Issue #2356): `resolveEmbeddedAgentSandboxConfig`'s
  // home-dir resolution awaits `lookupOsUser`, which used to await its
  // spawned `id`/`getent`/`dscl` subprocess unconditionally. A stuck account
  // backend hung this whole function forever -- on the pause path
  // specifically, `SessionManager.pauseSession` has already stopped the
  // worker before this await runs, so the hang blocked persistence and
  // removal from memory indefinitely. This test drives the REAL, now-bounded
  // `lookupOsUser` (not a thrown-error stub) through the `lookupOsUserFn`
  // test seam this function exposes, substituting only the spawned
  // subprocess (a real, never-exiting `sleep`, ignoring the real
  // `id`/`getent`/`dscl` argv) -- the timeout path, not a thrown error, is
  // what reaches `sandboxConfig: 'unresolved'` here.
  it(
    'a lookup subprocess that never exits -> sandboxConfig resolves to "unresolved" via the TIMEOUT ' +
      'path (not a thrown error), the same refusal shape as any other resolver failure',
    async () => {
      const neverExitingSpawn = ((_args: string[], _opts?: unknown) =>
        Bun.spawn(['sleep', '100'], { stdout: 'pipe', stderr: 'ignore' })) as typeof Bun.spawn;

      const context = await hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH, {
        lookupOsUserFn: (username) => osUserLookup.lookupOsUser(username, { timeoutMs: 100, spawnImpl: neverExitingSpawn }),
      });

      expect(context.bashRules).toBe('unresolved');
      expect(context.sandboxConfig).toEqual({
        status: 'unresolved',
        reason: expect.any(String),
        findings: [expect.objectContaining({ class: 'blocks' })],
      });
    },
    10_000,
  );

  describe('identity: effective spawn username, not requestUsername unconditionally (CodeRabbit MAJOR, Issue #2356 follow-up)', () => {
    let originalAuthMode: string | undefined;

    beforeEach(() => {
      originalAuthMode = process.env.AUTH_MODE;
      delete process.env.AUTH_MODE;
    });

    afterEach(() => {
      if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = originalAuthMode;
    });

    it(
      'single-user mode, requestUsername set to a non-server user -> settings resolve for the ' +
        "SERVER user's OS account, never for requestUsername (the fix: requestUsername is only " +
        'used when shouldElevateForUser(requestUsername) is true, which it never is outside ' +
        'multi-user mode)',
      async () => {
        const lookupCalls: string[] = [];
        const spy = spyOn(osUserLookup, 'lookupOsUser').mockImplementation(async (username: string) => {
          lookupCalls.push(username);
          return { uid: 999, homeDir: `/home/${username}` };
        });
        try {
          const serverUsername = userInfo().username;
          await hookCallerContextFromOriginSession(null, 'some-nonexistent-other-user', WORKTREE_PATH);
          expect(lookupCalls).toEqual([serverUsername]);
        } finally {
          spy.mockRestore();
        }
      },
    );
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

    // Issue #2356: `runCallerHookCommand` now runs the SAME Bash permission
    // gate `spawnCallerCommand` already had (Issue #2348), via
    // `assertBashPermissionAllowed(substitutedCommand, context)`.
    describe('Bash permission gate (Issue #2356)', () => {
      it('bashRules: null -> passes through unchanged (no new refusal introduced)', async () => {
        mockSpawn('hi\n');
        try {
          const result = await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context: TEST_CONTEXT, // bashRules: null
          });
          expect(result).toEqual({ success: true, output: 'hi\n' });
          expect(spawnCalls).toHaveLength(1);
        } finally {
          restoreBunSpawn();
        }
      });

      it("bashRules: 'unresolved' -> {success:false, error}, spawn never invoked", async () => {
        mockSpawn('hi\n');
        try {
          const context: CallerCommandContext = { ...TEST_CONTEXT, bashRules: 'unresolved' };
          const result = await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context,
          });
          expect(result.success).toBe(false);
          expect(spawnCalls).toHaveLength(0);
        } finally {
          restoreBunSpawn();
        }
      });

      it('bashRules: a deny match -> {success:false, error}, spawn never invoked', async () => {
        mockSpawn('hi\n');
        try {
          const context: CallerCommandContext = {
            ...TEST_CONTEXT,
            bashRules: { deny: ['rm -rf /tmp/x'], ask: [], allow: [] },
          };
          const result = await runCallerHookCommand({
            command: 'rm -rf /tmp/x',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context,
          });
          expect(result.success).toBe(false);
          expect(result.error).toContain("Blocked by this agent's Bash permission rule");
          expect(spawnCalls).toHaveLength(0);
        } finally {
          restoreBunSpawn();
        }
      });

      it('bashRules: an ask match blocks identically to a deny match', async () => {
        mockSpawn('hi\n');
        try {
          const context: CallerCommandContext = {
            ...TEST_CONTEXT,
            bashRules: { deny: [], ask: ['rm -rf /tmp/x'], allow: [] },
          };
          const result = await runCallerHookCommand({
            command: 'rm -rf /tmp/x',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context,
          });
          expect(result.success).toBe(false);
          expect(spawnCalls).toHaveLength(0);
        } finally {
          restoreBunSpawn();
        }
      });

      it('bashRules: a non-matching rule does not block the command', async () => {
        mockSpawn('hi\n');
        try {
          const context: CallerCommandContext = {
            ...TEST_CONTEXT,
            bashRules: { deny: ['rm -rf /other'], ask: [], allow: [] },
          };
          const result = await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/test/worktree',
            env: HOOK_ENV,
            context,
          });
          expect(result).toEqual({ success: true, output: 'hi\n' });
          expect(spawnCalls).toHaveLength(1);
        } finally {
          restoreBunSpawn();
        }
      });
    });

    // Issue #2356: the ASRT sandbox wrap `spawnCallerCommand` already had
    // (Issue #2353) now also applies to the non-elevated branch of
    // `runCallerHookCommand`, via the shared, extracted
    // `prepareAsrtWrappedCommand` helper.
    describe('ASRT sandbox wrap (Issue #2356)', () => {
      beforeEach(() => {
        setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
      });

      afterEach(() => {
        cleanupMemfs();
      });

      it('sandboxConfig resolved + enabled:true -> the spawned command is the wrapped --settings invocation, and the config file is deleted after the run', async () => {
        mockSpawn('ok\n');
        const sandboxConfig = resolvedSandboxConfig({ enabled: true });
        const context: CallerCommandContext = { ...TEST_CONTEXT, sandboxConfig, bashRules: null };
        try {
          const result = await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/some/worktree',
            env: HOOK_ENV,
            context,
            deps: { gitImpl: plainCloneGitImpl('/some/worktree') },
          });

          expect(result).toEqual({ success: true, output: 'ok\n' });
          expect(spawnCalls).toHaveLength(1);
          const spawnedCommand = spawnCalls[0]!.args[2]!;
          expect(spawnedCommand).toContain('--settings');
          expect(spawnedCommand).toContain(" -c 'echo hi'");
          const match = /--settings '([^']*)'/.exec(spawnedCommand);
          expect(match).not.toBeNull();
          const configFilePath = match![1]!;
          expect(fs.existsSync(configFilePath)).toBe(false);
          expect(spawnCalls[0]!.options?.cwd).toBe('/');
          expect(spawnedCommand).toContain(`'-e' '${SANDBOX_SHIM_SOURCE}' '${SANDBOX_SHIM_START}' '/some/worktree' '`);
        } finally {
          restoreBunSpawn();
        }
      });

      it('sandboxConfig disabled -> the spawned command is the substituted command, unchanged', async () => {
        mockSpawn('ok\n');
        const sandboxConfig = resolvedSandboxConfig({ enabled: false });
        const context: CallerCommandContext = { ...TEST_CONTEXT, sandboxConfig, bashRules: null };
        try {
          await runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/some/worktree',
            env: HOOK_ENV,
            context,
            deps: { gitImpl: plainCloneGitImpl('/some/worktree') },
          });

          expect(spawnCalls[0]!.args[2]).toBe('echo hi');
        } finally {
          restoreBunSpawn();
        }
      });

      it(
        'an injected resolution dep throws -> {success:false, error} with the fixed-message ' +
          'SandboxPreparationError text, and spawn is never invoked',
        async () => {
          mockSpawn('ok\n');
          const rawFailureText = 'simulated bundled-production failure, SECRET_MARKER_5678';
          const resolveAsrtCliPathThatThrows = () => {
            throw new Error(rawFailureText);
          };
          const sandboxConfig = resolvedSandboxConfig({ enabled: true });
          const context: CallerCommandContext = { ...TEST_CONTEXT, sandboxConfig, bashRules: null };
          try {
            const result = await runCallerHookCommand({
              command: 'echo hi',
              worktreePath: '/some/worktree',
              env: HOOK_ENV,
              context,
              deps: {
                gitImpl: plainCloneGitImpl('/some/worktree'),
                resolveAsrtCliPathImpl: resolveAsrtCliPathThatThrows,
              },
            });

            expect(result.success).toBe(false);
            expect(result.error).toBe(
              "This agent's OS-level sandbox could not be prepared; refusing to run this command.",
            );
            expect(result.error).not.toContain('SECRET_MARKER_5678');
            expect(spawnCalls).toHaveLength(0);
          } finally {
            restoreBunSpawn();
          }
        },
      );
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

    // Issue #2356: the Bash permission gate and the ASRT sandbox wrap both
    // apply identically to the elevated branch, BEFORE `runAsUserImpl` is
    // ever invoked.
    it("bashRules: 'unresolved' -> refused before runAsUserImpl is invoked", async () => {
      const calls: RunAsUserOpts[] = [];
      const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
        calls.push(opts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      const context: CallerCommandContext = { ...TEST_CONTEXT, bashRules: 'unresolved' };

      const result = await withMultiUser(() =>
        runCallerHookCommand({
          command: 'echo hi',
          worktreePath: '/test/worktree',
          env: HOOK_ENV,
          requestUsername: 'alice-multiuser-test',
          context,
          runAsUserImpl,
        }),
      );

      expect(result.success).toBe(false);
      expect(calls).toHaveLength(0);
    });

    describe('ASRT sandbox wrap (Issue #2356)', () => {
      beforeEach(() => {
        setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
      });

      afterEach(() => {
        cleanupMemfs();
      });

      it('sandboxConfig resolved + enabled:true -> runAsUser receives the wrapped --settings command, and the config file is deleted after the run', async () => {
        const calls: RunAsUserOpts[] = [];
        const runAsUserImpl = async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
          calls.push(opts);
          return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
        };
        const sandboxConfig = resolvedSandboxConfig({ enabled: true });
        const context: CallerCommandContext = { ...TEST_CONTEXT, sandboxConfig, bashRules: null };
        const lookupOsUserImpl = async (username: string): Promise<OsUserInfo | null> => {
          expect(username).toBe('alice-multiuser-test');
          return { uid: 4242, homeDir: '/home/alice-multiuser-test' };
        };

        const result = await withMultiUser(() =>
          runCallerHookCommand({
            command: 'echo hi',
            worktreePath: '/some/worktree',
            env: HOOK_ENV,
            requestUsername: 'alice-multiuser-test',
            context,
            runAsUserImpl,
            deps: { gitImpl: plainCloneGitImpl('/some/worktree'), lookupOsUserImpl },
          }),
        );

        expect(result).toEqual({ success: true, output: 'ok' });
        expect(calls).toHaveLength(1);
        const wrappedCommand = calls[0]!.command;
        expect(wrappedCommand).toContain('--settings');
        expect(wrappedCommand).toContain("'echo hi'");
        const match = /--settings '([^']*)'/.exec(wrappedCommand);
        expect(match).not.toBeNull();
        const configFilePath = match![1]!;
        expect(fs.existsSync(configFilePath)).toBe(false);
        expect(calls[0]!.cwd).toBe('/');
        expect(wrappedCommand).toContain(`'-e' '${SANDBOX_SHIM_SOURCE}' '${SANDBOX_SHIM_START}' '/some/worktree' '`);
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

// Issue #2356, mandatory Step 3 (moved to a real-fs sibling file, CodeRabbit
// follow-up): the REAL-process timeout/process-tree-kill case that used to
// live here now lives in
// `caller-command-execution-real-process.test.ts`, in the real-fs second
// `bun test` invocation (`.claude/rules/test-trigger.md`'s real-fs exception
// list). It asserts a Bun-binding-level real-process fact (the backgrounded
// sleep's own pid going ESRCH) that this memfs-process file cannot host
// without a hidden `Bun.write`-bypasses-the-mock coupling.

describe('the settings refusal text on the gateway and hook surfaces (Issue #2440)', () => {
  const WORKTREE_PATH = '/test/refusal-worktree';
  const SETTINGS = `${WORKTREE_PATH}/.claude/settings.json`;
  const TEXT =
    `Refused: ${SETTINGS} cannot be applied (Every command of this user is refused: WebFetch(*)). ` +
    'Fix: Write it in an enforced form, for example "WebFetch(domain:example.com)".';
  const FIXED = "This agent's Bash permission policy could not be resolved; refusing to run this command.";
  const originalOsSandbox = serverConfig.AGENT_CONSOLE_OS_SANDBOX;

  beforeEach(() => {
    // A WebFetch rule is only read with the OS sandbox on.
    Object.assign(serverConfig, { AGENT_CONSOLE_OS_SANDBOX: 'on' });
    setupMemfs({
      [`${getConfigDir()}/.keep`]: '',
      [SETTINGS]: JSON.stringify({ permissions: { deny: ['WebFetch(*)'] } }),
    });
  });

  afterEach(() => {
    Object.assign(serverConfig, { AGENT_CONSOLE_OS_SANDBOX: originalOsSandbox });
    cleanupMemfs();
  });

  const context = () => hookCallerContextFromOriginSession(null, undefined, WORKTREE_PATH);
  const noSpawn = () => {
    throw new Error('spawnAsUserImpl must not be called');
  };

  it('spawnCallerCommand (run_process, wakeup checks) refuses with the built text', async () => {
    await expect(spawnCallerCommand({ username: null, command: 'echo hi' }, await context(), noSpawn)).rejects.toThrow(
      new BashPolicyUnresolvedError(TEXT).message,
    );
  });

  it('a hook command is refused with the built text', async () => {
    const result = await runCallerHookCommand({
      command: 'echo hi',
      worktreePath: WORKTREE_PATH,
      env: {},
      context: await context(),
    });
    expect(result).toEqual({ success: false, error: TEXT });
  });

  it('an unresolved policy without findings keeps the fixed sentence', () => {
    expect(() =>
      assertBashPermissionAllowed('echo hi', {
        bashRules: 'unresolved',
        sandboxConfig: { status: 'unresolved', reason: 'Session could not be resolved' },
      }),
    ).toThrow(FIXED);
  });
});
