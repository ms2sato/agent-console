/**
 * Unit tests for `resolveEmbeddedAgentSandboxConfig` (Issue #2347, Layer 2
 * PR B). Everything runs through the module's own test seams
 * (`runAsUserImpl`, `lookupOsUserFn`, `resolveWorkingTreeRootFn`) plus
 * memfs for the direct (non-elevated) `fs` reads -- nothing here spawns a
 * real `sudo` or a real `git` subprocess. The real elevated-read and
 * real-git-root behaviors are covered by
 * `scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts`
 * (`.claude/rules/os-environment-coupling.md` Discipline 1).
 */
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  resolveEmbeddedAgentSandboxConfig,
  DEFAULT_MANAGED_SETTINGS_PATH,
  DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
} from '../embedded-agent-sandbox-config.js';
import type { RunAsUserOpts, RunAsUserResult } from '../privilege-elevation.js';
import type { OsUserInfo } from '../os-user-lookup.js';
import { rootLogger } from '../../lib/logger.js';

const HOME = '/home/other-user';

function runAsUserResult(partial: Partial<RunAsUserResult> = {}): RunAsUserResult {
  return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false, ...partial };
}

/** Fails the test if the non-elevated branch ever calls `runAsUser` -- it must not. */
async function failingRunAsUser(): Promise<RunAsUserResult> {
  throw new Error('runAsUser should not be called in the non-elevated branch');
}

function fakeLookupOsUser(homeDir: string): (username: string) => Promise<OsUserInfo | null> {
  return async () => ({ uid: 1234, homeDir });
}

/** Never inside a git working tree -- the project-local layer falls back to `projectPath`. */
async function notAGitRepo(): Promise<string | null> {
  return null;
}

/**
 * Captures `logger.warn` calls from this module's own child logger
 * (`createLogger('embedded-agent-sandbox-config')`). Same pattern as
 * `caller-command-execution.test.ts`'s `captureServiceLogs`: spying on
 * `rootLogger.warn` directly does not intercept a pino child logger's own
 * methods, so `rootLogger.child` itself is intercepted for the specific
 * service name.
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
 * `embedded-agent-sandbox-config.ts`'s `logger` const is a child created at
 * STATIC import time, so a `rootLogger.child` spy installed after this test
 * file's own static import never intercepts it. A fresh, cache-busted
 * dynamic import re-runs the module top-level AFTER the spy is installed,
 * so its `logger` binds to the mocked child.
 */
let importCounter = 0;
async function freshResolver(): Promise<typeof import('../embedded-agent-sandbox-config.js')> {
  return import(`../embedded-agent-sandbox-config.js?v=${++importCounter}`);
}

describe('resolveEmbeddedAgentSandboxConfig', () => {
  const originalAuthMode = process.env.AUTH_MODE;

  beforeEach(() => {
    delete process.env.AUTH_MODE;
  });

  afterEach(() => {
    cleanupMemfs();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  describe('managed layer', () => {
    it('ENOENT (file absent) is treated as absent, not a throw', async () => {
      setupMemfs({});
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(false);
      expect(result.filesystem.denyWrite).toEqual([]);
    });

    it('existing but not a regular file (EISDIR) throws rather than silently treating it as absent', async () => {
      // A directory at the managed settings path: readFile on it throws
      // EISDIR, the representative "other than ENOENT" error this test
      // exercises -- portable across memfs and real fs, unlike an EACCES
      // chmod probe (see `.claude/rules/testing.md`'s real-fs placement
      // rule for mode-bit-dependent assertions).
      setupMemfs({ [DEFAULT_MANAGED_SETTINGS_PATH]: null });
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: failingRunAsUser,
        }),
      ).rejects.toThrow();
    });

    it('drop-in directory: .json entries are read in alphabetical order and merged after the base file; non-.json entries are ignored', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}),
        [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`]: JSON.stringify({ sandbox: { enabled: true } }),
        [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/20-b.json`]: JSON.stringify({ permissions: { deny: ['Read(//x)'] } }),
        [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/readme.txt`]: 'not json, ignored by extension filter',
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(true);
      expect(result.filesystem.denyRead).toEqual(['/x']);
      expect(result.filesystem.denyWrite).not.toContain(`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/readme.txt`);
    });

    it('missing drop-in directory (ENOENT) contributes nothing, not a throw', async () => {
      setupMemfs({ [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}) });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(false);
    });
  });

  describe('user / project layers, non-elevated (direct fs)', () => {
    it('ENOENT (no .claude directory at all) is treated as absent, not a throw', async () => {
      setupMemfs({});
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(false);
    });

    it('unreadable as a text file (ENOTDIR: .claude exists but is not a directory) throws', async () => {
      setupMemfs({ '/project/.claude': 'this is a file, not a directory' });
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: failingRunAsUser,
        }),
      ).rejects.toThrow();
    });

    it('the shared project .claude/settings.json is resolved from projectPath directly, not the git root', async () => {
      setupMemfs({
        '/repo-root/.claude/settings.json': JSON.stringify({ permissions: { allow: ['Bash(from-root:*)'] } }),
        '/repo-root/sub/dir/.claude/settings.json': JSON.stringify({
          permissions: { allow: ['Bash(from-project-path:*)'] },
        }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/repo-root/sub/dir',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: async () => '/repo-root',
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.bashRules.allow).toEqual(['from-project-path:*']);
    });

    it('project-local settings.local.json is resolved from the git root, not projectPath, when they differ', async () => {
      setupMemfs({
        '/repo-root/.claude/settings.local.json': JSON.stringify({ sandbox: { enabled: true } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/repo-root/sub/dir',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: async () => '/repo-root',
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(true);
    });

    it('when projectPath is not inside a git working tree, project-local falls back to projectPath itself', async () => {
      setupMemfs({
        '/project/.claude/settings.local.json': JSON.stringify({ sandbox: { enabled: true } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(true);
    });
  });

  describe('elevated branch selection (AUTH_MODE=multi-user, username differs from the server user)', () => {
    it('routes project-local / project-shared / user reads through runAsUser; the managed layer always stays direct fs', async () => {
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      const calls: RunAsUserOpts[] = [];
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'other-user',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: async (opts) => {
          calls.push(opts);
          return runAsUserResult({ exitCode: 1, stderr: 'cat: file: No such file or directory' });
        },
      });
      expect(calls.length).toBe(3);
      expect(result.enabled).toBe(false);
    });

    it('ENOENT on the elevated cat (stderr: No such file) is treated as absent, not a throw', async () => {
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'other-user',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: async () =>
          runAsUserResult({ exitCode: 1, stderr: 'cat: /x: No such file or directory' }),
      });
      expect(result.enabled).toBe(false);
    });

    it('a permission error whose echoed pathname happens to contain "No such file" is NOT misclassified as absent -- it throws', async () => {
      // Regression for the loose `/No such file/.test(stderr)` anchor: a
      // bare substring match would have matched this stderr (the pathname
      // itself contains "No such file") and silently returned null instead
      // of surfacing the real permission failure.
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'other-user',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: async () =>
            runAsUserResult({
              exitCode: 1,
              stderr: 'cat: /weird/No such file/settings.json: Permission denied',
            }),
        }),
      ).rejects.toThrow();
    });

    it('a successful elevated read is parsed into the merged config', async () => {
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'other-user',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: async () =>
          runAsUserResult({ exitCode: 0, stdout: JSON.stringify({ sandbox: { enabled: true } }) }),
      });
      expect(result.enabled).toBe(true);
    });

    it('exists but unreadable (non-zero exit, no "No such file" stderr) throws -- the elevation mechanism or the permission check failed', async () => {
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'other-user',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: async () => runAsUserResult({ exitCode: 1, stderr: 'cat: Permission denied' }),
        }),
      ).rejects.toThrow();
    });

    it('a timed-out elevated read throws', async () => {
      process.env.AUTH_MODE = 'multi-user';
      setupMemfs({});
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'other-user',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: async () => runAsUserResult({ timedOut: true, exitCode: 137 }),
        }),
      ).rejects.toThrow();
    });
  });

  describe('self-widening mitigation', () => {
    it('filesystem.denyWrite contains the absolute path of every settings file actually read', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}),
        '/project/.claude/settings.json': JSON.stringify({}),
        [`${HOME}/.claude/settings.json`]: JSON.stringify({}),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(new Set(result.filesystem.denyWrite)).toEqual(
        new Set([DEFAULT_MANAGED_SETTINGS_PATH, '/project/.claude/settings.json', `${HOME}/.claude/settings.json`]),
      );
    });

    it('a file that was never read (ENOENT throughout) does not appear in denyWrite', async () => {
      setupMemfs({});
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyWrite).toEqual([]);
    });
  });

  // The thing most likely to regress here is THIS function's construction
  // of each layer's `slashAnchorDir` (5 call sites), not the pure parser in
  // `packages/shared` (covered exhaustively by its own unit tests) -- so
  // every one of the 5 is exercised with the SAME rule text `Read(/anchor-x)`
  // and a DIFFERENT expected resolved directory. The real-fs / real-elevated
  // version of this is `scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts`.
  describe('rule-path anchor resolution: slashAnchorDir per layer', () => {
    it('managed base file: anchors to its own containing directory (/etc/claude-code)', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ permissions: { deny: ['Read(/anchor-x)'] } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/etc/claude-code/anchor-x']);
    });

    it('managed drop-in: anchors to the parent of managed-settings.d, the SAME directory as the base file', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}),
        [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`]: JSON.stringify({ permissions: { deny: ['Read(/anchor-x)'] } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/etc/claude-code/anchor-x']);
    });

    it('user layer: anchors to the directory the user settings.json file itself sits in ($HOME/.claude), NOT $HOME', async () => {
      setupMemfs({
        [`${HOME}/.claude/settings.json`]: JSON.stringify({ permissions: { deny: ['Read(/anchor-x)'] } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual([`${HOME}/.claude/anchor-x`]);
    });

    it('project-shared layer: anchors to projectPath (the PARENT of .claude/), NOT .claude/ itself', async () => {
      setupMemfs({
        '/project/.claude/settings.json': JSON.stringify({ permissions: { deny: ['Read(/anchor-x)'] } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: notAGitRepo,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/project/anchor-x']);
    });

    it('project-local layer: anchors to the git repository ROOT, not projectPath, when they differ', async () => {
      setupMemfs({
        '/repo-root/.claude/settings.local.json': JSON.stringify({ permissions: { deny: ['Read(/anchor-x)'] } }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/repo-root/sub/dir',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        resolveWorkingTreeRootFn: async () => '/repo-root',
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/repo-root/anchor-x']);
    });
  });

  describe('managed-anchor premise: relative-form rule WARN log (Issue #2353)', () => {
    it('fires exactly once when the managed BASE file has a relative-form Read rule', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ permissions: { deny: ['Read(/etc/passwd)'] } }),
      });
      const logs = captureServiceLogs('embedded-agent-sandbox-config');
      try {
        const { resolveEmbeddedAgentSandboxConfig: freshResolve } = await freshResolver();
        await freshResolve({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: failingRunAsUser,
        });
        const warns = logs.calls.filter((args) =>
          String(args[1]).includes('relative-form Read/Edit permission rule path'),
        );
        expect(warns).toHaveLength(1);
        const [context] = warns[0]! as [Record<string, unknown>, string];
        expect(context.files).toEqual([DEFAULT_MANAGED_SETTINGS_PATH]);
        expect(context.rules).toEqual([`${DEFAULT_MANAGED_SETTINGS_PATH}: Read(/etc/passwd)`]);
      } finally {
        logs.restore();
      }
    });

    it('does NOT fire when the managed file uses only //abs or ~/path forms', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({
          permissions: { deny: ['Read(//etc/passwd)', 'Edit(~/secrets.json)'] },
        }),
      });
      const logs = captureServiceLogs('embedded-agent-sandbox-config');
      try {
        const { resolveEmbeddedAgentSandboxConfig: freshResolve } = await freshResolver();
        await freshResolve({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: failingRunAsUser,
        });
        const warns = logs.calls.filter((args) =>
          String(args[1]).includes('relative-form Read/Edit permission rule path'),
        );
        expect(warns).toHaveLength(0);
      } finally {
        logs.restore();
      }
    });

    it('fires exactly once when BOTH the base file and a drop-in each have a relative rule', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ permissions: { deny: ['Read(/etc/passwd)'] } }),
        [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`]: JSON.stringify({
          permissions: { allow: ['Edit(relative/path.json)'] },
        }),
      });
      const logs = captureServiceLogs('embedded-agent-sandbox-config');
      try {
        const { resolveEmbeddedAgentSandboxConfig: freshResolve } = await freshResolver();
        await freshResolve({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          resolveWorkingTreeRootFn: notAGitRepo,
          runAsUserImpl: failingRunAsUser,
        });
        const warns = logs.calls.filter((args) =>
          String(args[1]).includes('relative-form Read/Edit permission rule path'),
        );
        expect(warns).toHaveLength(1);
        const [context] = warns[0]! as [Record<string, unknown>, string];
        expect(new Set(context.files as string[])).toEqual(
          new Set([DEFAULT_MANAGED_SETTINGS_PATH, `${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`]),
        );
        expect((context.rules as string[]).length).toBe(2);
      } finally {
        logs.restore();
      }
    });
  });
});
