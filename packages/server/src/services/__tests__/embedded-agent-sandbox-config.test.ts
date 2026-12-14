/**
 * Unit tests for `resolveEmbeddedAgentSandboxConfig` (Issue #2347, Layer 2
 * PR B; project-local/project-shared anchoring fixed to read from
 * `projectPath` by Issue #2360). Everything runs through the module's own
 * test seams (`runAsUserImpl`, `lookupOsUserFn`) plus memfs for the direct
 * (non-elevated) `fs` reads -- nothing here spawns a real `sudo` subprocess.
 * The real elevated-read behavior is covered by
 * `scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts`
 * (`.claude/rules/os-environment-coupling.md` Discipline 1).
 */
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { promises as fsPromises } from 'node:fs';
import {
  resolveEmbeddedAgentSandboxConfig,
  inspectEmbeddedAgentSandboxConfig,
  DEFAULT_MANAGED_SETTINGS_PATH,
  DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
  type StartDeadlineFn,
} from '../embedded-agent-sandbox-config.js';
import type { RunAsUserOpts, RunAsUserResult } from '../privilege-elevation.js';
import type { OsUserInfo } from '../os-user-lookup.js';
import { rootLogger } from '../../lib/logger.js';
import * as fs from 'node:fs';
import { SandboxSettingsError, checkBashPermission } from '@agent-console/shared';
import { serverConfig } from '../../lib/server-config.js';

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
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(false);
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
          osSandbox: true,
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
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.enabled).toBe(true);
      expect(result.filesystem.denyRead).toEqual(['/x']);
      expect(result.filesystem.denyWrite).toContain(`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`);
      expect(result.filesystem.denyWrite).toContain(`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/20-b.json`);
      expect(result.filesystem.denyWrite).not.toContain(`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/readme.txt`);
    });

    it('missing drop-in directory (ENOENT) contributes nothing, not a throw', async () => {
      setupMemfs({ [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}) });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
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
        osSandbox: true,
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
          osSandbox: true,
          runAsUserImpl: failingRunAsUser,
        }),
      ).rejects.toThrow();
    });

    it('the shared project .claude/settings.json is resolved from projectPath directly, not a parent directory', async () => {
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
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.bashRules.allow).toEqual(['from-project-path:*']);
    });

    // Regression test for Issue #2360: the resolver used to read this layer
    // from the git repository ROOT (via `resolveWorkingTreeRoot`), which
    // for a quick session rooted below the repository's top level diverges
    // from `projectPath` -- and from what the installed Claude Code CLI
    // itself reads (`settingSources: ['local']` reads from its own cwd,
    // never walking up to the git root; measured against the installed CLI
    // on 2026-11-30, Issue #2359). Confirmed to FAIL against the
    // pre-#2360 code (which read `/repo-root/.claude/settings.local.json`
    // and resolved `from-root:*` instead) before the fix landed.
    it('project-local settings.local.json is resolved from projectPath (the session cwd), not a parent git root, when they differ (Issue #2360)', async () => {
      setupMemfs({
        '/repo-root/.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(from-root:*)'] } }),
        '/repo-root/sub/dir/.claude/settings.local.json': JSON.stringify({
          permissions: { allow: ['Bash(from-project-path:*)'] },
        }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/repo-root/sub/dir',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.bashRules.allow).toEqual(['from-project-path:*']);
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
        osSandbox: true,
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
        osSandbox: true,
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
          osSandbox: true,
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
        osSandbox: true,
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
          osSandbox: true,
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
          osSandbox: true,
          runAsUserImpl: async () => runAsUserResult({ timedOut: true, exitCode: 137 }),
        }),
      ).rejects.toThrow();
    });
  });

  // Measured reach, mutation "protect only the settings files that were read":
  // - this describe: 'denyWrite covers every candidate settings path when none of the files exist',
  //   'denyWrite covers every candidate settings path when some of the files exist'
  // - "self-widening mitigation: drop-ins": 'denyWrite covers every listed drop-in file as well as
  //   the five candidates'
  // - caller-command-execution.test.ts, "hookCallerContextFromOriginSession": 'absent settings
  //   everywhere -> resolves successfully to empty bashRules (positive control, not unresolved)'
  describe('self-widening mitigation', () => {
    const CANDIDATES = [
      DEFAULT_MANAGED_SETTINGS_PATH,
      DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
      '/project/.claude/settings.local.json',
      '/project/.claude/settings.json',
      `${HOME}/.claude/settings.json`,
    ];
    const resolve = () =>
      resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });

    it('denyWrite covers every candidate settings path when none of the files exist', async () => {
      setupMemfs({});
      expect(new Set((await resolve()).filesystem.denyWrite)).toEqual(new Set(CANDIDATES));
    });

    it('denyWrite covers every candidate settings path when some of the files exist', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({}),
        '/project/.claude/settings.json': JSON.stringify({}),
      });
      expect(new Set((await resolve()).filesystem.denyWrite)).toEqual(new Set(CANDIDATES));
    });
  });

  // Measured reach, mutation "drop-in files are not added to the protected paths":
  // - this describe: 'denyWrite covers every listed drop-in file as well as the five candidates'
  // - "managed layer": 'drop-in directory: .json entries are read in alphabetical order and merged
  //   after the base file; non-.json entries are ignored'
  describe('self-widening mitigation: drop-ins', () => {
    it('denyWrite covers every listed drop-in file as well as the five candidates', async () => {
      // A drop-in may be a symlink, and denying its directory alone does not
      // protect the file it points at.
      const dropIns = [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`, `${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/20-b.json`];
      setupMemfs(Object.fromEntries(dropIns.map((file) => [file, '{}'])));
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(new Set(result.filesystem.denyWrite)).toEqual(
        new Set([
          DEFAULT_MANAGED_SETTINGS_PATH,
          DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
          ...dropIns,
          '/project/.claude/settings.local.json',
          '/project/.claude/settings.json',
          `${HOME}/.claude/settings.json`,
        ]),
      );
    });
  });

  describe('unusable settings content', () => {
    const LAYERS = [
      ['managed base', DEFAULT_MANAGED_SETTINGS_PATH],
      ['managed drop-in', `${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`],
      ['project-local', '/project/.claude/settings.local.json'],
      ['project', '/project/.claude/settings.json'],
      ['user', `${HOME}/.claude/settings.json`],
    ] as const;
    const resolve = () =>
      resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/project',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });

    for (const [layer, filePath] of LAYERS) {
      it(`invalid JSON in the ${layer} file fails the resolution, naming the file`, async () => {
        setupMemfs({ [filePath]: '{"env": "value"' });
        const error = await resolve().then(
          () => null,
          (e: unknown) => (e instanceof Error ? e : null),
        );
        expect(error?.message).toContain(filePath);
        expect(error?.message).toContain('the file is not valid JSON: syntax error');
        expect(error?.message).not.toContain('JSON Parse error');
      });

      it(`an empty or whitespace-only ${layer} file is an empty layer`, async () => {
        for (const content of ['', ' \n ']) {
          setupMemfs({ [filePath]: content });
          expect((await resolve()).bashRules).toEqual({ deny: [], allow: [], ask: [] });
        }
      });
    }

    // A direct read keeps the byte order mark, so the content is not JSON. An
    // elevated read decodes it away and is not covered here.
    it('a byte order mark in a directly read file fails the resolution', async () => {
      setupMemfs({ '/project/.claude/settings.json': '\uFEFF{}' });
      await expect(
        resolveEmbeddedAgentSandboxConfig({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          osSandbox: true,
          runAsUserImpl: failingRunAsUser,
        }),
      ).rejects.toThrow('/project/.claude/settings.json');
    });

    it('a bare relative filesystem deny in managed settings fails the resolution', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ sandbox: { filesystem: { denyRead: ['rel'] } } }),
      });
      await expect(resolve()).rejects.toThrow(DEFAULT_MANAGED_SETTINGS_PATH);
    });

    it('a bare relative filesystem allowWrite in managed settings is ignored', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ sandbox: { filesystem: { allowWrite: ['rel'] } } }),
      });
      expect((await resolve()).filesystem.allowWrite).toEqual([]);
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
        osSandbox: true,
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
        osSandbox: true,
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
        osSandbox: true,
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
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/project/anchor-x']);
    });

    it('project-local layer: anchors to projectPath (the PARENT of .claude/), the SAME directory as the project-shared layer (Issue #2360)', async () => {
      setupMemfs({
        '/repo-root/sub/dir/.claude/settings.local.json': JSON.stringify({
          permissions: { deny: ['Read(/anchor-x)'] },
        }),
      });
      const result = await resolveEmbeddedAgentSandboxConfig({
        username: 'alice',
        projectPath: '/repo-root/sub/dir',
        lookupOsUserFn: fakeLookupOsUser(HOME),
        osSandbox: true,
        runAsUserImpl: failingRunAsUser,
      });
      expect(result.filesystem.denyRead).toEqual(['/repo-root/sub/dir/anchor-x']);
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
          osSandbox: true,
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

    it('fires for a relative-form Write deny in the managed file', async () => {
      setupMemfs({
        [DEFAULT_MANAGED_SETTINGS_PATH]: JSON.stringify({ permissions: { deny: ['Write(/etc/passwd)'] } }),
      });
      const logs = captureServiceLogs('embedded-agent-sandbox-config');
      try {
        const { resolveEmbeddedAgentSandboxConfig: freshResolve } = await freshResolver();
        await freshResolve({
          username: 'alice',
          projectPath: '/project',
          lookupOsUserFn: fakeLookupOsUser(HOME),
          osSandbox: true,
          runAsUserImpl: failingRunAsUser,
        });
        expect(
          logs.calls.filter((args) => String(args[1]).includes('relative-form Read/Edit permission rule path')),
        ).toHaveLength(1);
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
          osSandbox: true,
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
          osSandbox: true,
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

describe('inspectEmbeddedAgentSandboxConfig', () => {
  const originalAuthMode = process.env.AUTH_MODE;
  const PROJECT_LOCAL = '/project/.claude/settings.local.json';
  const PROJECT = '/project/.claude/settings.json';
  const USER = `${HOME}/.claude/settings.json`;
  const DROP_IN = `${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/10-a.json`;
  const FILES = [DEFAULT_MANAGED_SETTINGS_PATH, PROJECT_LOCAL, PROJECT, USER];
  const BLOCKS = 'Every command of this user is refused.';

  const opts = {
    username: 'alice',
    projectPath: '/project',
    lookupOsUserFn: fakeLookupOsUser(HOME),
    osSandbox: true,
    runAsUserImpl: failingRunAsUser,
  };
  const elevated = (result: Partial<RunAsUserResult>) => {
    process.env.AUTH_MODE = 'multi-user';
    return { ...opts, username: 'other-user', runAsUserImpl: async () => runAsUserResult(result) };
  };

  beforeEach(() => {
    delete process.env.AUTH_MODE;
  });

  afterEach(() => {
    cleanupMemfs();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it('no settings file -> no finding, a config, and every path listed as looked at', async () => {
    setupMemfs({});
    const inspection = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(inspection.findings).toEqual([]);
    expect(inspection.config).not.toBeNull();
    expect(inspection.checkedFiles).toEqual(FILES);
    expect(inspection.managedSettingsDropInDir).toBe(DEFAULT_MANAGED_SETTINGS_DROPIN_DIR);
  });

  it('empty objects -> no finding; a drop-in is listed, a non-.json entry is not', async () => {
    setupMemfs({
      ...Object.fromEntries(FILES.map((file) => [file, '{}'])),
      [DROP_IN]: '{}',
      [`${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}/README.txt`]: 'x',
    });
    const inspection = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(inspection.findings).toEqual([]);
    expect(inspection.checkedFiles).toEqual([DEFAULT_MANAGED_SETTINGS_PATH, DROP_IN, PROJECT_LOCAL, PROJECT, USER]);
  });

  it('the same defect in two layers gives two findings, ordered by precedence', async () => {
    const defect = JSON.stringify({ permissions: { deny: ['WebFetch(*)'] } });
    setupMemfs({ [USER]: defect, [DROP_IN]: defect });
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(findings.map((f) => [f.layer, f.file])).toEqual([
      ['managed', DROP_IN],
      ['user', USER],
    ]);
    expect(config).toBeNull();
  });

  it('an unresolvable home is a blocks finding in the user slot and the other layers are still looked at', async () => {
    setupMemfs({ [PROJECT]: '[]' });
    const inspection = await inspectEmbeddedAgentSandboxConfig({ ...opts, lookupOsUserFn: async () => null });
    expect(inspection.findings.map((f) => f.layer)).toEqual(['project', 'user']);
    expect(inspection.findings[1]).toMatchObject({
      file: '~alice/.claude/settings.json',
      class: 'blocks',
      effect: BLOCKS,
      problem: 'the home directory cannot be resolved: the account could not be used',
      fix: 'Make sure the OS account "alice" exists and has a home directory (check with: getent passwd alice).',
    });
    expect(inspection.checkedFiles).toEqual([DEFAULT_MANAGED_SETTINGS_PATH, PROJECT_LOCAL, PROJECT]);
    expect(inspection.config).toBeNull();
  });

  it('a lookup that rejects is the same finding, without its message', async () => {
    setupMemfs({});
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig({
      ...opts,
      lookupOsUserFn: async () => {
        throw new Error('lookup exploded');
      },
    });
    expect(findings).toMatchObject([
      { layer: 'user', class: 'blocks', problem: 'the home directory cannot be resolved: other' },
    ]);
    expect(config).toBeNull();
  });

  it('an unreadable file is a blocks finding and the later layers are still looked at', async () => {
    setupMemfs({ [DEFAULT_MANAGED_SETTINGS_PATH]: null, [USER]: '[]' });
    const { findings } = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(findings.map((f) => f.file)).toEqual([DEFAULT_MANAGED_SETTINGS_PATH, USER]);
    expect(findings[0]).toMatchObject({
      class: 'blocks',
      effect: BLOCKS,
      fix: `See the server log for why reading ${DEFAULT_MANAGED_SETTINGS_PATH} failed, then try again.`,
    });
    expect(findings[0].problem).toBe('the file cannot be read: other');
  });

  it('an elevated read failure is one blocks finding per file', async () => {
    setupMemfs({});
    const { findings } = await inspectEmbeddedAgentSandboxConfig(
      elevated({ exitCode: 1, stderr: 'cat: x: Permission denied' }),
    );
    expect(findings.map((f) => f.file)).toEqual([PROJECT_LOCAL, PROJECT, USER]);
    expect(findings[2]).toMatchObject({
      class: 'blocks',
      effect: BLOCKS,
      problem: 'the file cannot be read: permission denied',
      fix: `Make ${USER} a readable file, for example: chmod u+r ${USER}`,
    });
  });

  it('a timed-out read is a blocks finding that says so', async () => {
    setupMemfs({});
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig(elevated({ timedOut: true, exitCode: 137 }));
    expect(findings).toHaveLength(3);
    expect(findings[2]).toMatchObject({
      class: 'blocks',
      effect: BLOCKS,
      problem: 'the file cannot be read: timed out',
      fix: `Find out why reading ${USER} hangs (for example an unavailable network home directory), then try again.`,
    });
    expect(config).toBeNull();
  });

  const fsError = (code: string) => Object.assign(new Error(`${code}: SECRET detail`), { code });
  const thrownByElevation: Array<[kind: string, error: Error]> = [
    ['permission denied', fsError('EACCES')],
    ['permission denied', fsError('EPERM')],
    ['not found', fsError('ENOENT')],
    ['other', fsError('EIO')],
    ['other', new Error('SECRET detail')],
  ];

  it.each(thrownByElevation)('a read failure names only its kind: %s', async (kind, error) => {
    setupMemfs({});
    process.env.AUTH_MODE = 'multi-user';
    const { findings } = await inspectEmbeddedAgentSandboxConfig({
      ...opts,
      username: 'other-user',
      runAsUserImpl: async () => {
        throw error;
      },
    });
    expect(findings.map((f) => f.problem)).toEqual(Array(3).fill(`the file cannot be read: ${kind}`));
    expect(JSON.stringify(findings)).not.toContain('SECRET');
  });

  it('what an elevated read wrote to stderr appears in no field of any finding, only in the log', async () => {
    setupMemfs({});
    process.env.AUTH_MODE = 'multi-user';
    const log = captureServiceLogs('embedded-agent-sandbox-config');
    try {
      const fresh = await freshResolver();
      const { findings } = await fresh.inspectEmbeddedAgentSandboxConfig({
        ...opts,
        username: 'other-user',
        sessionId: 'session-1',
        runAsUserImpl: async () => runAsUserResult({ exitCode: 1, stderr: 'sudo: unknown user other-user' }),
      });
      expect(findings.map((f) => f.problem)).toEqual(Array(3).fill('the file cannot be read: other'));
      expect(JSON.stringify(findings)).not.toContain('sudo');
      expect(log.calls).toContainEqual([
        expect.objectContaining({
          path: USER,
          sessionId: 'session-1',
          err: expect.objectContaining({ message: expect.stringContaining('unknown user') }),
        }),
        'Failed to read sandbox settings',
      ]);
    } finally {
      log.restore();
    }
  });

  it('resolution hands its inspection to the caller, whether it succeeds or fails', async () => {
    const resolveWith = async (content: string) => {
      setupMemfs({ [USER]: content });
      const seen: string[][] = [];
      const [outcome] = await Promise.allSettled([
        resolveEmbeddedAgentSandboxConfig({
          ...opts,
          onInspection: (inspection) => void seen.push(inspection.findings.map((f) => f.file)),
        }),
      ]);
      cleanupMemfs();
      return { outcome, seen };
    };

    const succeeded = await resolveWith('{}');
    expect(succeeded.outcome).toMatchObject({ status: 'fulfilled', value: { bashRules: expect.any(Object) } });
    expect(succeeded.seen).toEqual([[]]);

    const failed = await resolveWith('[]');
    expect(failed.outcome).toMatchObject({ status: 'rejected', reason: expect.any(SandboxSettingsError) });
    expect(failed.seen).toEqual([[USER]]);
  });

  it('without a project path, reads the managed and user layers only and returns no config', async () => {
    setupMemfs({ [PROJECT]: '[]', [USER]: '[]' });
    const { projectPath: _unused, ...userOnly } = opts;
    const inspection = await inspectEmbeddedAgentSandboxConfig(userOnly);
    expect(inspection.findings.map((f) => f.file)).toEqual([USER]);
    expect(inspection.checkedFiles).toEqual([DEFAULT_MANAGED_SETTINGS_PATH, USER]);
    expect(inspection.config).toBeNull();
  });

  it('a drop-in directory that cannot be listed is a blocks finding', async () => {
    setupMemfs({ [DEFAULT_MANAGED_SETTINGS_DROPIN_DIR]: 'a file, not a directory', [USER]: '[]' });
    const { findings } = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(findings.map((f) => f.file)).toEqual([DEFAULT_MANAGED_SETTINGS_DROPIN_DIR, USER]);
    expect(findings[0]).toMatchObject({
      layer: 'managed',
      class: 'blocks',
      effect: BLOCKS,
      fix: `Replace ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR} with a directory: move or delete what is there now.`,
    });
  });

  it.each([
    [
      'EACCES',
      `Make ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR} a directory the server can list, for example: chmod 755 ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}`,
    ],
    ['EIO', `See the server log for why listing ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR} failed, then try again.`],
  ])('a drop-in listing that fails with %s gets the matching fix', async (code, fix) => {
    setupMemfs({});
    const readdir = spyOn(fsPromises, 'readdir').mockRejectedValue(Object.assign(new Error(code), { code }));
    try {
      const { findings } = await inspectEmbeddedAgentSandboxConfig(opts);
      expect(findings.map((f) => f.fix)).toEqual([fix]);
    } finally {
      readdir.mockRestore();
    }
  });

  it('a drop-in listing that never answers is fixed by finding why it hangs, not by changing permissions', async () => {
    setupMemfs({});
    const readdir = spyOn(fsPromises, 'readdir').mockReturnValue(new Promise(() => {}));
    let expire!: () => void;
    try {
      const inspection = inspectEmbeddedAgentSandboxConfig({
        ...opts,
        startDeadlineFn: () => ({ expired: new Promise<void>((resolve) => (expire = resolve)), cancel: () => {} }),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expire();
      const { findings } = await inspection;
      expect(findings.map((f) => f.fix)).toEqual([
        `Find out why listing ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR} hangs, then try again.`,
      ]);
    } finally {
      readdir.mockRestore();
    }
  });

  it.each([
    [DEFAULT_MANAGED_SETTINGS_PATH, `chmod 644 ${DEFAULT_MANAGED_SETTINGS_PATH}`],
    [DEFAULT_MANAGED_SETTINGS_DROPIN_DIR, `chmod 755 ${DEFAULT_MANAGED_SETTINGS_DROPIN_DIR}`],
  ])('a permission-denied managed path %s is fixed with chmod', async (target, command) => {
    setupMemfs({ [DEFAULT_MANAGED_SETTINGS_PATH]: '{}', [DROP_IN]: '{}' });
    fs.chmodSync(target, 0o000);
    const { findings } = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(findings.map((f) => f.file)).toEqual([target]);
    expect(findings[0].fix).toEndWith(`for example: ${command}`);
  });

  it('a broken managed file is one finding; the relative-rule scan of the other managed files does not throw', async () => {
    setupMemfs({
      [DEFAULT_MANAGED_SETTINGS_PATH]: '{ // x',
      [DROP_IN]: JSON.stringify({ permissions: { deny: ['Read(/relative)'] } }),
    });
    const { findings } = await inspectEmbeddedAgentSandboxConfig(opts);
    expect(findings).toMatchObject([{ file: DEFAULT_MANAGED_SETTINGS_PATH, layer: 'managed', class: 'blocks' }]);
  });

  // The whole fixture set: resolution fails exactly when a `blocks` finding exists.
  const FIXTURES: Array<[name: string, files: Record<string, string | null>]> = [
    ['no file', {}],
    ['empty objects', Object.fromEntries(FILES.map((file) => [file, '{}']))],
    ['empty files', Object.fromEntries(FILES.map((file) => [file, '']))],
    ['info only', { [USER]: JSON.stringify({ sandbox: { failIfUnavailable: false } }) }],
    ['weaker only', { [PROJECT]: JSON.stringify({ permissions: { ask: ['Read'], deny: ['Grep'] } }) }],
    ['relative managed rule', { [DEFAULT_MANAGED_SETTINGS_PATH]: '{"permissions":{"deny":["Read(/x)"]}}' }],
    ['broken managed base', { [DEFAULT_MANAGED_SETTINGS_PATH]: '{,}' }],
    ['broken drop-in', { [DROP_IN]: '[]' }],
    ['broken project-local', { [PROJECT_LOCAL]: '{' }],
    ['bad project entry', { [PROJECT]: '{"permissions":{"deny":["Read()"]}}' }],
    ['bad user shape', { [USER]: '{"sandbox":1}' }],
    ['unreadable managed base', { [DEFAULT_MANAGED_SETTINGS_PATH]: null }],
    ['unlistable drop-in dir', { [DEFAULT_MANAGED_SETTINGS_DROPIN_DIR]: 'file' }],
  ];

  it.each(FIXTURES)('resolution is unresolved iff a blocks finding exists: %s', async (_name, files) => {
    setupMemfs(files);
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig(opts);
    const blocked = findings.some((f) => f.class === 'blocks');
    expect(config === null).toBe(blocked);
    const outcome = await resolveEmbeddedAgentSandboxConfig(opts).then(
      (resolved) => ({ resolved, error: null }),
      (error: unknown) => ({ resolved: null, error }),
    );
    expect(outcome.resolved).toEqual(config);
    if (blocked) {
      expect(outcome.error).toBeInstanceOf(SandboxSettingsError);
      expect((outcome.error as SandboxSettingsError).findings).toEqual(findings);
    } else {
      expect(outcome.error).toBeNull();
    }
  });
});

describe('inspectEmbeddedAgentSandboxConfig: one deadline for the whole collection', () => {
  const PROJECT_ROOT = '/repo';
  const PROJECT_LOCAL = `${PROJECT_ROOT}/.claude/settings.local.json`;
  const PROJECT = `${PROJECT_ROOT}/.claude/settings.json`;
  const USER = `${HOME}/.claude/settings.json`;
  const never = () => new Promise<never>(() => {});
  let originalAuthMode: string | undefined;

  beforeEach(() => {
    originalAuthMode = process.env.AUTH_MODE;
    process.env.AUTH_MODE = 'multi-user';
    setupMemfs({});
  });
  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
    cleanupMemfs();
  });

  /** A deadline that expires only when the test says so. */
  function fakeDeadline() {
    const started: number[] = [];
    let cancelled = 0;
    let expire!: () => void;
    const startDeadlineFn: StartDeadlineFn = (ms) => {
      started.push(ms);
      const expired = new Promise<void>((resolve) => {
        expire = resolve;
      });
      return { expired, cancel: () => cancelled++ };
    };
    return { startDeadlineFn, started, expire: () => expire(), cancelledCount: () => cancelled };
  }

  /** Lets every read that can settle do so. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  const pathOf = (command: string) => [PROJECT_LOCAL, PROJECT, USER].find((p) => command === `cat -- '${p}'`)!;
  const broken = { stdout: '[]', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };

  it('a layer that never answers is one blocks finding; the other layers are still reported, within one deadline', async () => {
    const deadline = fakeDeadline();
    const inspection = inspectEmbeddedAgentSandboxConfig({
      username: 'other-user',
      projectPath: PROJECT_ROOT,
      lookupOsUserFn: fakeLookupOsUser(HOME),
      osSandbox: true,
      runAsUserImpl: ({ command }: RunAsUserOpts) =>
        pathOf(command) === PROJECT ? never() : Promise.resolve(broken),
      startDeadlineFn: deadline.startDeadlineFn,
    });
    await settle();
    deadline.expire();
    const { findings, config, checkedFiles } = await inspection;

    expect(deadline.started).toEqual([10_000]);
    expect(deadline.cancelledCount()).toBe(1);
    expect(config).toBeNull();
    expect(checkedFiles).toEqual([DEFAULT_MANAGED_SETTINGS_PATH, PROJECT_LOCAL, PROJECT, USER]);
    expect(findings.map((f) => [f.layer, f.class])).toEqual([
      ['project-local', 'blocks'],
      ['project', 'blocks'],
      ['user', 'blocks'],
    ]);
    expect(findings[1].problem).toBe('the file cannot be read: timed out');
    expect(findings[0].problem).toContain('the top level is an array');
    expect(findings[2].problem).toContain('the top level is an array');
  });

  it('reads that resolve in reverse order keep the layer order', async () => {
    const deadline = fakeDeadline();
    const waiting = new Map<string, () => void>();
    const resolved: string[] = [];
    const inspection = inspectEmbeddedAgentSandboxConfig({
      username: 'other-user',
      projectPath: PROJECT_ROOT,
      lookupOsUserFn: fakeLookupOsUser(HOME),
      osSandbox: true,
      runAsUserImpl: ({ command }: RunAsUserOpts) =>
        new Promise((resolve) => {
          waiting.set(pathOf(command), () => {
            resolved.push(pathOf(command));
            resolve(broken);
          });
        }),
      startDeadlineFn: deadline.startDeadlineFn,
    });
    await settle();
    // All three reads are pending at once.
    for (const file of [USER, PROJECT, PROJECT_LOCAL]) {
      waiting.get(file)!();
      await settle();
    }
    const { findings } = await inspection;

    expect(resolved).toEqual([USER, PROJECT, PROJECT_LOCAL]);
    expect(findings.map((f) => f.file)).toEqual([PROJECT_LOCAL, PROJECT, USER]);
  });

  it('a home directory lookup that never answers is inside the same deadline', async () => {
    const deadline = fakeDeadline();
    const inspection = inspectEmbeddedAgentSandboxConfig({
      username: 'other-user',
      projectPath: PROJECT_ROOT,
      lookupOsUserFn: never,
      osSandbox: true,
      runAsUserImpl: () => Promise.resolve(broken),
      startDeadlineFn: deadline.startDeadlineFn,
    });
    await settle();
    deadline.expire();
    const { findings } = await inspection;

    expect(findings.map((f) => f.file)).toEqual([PROJECT_LOCAL, PROJECT, '~other-user/.claude/settings.json']);
    expect(findings[2].problem).toBe('the home directory cannot be resolved: timed out');
  });
});

describe('the OS sandbox switch', () => {
  const originalAuthMode = process.env.AUTH_MODE;
  const USER = `${HOME}/.claude/settings.json`;
  const opts = {
    username: 'alice',
    projectPath: '/project',
    lookupOsUserFn: fakeLookupOsUser(HOME),
    runAsUserImpl: failingRunAsUser,
  };
  const off = { ...opts, osSandbox: false };
  const on = { ...opts, osSandbox: true };

  beforeEach(() => {
    delete process.env.AUTH_MODE;
  });

  afterEach(() => {
    cleanupMemfs();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  const sandboxLayerCauses: Array<[string, object]> = [
    ['sandbox that is not an object', { sandbox: 'yes' }],
    ['a non-boolean sandbox.enabled', { sandbox: { enabled: 'yes' } }],
    ['failIfUnavailable false', { sandbox: { failIfUnavailable: false } }],
    ['filesystem that is not an object', { sandbox: { filesystem: [] } }],
    ['network that is not an object', { sandbox: { network: 1 } }],
    ['a deny list that is not an array', { sandbox: { filesystem: { denyRead: '/a' } } }],
    ['a non-string filesystem entry', { sandbox: { filesystem: { denyWrite: [1] } } }],
    ['a ".." after a glob in filesystem', { sandbox: { filesystem: { denyRead: ['/srv/*/../x'] } } }],
    ['an unenforceable filesystem write glob', { sandbox: { filesystem: { denyWrite: ['/srv/*.txt'] } } }],
    ['a bad deniedDomains', { sandbox: { network: { deniedDomains: 'example.com' } } }],
    ...['Read', 'Edit', 'Write', 'MultiEdit', 'WebFetch'].flatMap((tool): Array<[string, object]> => [
      [`an unrecognisable ${tool} deny`, { permissions: { deny: [tool] } }],
      [`a ${tool} ask`, { permissions: { ask: [`${tool}(x)`] } }],
      [`a ${tool} allow`, { permissions: { allow: [tool] } }],
    ]),
    ['a Read deny with ".." after a glob', { permissions: { deny: ['Read(//srv/*/../x)'] } }],
    ['an Edit deny with an unenforceable glob', { permissions: { deny: ['Edit(//srv/*.txt)'] } }],
    ['a Write deny with an unenforceable glob', { permissions: { deny: ['Write(//srv/*.txt)'] } }],
  ];

  it.each(sandboxLayerCauses)('off: %s gives no finding and a config that is not enabled', async (_name, settings) => {
    setupMemfs({ [USER]: JSON.stringify(settings) });
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig(off);
    expect(findings).toEqual([]);
    expect(config?.enabled).toBe(false);
  });

  it('off: sandbox.enabled true is reported as declared and not applied, and Read rules add no path', async () => {
    setupMemfs({
      [USER]: JSON.stringify({ sandbox: { enabled: true }, permissions: { deny: ['Read(//srv/private/**)'] } }),
    });
    const inspection = await inspectEmbeddedAgentSandboxConfig(off);
    expect(inspection.sandboxEnabledBySettings).toBe(true);
    expect(inspection.config?.enabled).toBe(false);
    expect(inspection.config?.filesystem.denyRead).toEqual([]);
  });

  it('the declared sandbox.enabled is the highest-precedence boolean, even in a file that blocks', async () => {
    setupMemfs({
      '/project/.claude/settings.local.json': JSON.stringify({ sandbox: { enabled: false }, permissions: 1 }),
      [USER]: JSON.stringify({ sandbox: { enabled: true } }),
    });
    expect((await inspectEmbeddedAgentSandboxConfig(off)).sandboxEnabledBySettings).toBe(false);
  });

  it('off: a Bash deny in the same file still refuses the matching command', async () => {
    setupMemfs({
      [USER]: JSON.stringify({ sandbox: { enabled: 'bad' }, permissions: { deny: ['Read', 'Bash(curl:*)'] } }),
    });
    const config = await resolveEmbeddedAgentSandboxConfig(off);
    expect(checkBashPermission('curl example.com', config.bashRules).decision).toBe('blocked');
    expect(checkBashPermission('ls', config.bashRules).decision).toBe('pass');
  });

  it('off: a Bash-shaped entry that cannot be recognised still blocks', async () => {
    setupMemfs({
      [USER]: JSON.stringify({ sandbox: { enabled: 'bad' }, permissions: { deny: ['Read', 'Bash()'] } }),
    });
    const { findings, config } = await inspectEmbeddedAgentSandboxConfig(off);
    expect(findings).toMatchObject([{ class: 'blocks', entry: 'Bash()' }]);
    expect(config).toBeNull();
  });

  it('on: sandbox causes and unrecognisable file rules are findings, and enabled is applied', async () => {
    setupMemfs({ [USER]: JSON.stringify({ sandbox: { enabled: 'bad' }, permissions: { deny: ['Read'] } }) });
    const refused = await inspectEmbeddedAgentSandboxConfig(on);
    expect(refused.findings.map((f) => [f.class, f.key])).toEqual([
      ['blocks', 'sandbox.enabled'],
      ['blocks', 'permissions.deny'],
    ]);
    expect(refused.config).toBeNull();

    setupMemfs({ [USER]: JSON.stringify({ sandbox: { enabled: true } }) });
    expect((await inspectEmbeddedAgentSandboxConfig(on)).config?.enabled).toBe(true);
  });

  it('without the option, AGENT_CONSOLE_OS_SANDBOX of the server decides', async () => {
    setupMemfs({ [USER]: JSON.stringify({ sandbox: { enabled: true } }) });
    const original = serverConfig.AGENT_CONSOLE_OS_SANDBOX;
    try {
      Object.assign(serverConfig, { AGENT_CONSOLE_OS_SANDBOX: 'off' });
      expect((await resolveEmbeddedAgentSandboxConfig(opts)).enabled).toBe(false);
      Object.assign(serverConfig, { AGENT_CONSOLE_OS_SANDBOX: 'on' });
      expect((await resolveEmbeddedAgentSandboxConfig(opts)).enabled).toBe(true);
    } finally {
      Object.assign(serverConfig, { AGENT_CONSOLE_OS_SANDBOX: original });
    }
  });
});
