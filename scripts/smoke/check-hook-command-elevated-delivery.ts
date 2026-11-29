#!/usr/bin/env bun
/**
 * Real-host smoke for the delivery of repository hook commands through the
 * elevated branch of `runCallerHookCommand`.
 *
 * The elevated login shell joins its trailing arguments and re-parses them, so
 * a hook command passed as an argument loses its newlines and has `$` expanded
 * before the inner shell runs. Only a real switch to a different OS user
 * reproduces this (`shouldElevateForUser` bypasses elevation when the target is
 * the server-process user), so unit tests cannot observe it.
 *
 * Path driven, the same one the REST route and the MCP tool use: a registered
 * repository with a real `setupCommand`, then `createWorktreeWithSession` with
 * `requestUsername` = <target-user>, which runs `git worktree add` and the
 * hook as that user. The assertion reads `setupCommandResult`.
 *
 * Cases (each creates and removes its own worktree):
 *   - newline:  a two-line command prints both lines
 *   - variable: `x=assigned; echo "x=$x"` prints `x=assigned`
 *   - hook env: `$BRANCH` (exported by the server) is readable
 *   - stdin:    a command that reads stdin sees EOF and does not consume the
 *               rest of the script (the script is larger than the shell's read
 *               buffer)
 *   - control:  `id -un` prints <target-user>, so the elevated branch really ran
 *
 * Usage:
 *   bun scripts/smoke/check-hook-command-elevated-delivery.ts <target-user>
 *
 * Requirements: elevation privilege for <target-user>, a real OS user other
 * than the invoking one, sharing a group with the invoking user (the scratch
 * repository and data root are group-accessible). Run inside the verification
 * container: it appends the scratch repository to <target-user>'s global
 * `safe.directory` list.
 *
 * Exit codes: 0 all assertions passed; 1 an assertion failed; 2 bad usage or
 * the smoke could not run.
 */

import './_env.js';
import { rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

interface HookCase {
  name: string;
  setupCommand: string;
  expected: (vars: { branch: string; targetUser: string }) => string;
}

/** Larger than the shell's read buffer, so unread script bytes stay in the pipe. */
const STDIN_PADDING = ': padding-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n'.repeat(600);

export const HOOK_CASES: readonly HookCase[] = [
  {
    name: 'newline',
    setupCommand: 'echo line-one\necho line-two',
    expected: () => 'line-one\nline-two',
  },
  {
    name: 'variable',
    setupCommand: 'x=assigned; echo "x=$x"',
    expected: () => 'x=assigned',
  },
  {
    name: 'hook-env',
    setupCommand: 'echo "branch=$BRANCH"',
    expected: ({ branch }) => `branch=${branch}`,
  },
  {
    name: 'stdin',
    setupCommand: `cat | wc -l\n${STDIN_PADDING}echo after`,
    expected: () => '0\nafter',
  },
  {
    name: 'control-id',
    setupCommand: 'id -un',
    expected: ({ targetUser }) => targetUser,
  },
];

class SmokeSetupError extends Error {}

async function main(): Promise<void> {
  process.chdir('/');

  const targetUser = process.argv[2];
  if (!targetUser) {
    console.error('usage: bun scripts/smoke/check-hook-command-elevated-delivery.ts <target-user>');
    process.exit(2);
  }
  // `os.userInfo()` can report 'unknown' under `docker compose exec --user`,
  // so ask `id` which user this process is.
  const invokingUser = Bun.spawnSync(['id', '-un']).stdout.toString().trim() || os.userInfo().username;
  if (invokingUser === targetUser) {
    console.error(`cannot run: <target-user> '${targetUser}' is the invoking user, so nothing would be elevated`);
    process.exit(2);
  }

  // Must be set before any module that reads the server config is loaded.
  process.env.AUTH_MODE = 'multi-user';

  const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
  const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
  const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');

  let ctx: AppContext | undefined;
  let home: string | undefined;
  let prevUmask: number | undefined;
  let scratchParent: string | undefined;
  let failures = 0;

  try {
    const homeResult = await createDisposableMultiUserHome('ac-hook-delivery-smoke-');
    if (!homeResult.ok) throw new SmokeSetupError(homeResult.reason);
    home = homeResult.path;
    prevUmask = homeResult.prevUmask;
    process.env.AGENT_CONSOLE_HOME = home;

    ctx = await createTestContext();

    scratchParent = path.join(os.tmpdir(), `ac-hook-delivery-repo-${crypto.randomUUID()}`);
    const scratch = await createScratchGitRepo({ parentDir: scratchParent, name: 'repo-' });
    // `git worktree add` runs as the target user and must read objects and
    // write `.git/worktrees/`; group access only, never world-writable.
    Bun.spawnSync(['chmod', '-R', 'g+rwX', scratch.dir]);
    const registered = await ctx.repositoryManager.registerRepository(scratch.dir);

    for (const hookCase of HOOK_CASES) {
      const branch = `smoke-${hookCase.name}`;
      const repo = await ctx.repositoryManager.updateRepository(registered.id, {
        setupCommand: hookCase.setupCommand,
      });
      if (!repo) throw new SmokeSetupError('repository disappeared while setting setupCommand');

      const result = await createWorktreeWithSession(
        {
          repoPath: repo.path,
          repoId: repo.id,
          setupCommand: repo.setupCommand,
          branch,
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          requestUsername: targetUser,
        },
        ctx.sessionManager,
        ctx.worktreeService,
      );
      if (!result.success || !result.worktree || !result.setupCommandResult) {
        throw new SmokeSetupError(`case ${hookCase.name}: worktree creation did not run the hook: ${result.error}`);
      }

      const hook = result.setupCommandResult;
      const actual = (hook.output ?? '').trim();
      const expected = hookCase.expected({ branch, targetUser });
      if (hook.success && actual === expected) {
        console.log(`  OK    ${hookCase.name}: ${JSON.stringify(actual)}`);
      } else {
        failures++;
        console.log(
          `  FAIL  ${hookCase.name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` +
            ` (success=${hook.success}, error=${JSON.stringify(hook.error)})`,
        );
      }

      await ctx.worktreeService.removeWorktree(repo.path, result.worktree.path, true, targetUser);
    }
  } catch (err) {
    console.error(`COULD NOT RUN: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 2;
  } finally {
    if (ctx) await shutdownAppContext(ctx).catch((err) => console.warn('shutdown failed', err));
    if (prevUmask !== undefined) process.umask(prevUmask);
    // Best-effort: both are disposable directories under the temp dir.
    for (const dir of [home, scratchParent]) {
      if (dir) await rm(dir, { recursive: true, force: true }).catch((err) => console.warn('cleanup failed', err));
    }
  }

  if (process.exitCode === 2) process.exit(2);
  console.log(failures === 0 ? 'PASSED: all hook delivery cases' : `FAILED: ${failures} case(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

if (import.meta.main) {
  // A failure before `main`'s own `try` (a module that does not load) is also
  // "could not run", not an assertion failure.
  main().catch((err) => {
    console.error(`COULD NOT RUN: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
