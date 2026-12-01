/**
 * Resolves a sandbox context (home directory, git common/worktree
 * directories, and the linked-worktree `gitdir:` redirect file) for the
 * CURRENT process's own OS user -- no elevation. Extracted from Layer 2 PR
 * D2's SDK adapter (`sandbox-options-builder.ts`) so Layer 2 PR E's
 * `srt` wrap (`sandbox-srt-wrap.ts`) can share the exact same resolution
 * logic rather than maintaining a second copy (Decision 1). See
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR E" section.
 *
 * This module (and both its callers) resolves everything AS THE CURRENT OS
 * USER -- the subprocess already runs as the correct target OS user for its
 * whole life (no cross-process elevation needed here; see
 * `sdk-engine.ts`'s `spawnClaudeCodeProcess` doc comment and D1 Measurement
 * 3 items 1-2), so a local `os.homedir()` / `git rev-parse` is already
 * correct, with none of the "resolved by the wrong process" bug the
 * gateway's own Overlay 3 had to fix.
 *
 * Fail-closed rule (mirrors `caller-command-execution.ts`'s
 * `resolveSandboxGitDirs`): "not a git repository" means no git overlay at
 * all (both `gitCommonDir` and `gitDir` resolve to `null`, and
 * `gitRedirectFile` is `null` too) -- denying a path that does not exist is
 * harmless. Any OTHER git failure (a different stderr shape, a missing
 * `git` binary) THROWS rather than silently proceeding with an unprotected
 * sandbox.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { GIT_LOCATION_ENV_VARS } from '@agent-console/shared';

/** The real `git` result this module needs: stdout (trimmed) and the git failure shape, if any. */
export interface GitRevParseImpl {
  (args: string[], cwd: string): Promise<string>;
}

/** Thrown by {@link defaultGitRevParse} on a non-"not a git repository" git failure. */
export class SandboxGitResolutionError extends Error {}

const NOT_A_GIT_REPOSITORY_RE = /fatal: not a git repository/;

async function defaultGitRevParse(args: string[], cwd: string): Promise<string> {
  // `LC_ALL`/`LANGUAGE: 'C'`: without this, a translated `LANG`/`LC_ALL` in
  // the parent environment can translate git's `fatal: not a git
  // repository` message, breaking the English-only
  // `NOT_A_GIT_REPOSITORY_RE` match below and making a legitimate non-repo
  // `cwd` throw `SandboxGitResolutionError` instead of degrading to
  // home-only overlays.
  //
  // `GIT_LOCATION_ENV_VARS` stripped: spreading the full parent
  // `process.env` as-is can carry `GIT_DIR`/`GIT_WORK_TREE`/etc. from an
  // unrelated source, which would make this `git rev-parse` resolve
  // against THAT location instead of `cwd`'s real repository.
  const env: Record<string, string | undefined> = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' };
  for (const key of GIT_LOCATION_ENV_VARS) delete env[key];
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    if (NOT_A_GIT_REPOSITORY_RE.test(stderr)) {
      throw new NotAGitRepositoryError(stderr);
    }
    throw new SandboxGitResolutionError(
      `git ${args.join(' ')} failed (exit ${exitCode}) in ${cwd}: ${stderr.trim()}`,
    );
  }
  return stdout.trim();
}

/** Internal signal for "cwd is not inside any git working tree" -- caught by {@link resolveGitDirs}, never propagated. */
class NotAGitRepositoryError extends Error {}

interface ResolvedGitDirs {
  gitCommonDir: string | null;
  gitDir: string | null;
  gitRedirectFile: string | null;
}

/**
 * Resolves `cwd`'s git common/worktree directories and the linked-worktree
 * `gitdir:` redirect file, AS THE CURRENT (already-correct) OS user -- no
 * elevation. Mirrors `caller-command-execution.ts`'s `resolveSandboxGitDirs`
 * resolution logic (absolute-path normalization, the same fail-closed
 * "not a git repository" detection, the same top-level-anchored redirect-
 * file derivation), re-implemented locally since this is a different
 * package with no access to the server's `lib/git.ts`.
 *
 * **`gitRedirectFile` is anchored on the real worktree TOP LEVEL
 * (`git rev-parse --show-toplevel`), never on `cwd` directly.** Nothing
 * guarantees `cwd` IS the worktree's own top level for every caller of this
 * module -- the real `gitdir:` redirect file always lives at
 * `<worktree-root>/.git`, so deriving it from any `cwd` below the root
 * named a path that does not exist, leaving the real redirect file
 * unprotected.
 */
async function resolveGitDirs(cwd: string, gitRevParse: GitRevParseImpl): Promise<ResolvedGitDirs> {
  let commonDirRaw: string;
  let gitDirRaw: string;
  let toplevelRaw: string;
  try {
    [commonDirRaw, gitDirRaw, toplevelRaw] = await Promise.all([
      gitRevParse(['rev-parse', '--git-common-dir'], cwd),
      gitRevParse(['rev-parse', '--git-dir'], cwd),
      gitRevParse(['rev-parse', '--show-toplevel'], cwd),
    ]);
  } catch (error) {
    if (error instanceof NotAGitRepositoryError) {
      return { gitCommonDir: null, gitDir: null, gitRedirectFile: null };
    }
    throw error;
  }
  const gitCommonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(cwd, commonDirRaw);
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(cwd, gitDirRaw);
  const toplevel = path.isAbsolute(toplevelRaw) ? toplevelRaw : path.resolve(cwd, toplevelRaw);
  // Only a LINKED worktree has `<toplevel>/.git` as a `gitdir:` redirect
  // FILE rather than the real git directory -- see the shared hardening
  // core's doc comment for why a plain clone must never deny this path.
  const toplevelDotGit = path.join(toplevel, '.git');
  const gitRedirectFile = gitDir !== toplevelDotGit ? toplevelDotGit : null;
  return { gitCommonDir, gitDir, gitRedirectFile };
}

/** The resolved sandbox context: everything both mappers (SDK, `srt`) need to apply the three hardening overlays. */
export interface SandboxContext {
  homeDir: string;
  gitCommonDir: string | null;
  gitDir: string | null;
  gitRedirectFile: string | null;
}

/** DI seams for tests; both default to real implementations. */
export interface SandboxContextResolverDeps {
  /** Defaults to a real `os.homedir()` call. */
  homeDirImpl?: () => string;
  /** Defaults to a real `git` subprocess spawn via `Bun.spawn`. */
  gitRevParseImpl?: GitRevParseImpl;
}

/**
 * Resolves the home directory and the git common/worktree/redirect-file
 * directories for `cwd`, AS THE CURRENT OS USER. Shared by D2's SDK adapter
 * (`sandbox-options-builder.ts`) and Layer 2 PR E's `srt` wrap
 * (`sandbox-srt-wrap.ts`) -- the single implementation of this resolution,
 * per Decision 1.
 */
export async function resolveSandboxContext(
  cwd: string,
  deps: SandboxContextResolverDeps = {},
): Promise<SandboxContext> {
  const homeDirImpl = deps.homeDirImpl ?? os.homedir;
  const gitRevParseImpl = deps.gitRevParseImpl ?? defaultGitRevParse;

  const homeDir = homeDirImpl();
  const { gitCommonDir, gitDir, gitRedirectFile } = await resolveGitDirs(cwd, gitRevParseImpl);

  return { homeDir, gitCommonDir, gitDir, gitRedirectFile };
}
