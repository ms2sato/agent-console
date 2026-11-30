/**
 * Builds the SDK's own `Options.sandbox` (`SandboxSettings`) from a
 * server-resolved {@link EmbeddedAgentSandboxConfig}, for the claude-sdk
 * engine's own `Bash` tool (Layer 2 PR D2, #2359). See
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR D2" section for
 * the measurement this implements.
 *
 * Unlike the gateway's own mapper
 * (`packages/server/src/services/embedded-agent-sandbox-runtime.ts`), this
 * module resolves `homeDir` and the git common/worktree directories ITSELF
 * -- the subprocess already runs as the correct target OS user for its
 * whole life (no cross-process elevation needed here; see
 * `sdk-engine.ts`'s `spawnClaudeCodeProcess` doc comment and D1
 * Measurement 3 items 1-2), so a local `os.homedir()` / `git rev-parse` is
 * already correct, with none of the "resolved by the wrong process" bug
 * the gateway's own Overlay 3 had to fix.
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
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { applyHardeningOverlays, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

/** The real `git` result this module needs: stdout (trimmed) and the git failure shape, if any. */
interface GitRevParseImpl {
  (args: string[], cwd: string): Promise<string>;
}

/** Thrown by {@link defaultGitRevParse} on a non-"not a git repository" git failure. */
export class SandboxGitResolutionError extends Error {}

const NOT_A_GIT_REPOSITORY_RE = /fatal: not a git repository/;

async function defaultGitRevParse(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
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
 * "not a git repository" detection), re-implemented locally since this is a
 * different package with no access to the server's `lib/git.ts`.
 */
async function resolveGitDirs(cwd: string, gitRevParse: GitRevParseImpl): Promise<ResolvedGitDirs> {
  let commonDirRaw: string;
  let gitDirRaw: string;
  try {
    [commonDirRaw, gitDirRaw] = await Promise.all([
      gitRevParse(['rev-parse', '--git-common-dir'], cwd),
      gitRevParse(['rev-parse', '--git-dir'], cwd),
    ]);
  } catch (error) {
    if (error instanceof NotAGitRepositoryError) {
      return { gitCommonDir: null, gitDir: null, gitRedirectFile: null };
    }
    throw error;
  }
  const gitCommonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(cwd, commonDirRaw);
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(cwd, gitDirRaw);
  // Only a LINKED worktree has `<cwd>/.git` as a `gitdir:` redirect FILE
  // rather than the real git directory -- see the shared hardening core's
  // doc comment for why a plain clone must never deny this path.
  const cwdDotGit = path.join(cwd, '.git');
  const gitRedirectFile = gitDir !== cwdDotGit ? cwdDotGit : null;
  return { gitCommonDir, gitDir, gitRedirectFile };
}

/** DI seams for tests; both default to real implementations. */
export interface BuildSandboxOptionsDeps {
  /** Defaults to a real `os.homedir()` call. */
  homeDirImpl?: () => string;
  /** Defaults to a real `git` subprocess spawn via `Bun.spawn`. */
  gitRevParseImpl?: GitRevParseImpl;
}

/**
 * Maps a resolved {@link EmbeddedAgentSandboxConfig} to the SDK's
 * `Options.sandbox` shape, or returns `undefined` when `config` is `null`
 * (sandbox disabled or unresolved -- `Options.sandbox` must then be OMITTED
 * entirely by the caller, never set to an explicit `undefined` key).
 *
 * Always sets `enabled: true`, `failIfUnavailable: true`,
 * `allowUnsandboxedCommands: false` explicitly and unconditionally,
 * regardless of `config`'s own fields (which do not even carry these three
 * -- see `EmbeddedAgentSandboxConfig`'s doc comment): D1 Measurement 1 found
 * `failIfUnavailable` already defaults fail-closed when omitted from
 * `Options.sandbox` specifically, but set explicitly anyway for clarity and
 * as a hedge against a future SDK default change; `allowUnsandboxedCommands`
 * defaults to PERMITTING a model-requested `dangerouslyDisableSandbox`
 * escape when omitted, so the explicit `false` here is load-bearing.
 *
 * Never sets `network.allowAllUnixSockets` (Overlay 1) -- the field simply
 * never appears as a write target anywhere in this function.
 */
export async function buildSandboxOptions(
  config: EmbeddedAgentSandboxConfig | null,
  cwd: string,
  deps: BuildSandboxOptionsDeps = {},
): Promise<SandboxSettings | undefined> {
  if (config === null) return undefined;

  const homeDirImpl = deps.homeDirImpl ?? os.homedir;
  const gitRevParseImpl = deps.gitRevParseImpl ?? defaultGitRevParse;

  const homeDir = homeDirImpl();
  const { gitCommonDir, gitDir, gitRedirectFile } = await resolveGitDirs(cwd, gitRevParseImpl);

  const hardened = applyHardeningOverlays(config, { homeDir, gitCommonDir, gitDir, gitRedirectFile });

  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      denyRead: hardened.filesystem.denyRead,
      allowRead: hardened.filesystem.allowRead,
      allowWrite: hardened.filesystem.allowWrite,
      denyWrite: hardened.filesystem.denyWrite,
    },
    network: {
      allowedDomains: hardened.network.allowedDomains,
      deniedDomains: hardened.network.deniedDomains,
    },
  };
}
