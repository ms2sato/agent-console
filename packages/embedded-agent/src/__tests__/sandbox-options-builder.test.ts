import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as path from 'node:path';
import { buildSandboxOptions, SandboxGitResolutionError } from '../sandbox-options-builder.js';
import { SandboxGitResolutionError as SandboxGitResolutionErrorFromResolver } from '../sandbox-context-resolver.js';
import { resolveSrtConfigScratchDir } from '../sandbox-srt-wrap.js';
import { GIT_LOCATION_ENV_VARS, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

const dirs: string[] = [];

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * This test's own `git init`/`commit`/`worktree add` setup calls must never
 * inherit the operator's real `~/.gitconfig` (per `testing.md`'s "Scratch
 * Git Repositories" section -- a host with commit signing enabled would
 * otherwise fail the setup commit before the code under test is ever
 * reached). `createScratchGitRepo` lives in `packages/server/src/__tests__/`
 * and is not reachable from this package: a cross-package import from
 * `packages/embedded-agent/src` into `packages/server/src` fails
 * TypeScript's TS6059 (outside this package's own `tsconfig.json`
 * `rootDir`), confirmed by attempting it directly rather than assumed.
 * This is the documented inline fallback, allowlisted in
 * `scripts/smoke/__tests__/scratch-git-hermeticity.test.ts`.
 */
async function isolatedGitEnv(): Promise<Record<string, string>> {
  const configDir = await mkTmp('sandbox-options-gitconfig-');
  const configPath = path.join(configDir, 'gitconfig');
  await writeFile(configPath, '[user]\n\tname = test\n\temail = test@example.com\n');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GIT_CONFIG_GLOBAL: configPath,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  // Strip GIT_LOCATION_ENV_VARS (CodeRabbit finding, PR #2364): without
  // this, a value this TEST PROCESS itself inherited (GIT_DIR/
  // GIT_WORK_TREE/etc.) would reach this fixture's own `git init`/`git
  // commit`/`git worktree add` setup calls, confounding the fixture
  // construction before `buildSandboxOptions()` is ever called -- the same
  // leak this whole file exists to test, now against the test's own
  // setup rather than the production call under test.
  for (const key of GIT_LOCATION_ENV_VARS) delete env[key];
  // Strip command-scope config-injection vars too (CodeRabbit finding,
  // PR #2364 4th review): `GIT_CONFIG_COUNT` + `GIT_CONFIG_KEY_n`/
  // `GIT_CONFIG_VALUE_n` is a SEPARATE, higher-precedence mechanism than
  // `GIT_CONFIG_GLOBAL` (git's own docs: these "override values in
  // configuration files"), so an inherited triple could re-enable
  // `commit.gpgsign` or similar regardless of the scratch config this
  // fixture writes above -- `GIT_CONFIG`/`GIT_CONFIG_PARAMETERS` are the
  // older single-value forms of the same hazard. Mirrors
  // `packages/server/src/__tests__/utils/scratch-git.ts`'s
  // `sanitizeInheritedGitEnv`'s exact scrub list for these keys (that
  // helper is not importable from this package -- TS6059, see this
  // file's own header comment -- hence the inline duplication).
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG' || key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CONFIG_COUNT') {
      delete env[key];
    } else if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

function emptyConfig(): EmbeddedAgentSandboxConfig {
  return {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

const HOME = '/home/sandbox-test-user';

describe('buildSandboxOptions', () => {
  it('returns undefined and attempts no git resolution when config is null', async () => {
    let gitCalled = false;
    const result = await buildSandboxOptions(null, '/does/not/matter', {
      homeDirImpl: () => HOME,
      gitRevParseImpl: async () => {
        gitCalled = true;
        return '';
      },
    });
    expect(result).toBeUndefined();
    expect(gitCalled).toBe(false);
  });

  // Layer 2 PR F3a (#2371): a non-null config with `enabled: false` (the
  // server now sends this shape instead of collapsing it to `null`) must
  // still return `undefined`, attempting no git resolution -- same
  // contract as the `config === null` case above. Polarity: removing the
  // `|| !config.enabled` check from `buildSandboxOptions` makes this test
  // fail (it would instead attempt git resolution and return a
  // `SandboxSettings` object).
  it('returns undefined and attempts no git resolution when config is non-null but enabled is false', async () => {
    let gitCalled = false;
    const result = await buildSandboxOptions(
      { ...emptyConfig(), enabled: false },
      '/does/not/matter',
      {
        homeDirImpl: () => HOME,
        gitRevParseImpl: async () => {
          gitCalled = true;
          return '';
        },
      },
    );
    expect(result).toBeUndefined();
    expect(gitCalled).toBe(false);
  });

  it('always sets enabled/failIfUnavailable/allowUnsandboxedCommands/allowAllUnixSockets/allowLocalBinding/filesystem.disabled/strictAllowlist regardless of input (Orchestrator directive, #2364 -- closes a settings-sourced widen and a missing-enforcement gap)', async () => {
    const dir = await mkTmp('sandbox-options-plain-');
    const env = await isolatedGitEnv();
    const init = Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
    expect(init.exitCode).toBe(0);

    const result = await buildSandboxOptions(emptyConfig(), dir, { homeDirImpl: () => HOME });
    expect(result).toBeDefined();
    expect(result!.enabled).toBe(true);
    expect(result!.failIfUnavailable).toBe(true);
    expect(result!.allowUnsandboxedCommands).toBe(false);
    // "Not writing a key" and "explicitly writing false" are NOT the same
    // thing under settingSources: ['user', 'local'] -- these three must be
    // EXPLICITLY false, not merely absent, so a user-scope settings.json
    // override of any of them has nothing to win against.
    expect(result!.network?.allowAllUnixSockets).toBe(false);
    expect(result!.network?.allowLocalBinding).toBe(false);
    expect(result!.filesystem?.disabled).toBe(false);
    // Without this, allowedDomains is not a restriction at all (measured,
    // PR #2364 3rd review's domain negative control).
    expect(result!.network?.strictAllowlist).toBe(true);
  });

  it('a plain clone gets home overlays but no git-redirect-file overlay', async () => {
    const dir = await mkTmp('sandbox-options-plain-clone-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });

    const result = await buildSandboxOptions(emptyConfig(), dir, { homeDirImpl: () => HOME });
    expect(result!.filesystem?.denyRead).toContain(path.join(HOME, '.claude.json'));
    expect(result!.filesystem?.denyRead).toContain(path.join(HOME, '.ssh'));
    // Plain clone: gitDir === <cwd>/.git, so the redirect-file overlay must
    // be absent (denying it would deny the real objects/refs directory).
    expect(result!.filesystem?.denyWrite).not.toContain(path.join(dir, '.git'));
    // But the real git-common-dir overlay paths ARE present.
    expect(result!.filesystem?.denyWrite).toContain(path.join(dir, '.git', 'hooks'));
    expect(result!.filesystem?.denyWrite).toContain(path.join(dir, '.git', 'config'));
  });

  it('a linked worktree gets the gitdir-redirect-file overlay denied, and its shared hooks/config live in the MAIN repo dir', async () => {
    const mainDir = await mkTmp('sandbox-options-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    // A commit is required before `git worktree add` can create a new branch worktree.
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-options-worktree-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'wt-branch', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);

    const result = await buildSandboxOptions(emptyConfig(), worktreeDir, { homeDirImpl: () => HOME });
    // The redirect file IS denied for a linked worktree.
    expect(result!.filesystem?.denyWrite).toContain(path.join(worktreeDir, '.git'));
    // The shared hooks/config live under the MAIN repo's .git, not the worktree's own.
    expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'hooks'));
    expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'config'));
  });

  it('a SUBDIRECTORY of a linked worktree gets the gitdir-redirect-file overlay denied, anchored on the real worktree ROOT -- not the subdirectory (CodeRabbit MAJOR, PR #2364)', async () => {
    // The redirect file must be anchored on the real worktree top level
    // (`git rev-parse --show-toplevel`), never on `cwd` directly -- this
    // is the regression the MAJOR finding's fix closes. Production always
    // passes `session.locationPath` (the worktree root) as `cwd` today,
    // so this case exercises a `cwd` this module must not assume equals
    // the top level.
    const mainDir = await mkTmp('sandbox-options-main-sub-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-options-worktree-sub-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'wt-branch-sub', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);
    const subDir = path.join(worktreeDir, 'subdir');
    await Bun.$`mkdir -p ${subDir}`.quiet();

    const result = await buildSandboxOptions(emptyConfig(), subDir, { homeDirImpl: () => HOME });
    // The REAL redirect file, at the worktree ROOT.
    expect(result!.filesystem?.denyWrite).toContain(path.join(worktreeDir, '.git'));
    // The WRONG, subdirectory-anchored path the pre-fix bug would have
    // denied instead -- must NOT appear.
    expect(result!.filesystem?.denyWrite).not.toContain(path.join(subDir, '.git'));
    // The shared hooks/config still resolve to the MAIN repo's .git.
    expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'hooks'));
    expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'config'));
  });

  it('a SUBDIRECTORY of a PLAIN clone (no linked worktree) still resolves no redirect-file overlay, anchored on the real root -- not accidentally null via the wrong subdirectory-relative path', async () => {
    const dir = await mkTmp('sandbox-options-plain-sub-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
    const subDir = path.join(dir, 'subdir');
    await Bun.$`mkdir -p ${subDir}`.quiet();

    const result = await buildSandboxOptions(emptyConfig(), subDir, { homeDirImpl: () => HOME });
    expect(result!.filesystem?.denyWrite).not.toContain(path.join(dir, '.git'));
    expect(result!.filesystem?.denyWrite).not.toContain(path.join(subDir, '.git'));
    // The real git-common-dir overlay paths still resolve to the real root.
    expect(result!.filesystem?.denyWrite).toContain(path.join(dir, '.git', 'hooks'));
    expect(result!.filesystem?.denyWrite).toContain(path.join(dir, '.git', 'config'));
  });

  it('ignores GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE/GIT_CEILING_DIRECTORIES/GIT_OBJECT_DIRECTORY set in the environment -- git-dir resolution stays anchored on the real cwd, not an env-redirected decoy repository (CodeRabbit MAJOR, #2364)', async () => {
    const mainDir = await mkTmp('sandbox-options-envleak-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-options-envleak-worktree-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'wt-branch-envleak', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);

    // A completely unrelated decoy repository. If GIT_DIR/GIT_WORK_TREE/
    // GIT_COMMON_DIR were honored by the real git rev-parse spawn, the
    // resolution would redirect here instead of worktreeDir's real
    // repository.
    const decoyDir = await mkTmp('sandbox-options-envleak-decoy-');
    Bun.spawnSync(['git', 'init'], { cwd: decoyDir, env, stdout: 'ignore', stderr: 'ignore' });

    const saved: Record<string, string | undefined> = {};
    const poison: Record<string, string> = {
      GIT_DIR: path.join(decoyDir, '.git'),
      GIT_WORK_TREE: decoyDir,
      GIT_COMMON_DIR: path.join(decoyDir, '.git'),
      GIT_INDEX_FILE: path.join(decoyDir, '.git', 'index'),
      GIT_CEILING_DIRECTORIES: decoyDir,
      GIT_OBJECT_DIRECTORY: path.join(decoyDir, '.git', 'objects'),
    };
    for (const [key, value] of Object.entries(poison)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      const result = await buildSandboxOptions(emptyConfig(), worktreeDir, { homeDirImpl: () => HOME });
      // Still anchored on the REAL worktree, not the decoy.
      expect(result!.filesystem?.denyWrite).toContain(path.join(worktreeDir, '.git'));
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'hooks'));
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'config'));
      // The decoy must never appear anywhere in the result.
      const denyWriteText = JSON.stringify(result!.filesystem?.denyWrite ?? []);
      expect(denyWriteText).not.toContain(decoyDir);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('GIT_CEILING_DIRECTORIES specifically: a subdirectory below the worktree root, ceiling set to the root itself, still resolves via the stripped env (CodeRabbit finding, PR #2364 2nd review)', async () => {
    // The combined test above sets cwd AT the worktree root and the
    // ceiling at an unrelated decoy -- discovery from the root never
    // needs to traverse the ceiling to find the repo it is already
    // standing in, so that case cannot actually tell a working strip
    // apart from a no-op one for THIS variable specifically. This test
    // starts BELOW the root and points the ceiling AT the root, the one
    // shape where the ceiling variable can genuinely block discovery.
    const mainDir = await mkTmp('sandbox-options-ceiling-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);
    const worktreeDir = await mkTmp('sandbox-options-ceiling-worktree-');
    await rm(worktreeDir, { recursive: true, force: true });
    dirs.pop();
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'wt-branch-ceiling', worktreeDir], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    dirs.push(worktreeDir);
    expect(add.exitCode).toBe(0);
    const subDir = path.join(worktreeDir, 'subdir');
    await Bun.$`mkdir -p ${subDir}`.quiet();

    const saved = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = worktreeDir;
    try {
      // Sanity / positive control FIRST: confirm plain git, with this
      // exact ceiling override in place, genuinely CANNOT discover the
      // worktree from the subdirectory -- this is what makes the
      // variable's danger real, not assumed from documentation.
      const sanity = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
        cwd: subDir,
        // LC_ALL/LANGUAGE: 'C' (CodeRabbit finding, PR #2364 5th review):
        // without this, a translated git locale on the host could
        // translate "not a git repository" below, failing this sanity
        // check before buildSandboxOptions() is ever exercised --
        // mirrors sandbox-options-builder.ts's own diagnostic spawn.
        env: { ...env, GIT_CEILING_DIRECTORIES: worktreeDir, LC_ALL: 'C', LANGUAGE: 'C' },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      expect(sanity.exitCode).not.toBe(0);
      expect(sanity.stderr.toString()).toContain('not a git repository');

      // Now confirm the mapper (which strips the var before its own
      // internal git rev-parse spawns) finds the worktree anyway.
      const result = await buildSandboxOptions(emptyConfig(), subDir, { homeDirImpl: () => HOME });
      expect(result!.filesystem?.denyWrite).toContain(path.join(worktreeDir, '.git'));
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'hooks'));
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'config'));
    } finally {
      if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = saved;
    }
  });

  it('GIT_OBJECT_DIRECTORY specifically: pointed at a NONEXISTENT path alone (none of the other five vars set), the mapper still finds the real repository (CodeRabbit finding, PR #2364 4th review)', async () => {
    // The combined test above points GIT_OBJECT_DIRECTORY at an EXISTING,
    // valid objects directory (the decoy repo's own, since the decoy is a
    // real `git init`'d repo) -- git's own discovery check accepts an
    // accessible object-directory override, so that case would pass
    // identically even if the mapper retained GIT_OBJECT_DIRECTORY while
    // stripping the other five (its own coverage rides on theirs, not on
    // itself). A NONEXISTENT object directory is the shape that actually
    // makes git misreport a valid repository as absent -- measured
    // directly below, matching this module's own fail-open concern.
    const mainDir = await mkTmp('sandbox-options-objdir-main-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: mainDir, env, stdout: 'ignore', stderr: 'ignore' });
    const commit = Bun.spawnSync(['git', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: mainDir,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(commit.exitCode).toBe(0);

    const nonexistentObjectDir = path.join(mainDir, 'does-not-exist-objects');
    const saved = process.env.GIT_OBJECT_DIRECTORY;
    process.env.GIT_OBJECT_DIRECTORY = nonexistentObjectDir;
    try {
      // Sanity / positive control FIRST: confirm plain git, with ONLY
      // this override in place, genuinely misreports the valid repository
      // as absent -- measured, not assumed from the module's own doc
      // comment.
      const sanity = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
        cwd: mainDir,
        // LC_ALL/LANGUAGE: 'C' -- same reasoning as the GIT_CEILING_DIRECTORIES
        // sanity check above (CodeRabbit finding, PR #2364 5th review).
        env: { ...env, GIT_OBJECT_DIRECTORY: nonexistentObjectDir, LC_ALL: 'C', LANGUAGE: 'C' },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      expect(sanity.exitCode).not.toBe(0);
      expect(sanity.stderr.toString()).toContain('not a git repository');

      // Now confirm the mapper (which strips GIT_OBJECT_DIRECTORY
      // specifically before its own internal git rev-parse spawns) still
      // finds the real repository's git metadata.
      const result = await buildSandboxOptions(emptyConfig(), mainDir, { homeDirImpl: () => HOME });
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'hooks'));
      expect(result!.filesystem?.denyWrite).toContain(path.join(mainDir, '.git', 'config'));
    } finally {
      if (saved === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
      else process.env.GIT_OBJECT_DIRECTORY = saved;
    }
  });

  it('"not a git repository" results in no git overlay at all, but home overlays still apply, and the function does not throw', async () => {
    const dir = await mkTmp('sandbox-options-no-git-');
    const result = await buildSandboxOptions(emptyConfig(), dir, { homeDirImpl: () => HOME, env: {} });
    expect(result).toBeDefined();
    expect(result!.filesystem?.denyRead).toContain(path.join(HOME, '.claude.json'));
    expect(result!.filesystem?.denyRead).toContain(path.join(HOME, '.ssh'));
    // No git-related paths should appear -- but Major 2's own known root
    // (PR E's `resolveSrtConfigScratchDir()`) always does, regardless of
    // git state.
    expect(result!.filesystem?.denyWrite ?? []).toEqual([resolveSrtConfigScratchDir()]);
  });

  it('a git failure that is NOT "not a git repository" throws', async () => {
    const dir = await mkTmp('sandbox-options-git-failure-');
    await expect(
      buildSandboxOptions(emptyConfig(), dir, {
        homeDirImpl: () => HOME,
        gitRevParseImpl: async () => {
          throw new SandboxGitResolutionError('git rev-parse failed (exit 128): some other fatal error');
        },
      }),
    ).rejects.toThrow(SandboxGitResolutionError);
  });

  // Finding 3 (Overlay 4), widened by a second CodeRabbit round ("Major 2"):
  // `Options.sandbox` is handed to the SDK in-process and never written to
  // a shared file on disk ITSELF, but this engine's subprocess shares its
  // OS user's filesystem with PR E's openai-api engine and the gateway,
  // BOTH of which DO write a shared, fixed config-scratch root -- so this
  // function now ALWAYS denies PR E's own known root
  // (`resolveSrtConfigScratchDir()`, same package, imported directly), and
  // ALSO denies the gateway's own known root when it is passed through the
  // spawn env (`SANDBOX_GATEWAY_SCRATCH_DIR`), while omitting
  // it (degraded, not broken) when that env var is absent.
  it('always denies PR E\'s own known scratch root, and the gateway\'s too when the env var is present', async () => {
    const dir = await mkTmp('sandbox-options-scratch-dir-with-gateway-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
    const gatewayScratchDir = '/var/lib/agent-console/sandbox-configs';

    const result = await buildSandboxOptions(emptyConfig(), dir, {
      homeDirImpl: () => HOME,
      env: { SANDBOX_GATEWAY_SCRATCH_DIR: gatewayScratchDir },
    });
    expect(result!.filesystem?.denyWrite).toContain(resolveSrtConfigScratchDir());
    expect(result!.filesystem?.denyWrite).toContain(gatewayScratchDir);
    expect(result!.filesystem?.denyWrite).toEqual([
      path.join(dir, '.git', 'hooks'),
      path.join(dir, '.git', 'config'),
      path.join(dir, '.git', 'config.worktree'),
      resolveSrtConfigScratchDir(),
      gatewayScratchDir,
    ]);
  });

  it('omits the gateway root (not an error) when the env var is absent, but still denies PR E\'s own known root', async () => {
    const dir = await mkTmp('sandbox-options-no-scratch-dir-');
    const env = await isolatedGitEnv();
    Bun.spawnSync(['git', 'init'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });

    const result = await buildSandboxOptions(emptyConfig(), dir, { homeDirImpl: () => HOME, env: {} });
    expect(result!.filesystem?.denyWrite).toEqual([
      path.join(dir, '.git', 'hooks'),
      path.join(dir, '.git', 'config'),
      path.join(dir, '.git', 'config.worktree'),
      resolveSrtConfigScratchDir(),
    ]);
  });

  // Decision 1 (Issue #2365): this module's own `SandboxGitResolutionError`
  // export is now a RE-EXPORT of `sandbox-context-resolver.ts`'s class,
  // not a second, independently-declared class with the same name. A
  // regression here (e.g. a future edit that re-declares
  // `class SandboxGitResolutionError extends Error {}` locally instead of
  // re-exporting) would still pass every other test in this file -- the
  // thrown-error tests above only assert `instanceof` against THIS
  // module's own binding, so a wrong-but-same-named class would satisfy
  // them identically. Only a reference-identity check catches it.
  it('re-exports the IDENTICAL SandboxGitResolutionError class as sandbox-context-resolver.ts, not a second class with the same name', () => {
    expect(SandboxGitResolutionError).toBe(SandboxGitResolutionErrorFromResolver);
  });
});
