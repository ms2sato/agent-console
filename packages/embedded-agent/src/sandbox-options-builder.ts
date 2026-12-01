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
import { applyHardeningOverlays, GIT_LOCATION_ENV_VARS, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

/** The real `git` result this module needs: stdout (trimmed) and the git failure shape, if any. */
interface GitRevParseImpl {
  (args: string[], cwd: string): Promise<string>;
}

/** Thrown by {@link defaultGitRevParse} on a non-"not a git repository" git failure. */
export class SandboxGitResolutionError extends Error {}

const NOT_A_GIT_REPOSITORY_RE = /fatal: not a git repository/;

async function defaultGitRevParse(args: string[], cwd: string): Promise<string> {
  // `LC_ALL`/`LANGUAGE: 'C'` (CodeRabbit finding, #2364; same convention
  // `packages/server/src/lib/git.ts`'s `exportRepoTreeAtRef` already uses
  // for its own stderr-text-reading git spawn): without this, a translated
  // `LANG`/`LC_ALL` in the parent environment can translate git's `fatal:
  // not a git repository` message, breaking the English-only
  // `NOT_A_GIT_REPOSITORY_RE` match below and making a legitimate non-repo
  // `cwd` throw `SandboxGitResolutionError` instead of degrading to
  // home-only overlays.
  //
  // `GIT_LOCATION_ENV_VARS` stripped (CodeRabbit MAJOR, #2364): spreading
  // the full parent `process.env` as-is can carry `GIT_DIR`/`GIT_WORK_TREE`/
  // etc. from an unrelated source, which would make this `git rev-parse`
  // resolve against THAT location instead of `cwd`'s real repository --
  // producing wrong overlay-2 denials, up to and including omitting the
  // real worktree's redirect file entirely (the same bug class the
  // `--show-toplevel` anchoring fix (`resolveGitDirs`, below) closed,
  // reached through a different cause).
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
 * (`git rev-parse --show-toplevel`), never on `cwd` directly.** A CodeRabbit
 * MAJOR finding on #2364 (confirmed applicable to the already-merged
 * gateway code too, fixed in the same PR) found the earlier
 * `cwd`-anchored derivation wrong in general: nothing guarantees `cwd` IS
 * the worktree's own top level for every caller of this module (today's
 * one caller, `main.ts`, always passes `session.locationPath`, which for a
 * worktree session happens to equal the top level by construction -- but
 * this function must not rely on that). The real `gitdir:` redirect file
 * always lives at `<worktree-root>/.git`, so deriving it from any `cwd`
 * below the root named a path that does not exist, leaving the real
 * redirect file unprotected.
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
 * **Also always sets `network.allowAllUnixSockets: false`,
 * `network.allowLocalBinding: false`, and `filesystem.disabled: false`
 * explicitly (Orchestrator directive, #2364).** "Not writing a key" and
 * "explicitly writing `false`" are NOT the same thing under this engine's
 * `settingSources: ['user', 'local']`: the SDK's own native settings
 * loading can set any of these three from a `user`-scope (or, for
 * `allowLocalBinding`, `local`-scope too -- the vendored `sdk.d.ts` states
 * no scope restriction for it) `settings.json`'s `sandbox.*` block, same
 * mechanism D1 measured for other fields, and leaving the key absent from
 * THIS object gives that settings-sourced value nothing to be overridden
 * by. `filesystem.disabled` is the most severe of the three if left
 * unset -- the vendored `sdk.d.ts` documents it as reachable from `user`
 * settings specifically, and as `true` it "skip[s] filesystem isolation
 * entirely" (network/seccomp stay on, but every `denyRead`/`denyWrite` this
 * function computes would be silently dropped). Measured (zero-cost stub
 * harness, `probe-sdk-sandbox-settings-interaction.ts --d2`): a user
 * settings override of each of the three reaches the live sandbox when
 * `Options.sandbox` leaves the key unset (the leak), and is contained when
 * this function's explicit `false` is present (the fix) -- see
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR D2" section for
 * both readings.
 *
 * **Also always sets `network.strictAllowlist: true` (Orchestrator
 * directive, #2364) -- a DIFFERENT mechanism than the three above.** The
 * three above close a LEAK (a settings-sourced override reaching the live
 * sandbox when our own key is absent); `strictAllowlist` is what makes
 * `allowedDomains` itself FUNCTION as a restriction AT ALL, regardless of
 * any override. Measured directly (zero-cost stub harness, same `--d2`
 * domain negative control cited above): with `strictAllowlist` unset, a
 * domain excluded from `allowedDomains` was STILL reachable -- `allowedDomains`
 * imposed no restriction whatsoever, not merely a widenable one. `--m1`'s
 * own hand-built `Options.sandbox` literal (`sandboxBlock()`) had always
 * set this field, so its OWN domain-restriction measurements were never
 * affected -- the gap was specific to this function never carrying it
 * through to the live sandbox. In the interactive TUI, a connection
 * attempt to a non-allowlisted domain is normally routed to a permission
 * PROMPT ("ask the human"); this engine's `permissionMode:
 * 'bypassPermissions'` auto-approves every such prompt, which is what
 * turned "ask" into "silently allow" for Bash-originated network calls --
 * the opposite of the headless default this field restores (separately
 * confirmed: a real, non-interactive `claude -p` session was measured
 * refusing an out-of-allowlist domain outright, RC 56 -- deny-by-default
 * is the correct headless behavior, matching what the TUI's own
 * permission model intends when nobody is present to answer the prompt).
 * Scope, confirmed by probe (not merely reasoned): this change is Bash-
 * subprocess-only -- the embedded agent's own Anthropic API traffic and
 * its MCP traffic both happen in the parent SDK process, outside the
 * sandboxed Bash tool entirely, and were measured unaffected by this field
 * (a scripted turn still completes normally, reaching the stub Anthropic
 * API, in the SAME session where a Bash-originated non-allowlisted domain
 * is denied).
 *
 * **The remaining boolean fields `SandboxSettingsSchema` declares --
 * `autoAllowBashIfSandboxed`, `network.allowManagedDomainsOnly`, and
 * `filesystem.allowManagedReadPathsOnly` -- are deliberately left unset,
 * each for a reason read from the vendored `sdk.d.ts`'s own prose, not
 * assumed:**
 * - `autoAllowBashIfSandboxed` governs whether a sandboxed Bash command
 *   still shows a PERMISSION PROMPT -- this engine's `permissionMode:
 *   'bypassPermissions'` (`buildOptions()`, sdk-engine.ts) already
 *   suppresses every tool's permission prompt unconditionally, so this
 *   field has no OS-level filesystem/network effect to widen regardless of
 *   its value.
 * - `network.allowManagedDomainsOnly` and `filesystem.allowManagedReadPathsOnly`
 *   both narrow (restrict to a managed-settings-declared list), never
 *   widen, AND both are documented as taking effect only "when true (and
 *   set in managed settings)" -- a scope this engine's fixed
 *   `settingSources: ['user', 'local']` never includes (confirmed by
 *   reading `buildOptions()`'s literal array, not merely assumed), so
 *   neither field is reachable by anything this engine's own settings
 *   loading would ever read.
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
      // Closes a settings-sourced widen (see this function's own doc
      // comment): `true` here "skip[s] filesystem isolation entirely".
      disabled: false,
    },
    network: {
      allowedDomains: hardened.network.allowedDomains,
      deniedDomains: hardened.network.deniedDomains,
      // Both close a settings-sourced widen (see this function's own doc
      // comment) -- neither is narrowed by our own config, so both are
      // explicit regardless of `config`'s own fields.
      allowAllUnixSockets: false,
      allowLocalBinding: false,
      // Set unconditionally (Orchestrator directive, #2364): without this,
      // `allowedDomains` above is NOT a restrictive allowlist at all --
      // every domain is reachable from the sandboxed Bash tool regardless
      // of `allowedDomains`'s own contents. Measured directly (zero-cost
      // stub harness, `probe-sdk-sandbox-settings-interaction.ts --d2`'s
      // domain negative control): a domain excluded from `allowedDomains`
      // was STILL reachable with this field unset, and correctly denied
      // once it was set (`--m1`'s own hand-built `Options.sandbox`
      // literal, `sandboxBlock()`, already relied on this -- this function
      // had simply never carried it through). In the interactive TUI, an
      // out-of-allowlist domain is normally routed to a permission
      // PROMPT; this engine's `permissionMode: 'bypassPermissions'`
      // (`buildOptions()`, sdk-engine.ts) auto-approves every such prompt
      // with nobody to ask, which silently turned "ask" into "allow" for
      // Bash-originated network calls -- the opposite of the headless
      // default this field restores (a real, non-interactive `claude -p`
      // session was separately measured refusing an out-of-allowlist
      // domain outright, confirming deny-by-default is the correct
      // headless behavior, not an escalation beyond what the TUI's own
      // permission model intends).
      strictAllowlist: true,
    },
  };
}
