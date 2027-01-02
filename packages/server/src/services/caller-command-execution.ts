/**
 * Single gateway through which every caller-supplied-command-to-shell
 * execution site in the server routes. Both `spawnCallerCommand` and
 * `runCallerHookCommand` ACT on `context.sandboxConfig`: when it is
 * `{status: 'resolved', config: {enabled: true, ...}}`, the command is
 * wrapped to run inside its own per-command ASRT
 * (`@anthropic-ai/sandbox-runtime`) `srt` CLI process, per
 * `docs/design/embedded-agent-os-sandbox.md`. Both also run
 * `assertBashPermissionAllowed` against `context.bashRules` before
 * spawning anything.
 *
 * Two gateway shapes, not one, because the underlying primitives genuinely
 * differ:
 *
 * - `spawnCallerCommand` -- for `run_process` / `create_conditional_wakeup`'s
 *   periodic recheck, both of which already call the identical
 *   `SpawnAsUserFn` primitive shape (a long-lived subprocess handle the
 *   caller manages itself).
 * - `runCallerHookCommand` -- for `update_repository`'s four hook fields
 *   (`setupCommand` / `cleanupCommand` / `pauseCommand` / `resumeCommand`),
 *   a run-to-completion shape with its own elevated/non-elevated dual
 *   branch, timeout race, and process-tree kill logic. This shape has
 *   nothing in common with the subprocess-handle-returning shape above, so
 *   it is NOT unified into a single discriminated-union signature.
 *
 * `runCallerHookCommand`'s elevated/non-elevated dual branch is preserved
 * VERBATIM from the original `WorktreeService.executeHookCommand`, per
 * `.claude/rules/elevation-helpers.md`'s "Caller-side pre-filter
 * discipline": the non-elevated branch's `getCleanChildProcessEnv()` filter
 * is NOT replicated by `runAsUser`'s own non-elevated branch, so collapsing
 * the two branches would leak server env vars into hook commands.
 */
import * as os from 'node:os';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import {
  checkBashPermission,
  type BashRuleMatch,
  type EmbeddedAgentSandboxResolution,
  type HookCommandResult,
  buildSandboxRefusalText,
  buildSandboxShimArgs,
  SANDBOX_SHIM_CWD,
  type SandboxSettingsFinding,
  unresolvedSandboxResolution,
} from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { listDescendantPids, signalPids } from '../lib/process-tree.js';
import { serverConfig, resolveAsrtCliPath } from '../lib/server-config.js';
import {
  writeSandboxConfigFile,
  deleteSandboxConfigFileSafely,
  resolveSandboxConfigScratchDir,
} from '../lib/sandbox-config-file.js';
import { git, GitError } from '../lib/git.js';
import { lookupOsUser, type LookupOsUserFn } from './os-user-lookup.js';
import { getCleanChildProcessEnv } from './env-filter.js';
import { buildAsrtSandboxConfig, resolveSrtConfigScratchDirForUid } from './embedded-agent-sandbox-runtime.js';
import { resolveEmbeddedAgentSandboxConfig } from './embedded-agent-sandbox-config.js';
import {
  runAsUser,
  spawnAsUser,
  shellEscape,
  shouldElevateForUser,
  type SpawnAsUserFn,
  type SpawnAsUserOpts,
  type SpawnAsUserResult,
} from './privilege-elevation.js';

const logger = createLogger('caller-command-execution');

/**
 * The kind of worker this command string is attributed to. Says nothing about
 * whether the caller proved that identity (`CallerCommandContext.callerVerified`).
 */
export type CallerKind = 'embedded-agent' | 'terminal-agent';

/**
 * `originSessionId`'s type is a single named type alias specifically so it
 * is a one-line edit point: whether `update_repository`'s hook-field
 * authorship can be tracked accurately (vs. a documented "unattributed"
 * placeholder) is pending an Architect ruling. Do not inline
 * `string | null` elsewhere -- always reference this alias.
 */
export type CallerCommandOriginSessionId = string | null;

export interface CallerCommandContext {
  callerKind: CallerKind;
  originSessionId: CallerCommandOriginSessionId;
  /**
   * Whether the call presented a verified bearer token. Logged only. Set by
   * `run_process`; absent where the call site does not determine it.
   */
  callerVerified?: boolean;
  /**
   * Whether `originSessionId` is a designated Orchestrator of its own
   * repository at the moment this command is about to run (re-checked at
   * execution time, not cached from an earlier authorship/creation time --
   * orchestrator status can change in between).
   */
  isDesignatedOrchestrator: boolean;
  /**
   * Cached only for a `run_process` target that is an embedded worker with a
   * live runtime (resolved at its activation). Otherwise resolved per call:
   * every other `run_process` target, with or without a caller token, each
   * `create_conditional_wakeup` check, and each hook command
   * (`hookCallerContextFromOriginSession`).
   */
  sandboxConfig: EmbeddedAgentSandboxResolution | null;
  /**
   * Resolved by the `run_process` handler (keyed on the target worker),
   * `ConditionalWakeupManager.resolveCallerContext` and
   * `hookCallerContextFromOriginSession`, from the SAME
   * settings.json hierarchy #2347 reads. When non-null and not
   * `'unresolved'`, `spawnCallerCommand` / `runCallerHookCommand` run
   * `checkBashPermission` before spawning. Best-effort string guard, NOT a
   * security boundary -- see `@agent-console/shared`'s
   * `bash-permission-matcher.ts` header.
   *
   * `'unresolved'` means the resolver that would have
   * produced the rules object genuinely failed (an unreadable settings
   * file, an elevation failure, a settings file that is not valid JSON or
   * states a restriction that cannot be enforced -- see
   * `parseClaudeSettingsLayer` in `@agent-console/shared`) -- NOT that no
   * settings exist. A settings file that is simply absent resolves
   * successfully to a real `{deny:[],ask:[],allow:[]}`-shaped object (or
   * one with real rules), which is `null`'s sibling value here, never
   * `'unresolved'`. `spawnCallerCommand` refuses the call outright on
   * `'unresolved'` (`BashPolicyUnresolvedError`), fail-closed: an
   * unresolved policy may be hiding a `deny` rule the caller never
   * actually cleared.
   */
  bashRules: { deny: string[]; ask: string[]; allow: string[] } | 'unresolved' | null;
  /** Hears the findings of a settings refusal, just before it is thrown. Must not throw. */
  onSandboxRefusal?: (findings: readonly SandboxSettingsFinding[]) => void;
}

/**
 * Thrown by `spawnCallerCommand` when `context.bashRules` is non-null and
 * `checkBashPermission` decides `blocked`, BEFORE the underlying
 * `spawnAsUserImpl` primitive is invoked. Carries the rule that matched so
 * the caller (the `run_process` MCP handler) can report it. This is a
 * best-effort string-matching guard, NOT a security boundary -- see
 * `@agent-console/shared`'s `bash-permission-matcher.ts` header comment.
 */
export class BashPermissionDeniedError extends Error {
  readonly matchedRule: BashRuleMatch;

  constructor(matchedRule: BashRuleMatch) {
    super(
      `Blocked by this agent's Bash permission rule "${matchedRule.pattern}" (${matchedRule.mode}). Matched subcommand: "${matchedRule.subcommand}"`,
    );
    this.name = 'BashPermissionDeniedError';
    this.matchedRule = matchedRule;
  }
}

/**
 * Thrown by `spawnCallerCommand` when `context.bashRules === 'unresolved'`,
 * BEFORE the underlying `spawnAsUserImpl` primitive is invoked. The message
 * is safe to return verbatim as a tool result or a notification: it is either
 * the fixed sentence, which names only the reason category, or the text
 * `buildSandboxRefusalText` builds from the settings findings: file, effect,
 * the entry or else the finding's problem, and the fix, one line each and
 * without control characters. The problem of an unreadable file names only the
 * kind of failure.
 */
export class BashPolicyUnresolvedError extends Error {
  constructor(refusalText?: string | null) {
    super(refusalText ?? "This agent's Bash permission policy could not be resolved; refusing to run this command.");
    this.name = 'BashPolicyUnresolvedError';
  }
}

/**
 * Thrown by {@link resolveAsrtWrapMaterials} and by {@link
 * prepareAsrtWrappedCommand} (and so by `spawnCallerCommand` /
 * `runCallerHookCommand`, whenever either reaches the ASRT-wrap branch)
 * when any of the preparation steps the wrap needs BEFORE a spawn can
 * happen -- Overlay 3's home-directory resolution, Overlay 2's git-directory
 * resolution, `resolveAsrtCliPathImpl()` (which can throw outright, e.g.
 * `ASRT_CLI_PATH` absent in a bundled production deploy; see
 * `resolveAsrtCliPath`'s own doc comment in `lib/server-config.ts`), or the
 * per-command config-file write itself -- throws. The message names only
 * the reason CATEGORY -- never the raw preparation-step failure (a resolver
 * error, a git failure, a missing-package resolution error, a disk write
 * failure) -- so it is safe to return verbatim as a tool result or a
 * notification, same discipline as {@link BashPolicyUnresolvedError}. The
 * raw underlying error is logged server-side only, at the throw site.
 */
export class SandboxPreparationError extends Error {
  constructor() {
    super("This agent's OS-level sandbox could not be prepared; refusing to run this command.");
    this.name = 'SandboxPreparationError';
  }
}

/**
 * Shared Bash-permission-gate check, extracted so a call site that must
 * decide BEFORE spawning anything (`create_conditional_wakeup`'s
 * creation-time check) does not duplicate
 * `spawnCallerCommand`'s own inline gate below. Throws
 * `BashPolicyUnresolvedError` when `context.bashRules === 'unresolved'`,
 * or `BashPermissionDeniedError` when a `deny`/`ask` rule matches
 * `command`. Returns (does nothing) when the command is allowed, including
 * the `context.bashRules === null` case (no policy to check against).
 */
export function assertBashPermissionAllowed(
  command: string,
  context: Pick<CallerCommandContext, 'bashRules'> &
    Partial<Pick<CallerCommandContext, 'sandboxConfig' | 'onSandboxRefusal'>>,
): void {
  if (context.bashRules === 'unresolved') {
    const findings = context.sandboxConfig?.status === 'unresolved' ? context.sandboxConfig.findings : undefined;
    if (findings) context.onSandboxRefusal?.(findings);
    throw new BashPolicyUnresolvedError(findings ? buildSandboxRefusalText(findings) : null);
  }
  if (context.bashRules !== null) {
    const result = checkBashPermission(command, context.bashRules);
    if (result.decision === 'blocked' && result.matchedRule) {
      throw new BashPermissionDeniedError(result.matchedRule);
    }
  }
}

/**
 * Resolves the OS user the hook (or periodic recheck) ACTUALLY runs as,
 * for keying settings.json resolution -- never `requestUsername`
 * unconditionally, which would resolve settings for a user the command
 * never spawns as whenever elevation does not engage (single-user mode,
 * `requestUsername` absent, or `requestUsername` equal to the server's own
 * user). Mirrors the exact elevation condition `runAsUser` itself uses
 * (`shouldElevateForUser`): elevating -> `requestUsername` (the target
 * user); not elevating -> the server process's own OS user, the identity
 * the command actually spawns as either way.
 *
 * Exported because `ConditionalWakeupManager.resolveCallerContext`
 * (`conditional-wakeup-manager.ts`) has the identical settings-resolution
 * identity need and must not duplicate this expression.
 */
export function resolveEffectiveSpawnUsername(requestUsername: string | null | undefined): string {
  return shouldElevateForUser(requestUsername) ? requestUsername! : os.userInfo().username;
}

/**
 * Build a hook-caller context for `update_repository`'s four hook fields
 * (`setupCommand`/`cleanupCommand`/`pauseCommand`/`resumeCommand`). Resolves
 * `sandboxConfig`/`bashRules` fresh, from the SAME settings.json hierarchy
 * #2347 reads, keyed by the hook's own run-time identity
 * (`requestUsername`) and the worktree path the hook runs in -- the same
 * two inputs `run_process`'s per-call resolution and
 * `ConditionalWakeupManager.resolveCallerContext` use.
 *
 * `originSessionId === null` (no live caller in the call stack -- a
 * REST-triggered worktree delete, the async `WORKTREE_DELETE` job, or a
 * REST-triggered worktree create without `parentSessionId`) goes through
 * the IDENTICAL resolution: identity does not depend on whether an origin
 * session exists, only on `requestUsername` + `worktreePath`, both of
 * which are available at every call site regardless.
 *
 * `callerKind: 'terminal-agent'` and `isDesignatedOrchestrator: false`
 * remain conservative placeholders (not a claim of fact) -- this function
 * wires provenance and sandbox/Bash-permission resolution, not full caller
 * identity resolution.
 */
export async function hookCallerContextFromOriginSession(
  originSessionId: CallerCommandOriginSessionId,
  requestUsername: string | null | undefined,
  worktreePath: string,
  /**
   * Test-only seam: lets a test drive `resolveEmbeddedAgentSandboxConfig`'s
   * own `lookupOsUserFn` override from HERE, the exact function
   * `SessionManager.pauseSession` / `WorktreeCreationService` /
   * `WorktreeDeletionService` all call, without threading a new dependency
   * through any of those three callers. No production call site passes
   * this.
   */
  deps: { lookupOsUserFn?: LookupOsUserFn } = {},
): Promise<CallerCommandContext> {
  let sandboxConfig: CallerCommandContext['sandboxConfig'];
  let bashRules: CallerCommandContext['bashRules'];
  try {
    const config = await resolveEmbeddedAgentSandboxConfig({
      username: resolveEffectiveSpawnUsername(requestUsername),
      projectPath: worktreePath,
      lookupOsUserFn: deps.lookupOsUserFn,
    });
    sandboxConfig = { status: 'resolved', config };
    bashRules = config.bashRules;
  } catch (error) {
    logger.warn(
      { originSessionId, requestUsername, worktreePath, err: error },
      'Failed to resolve Bash permission rules / sandbox policy for a hook command; refusing the call',
    );
    sandboxConfig = unresolvedSandboxResolution(error);
    bashRules = 'unresolved';
  }

  return {
    callerKind: 'terminal-agent',
    originSessionId,
    isDesignatedOrchestrator: false,
    sandboxConfig,
    bashRules,
  };
}

/**
 * Resolves the home directory AND uid of the OS user the wrapped command
 * actually runs as. `homeDir` is Overlay 3's anchor
 * (`buildAsrtSandboxConfig`'s `homeDir` parameter -- see
 * `embedded-agent-sandbox-runtime.ts`'s header comment for why that module
 * never calls `os.homedir()` itself). `uid` (Major 2) is Overlay 4's second
 * known-root anchor: `resolveSrtConfigScratchDirForUid(uid)` names PR E's
 * own scratch root for whichever OS user actually runs the wrapped command,
 * so this gateway's sandboxed commands deny-write it too, not only this
 * gateway's own root. Both come from the SAME identity resolution -- `uid`
 * is never looked up with a second `lookupOsUserFn` call.
 *
 * On the NON-elevated branch (no elevation engages for `username` --
 * `shouldElevateForUser` false) this is the gateway process's OWN identity:
 * `os.homedir()` for `homeDir` (unchanged from this composition's original
 * behavior), and `process.getuid?.() ?? process.pid` for `uid` -- the SAME
 * fallback formula `resolveSrtConfigScratchDir()` itself uses, so the two
 * modules agree on which root a non-elevated run's commands sit under.
 *
 * On the ELEVATED branch, resolves the TARGET user's identity via
 * `lookupOsUserFn` and THROWS (fail-closed, never falling back to the
 * gateway's own identity) when that user cannot be resolved -- this mirrors
 * `embedded-agent-sandbox-config.ts`'s `resolveHomeDir` helper, the
 * established precedent for this exact "resolve or fail closed" shape in
 * this codebase.
 */
async function resolveSandboxIdentity(
  username: string | null | undefined,
  lookupOsUserFn: LookupOsUserFn,
): Promise<{ homeDir: string; uid: number }> {
  if (!shouldElevateForUser(username)) {
    return { homeDir: homedir(), uid: process.getuid?.() ?? process.pid };
  }
  const info = await lookupOsUserFn(username!);
  if (info === null) {
    throw new Error(`Could not resolve home directory for OS user '${username}' (ASRT sandbox Overlay 3 anchor)`);
  }
  return { homeDir: info.homeDir, uid: info.uid };
}

/**
 * Resolves `cwd`'s git COMMON directory, its own git directory, and the
 * linked-worktree `gitdir:` redirect file, run AS THE TARGET USER (the same
 * elevation condition {@link resolveSandboxIdentity} uses), for Overlay 2's
 * anchors (`buildAsrtSandboxConfig`'s `gitCommonDir` / `gitDir` /
 * `gitRedirectFile` parameters). Uses `git rev-parse --git-common-dir` /
 * `--git-dir` / `--show-toplevel` (the same elevated `git()` helper in
 * `lib/git.ts` this module's own callers already go through) rather than
 * hand-parsing the `.git` file's `gitdir:` line -- git's own resolution
 * already handles both the plain-clone and linked-worktree cases correctly.
 * `path.resolve(cwd, ...)` is a defensive normalization in case a future
 * git version ever returns a relative path (this repository's git version
 * returns an absolute path for all three, measured).
 *
 * **`gitRedirectFile` is anchored on the real worktree TOP LEVEL
 * (`--show-toplevel`), never on `cwd` directly.** `run_process` lets the
 * caller choose ANY `cwd` for the spawned command, including a subdirectory
 * of a linked worktree -- the actual `gitdir:` redirect file always lives
 * at `<worktree-root>/.git`, not `<cwd>/.git`, so deriving it from `cwd`
 * (the module's earlier, CodeRabbit-flagged bug) named a path that does not
 * exist for any `cwd` below the root, leaving the real redirect file
 * completely unprotected. Resolving the top level separately and computing
 * `gitRedirectFile` from it fixes this for every `cwd`, including the
 * worktree root itself (where `cwd === toplevel` and the computation is a
 * no-op change from before).
 *
 * Falls back to the synthetic `<cwd>/.git` for `gitCommonDir`/`gitDir` and
 * `null` for `gitRedirectFile` when `cwd` is confirmed to not be inside any
 * git working tree at all (e.g. a quick session with no repository):
 * denying a path that does not exist is harmless (see the design doc's
 * Overlay 2 section), so this preserves a graceful "nothing to protect"
 * outcome rather than throwing out of `spawnCallerCommand` entirely for a
 * caller whose `cwd` is not a git repository. Any OTHER git failure --
 * including one on the `--show-toplevel` call specifically -- still throws,
 * fail-closed, unchanged from before.
 */
async function resolveSandboxGitDirs(
  cwd: string,
  username: string | null | undefined,
  gitImpl: typeof git,
): Promise<{ gitCommonDir: string; gitDir: string; gitRedirectFile: string | null }> {
  const requestUser = shouldElevateForUser(username) ? username! : null;
  try {
    const [commonDirRaw, gitDirRaw, toplevelRaw] = await Promise.all([
      gitImpl(['rev-parse', '--git-common-dir'], cwd, undefined, requestUser),
      gitImpl(['rev-parse', '--git-dir'], cwd, undefined, requestUser),
      gitImpl(['rev-parse', '--show-toplevel'], cwd, undefined, requestUser),
    ]);
    const gitCommonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(cwd, commonDirRaw);
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(cwd, gitDirRaw);
    const toplevel = path.isAbsolute(toplevelRaw) ? toplevelRaw : path.resolve(cwd, toplevelRaw);
    // Only in the LINKED-worktree case is `<toplevel>/.git` itself a file (a
    // `gitdir:` redirect) rather than the real git directory -- for a PLAIN
    // clone, `gitDir` already equals `<toplevel>/.git`, which IS the real
    // directory containing `objects`/`refs`/`index`/etc, and denying it
    // there would (ASRT denies a directory path recursively) block every
    // legitimate write under it, including ordinary `git commit`/`git add`.
    const toplevelDotGit = path.join(toplevel, '.git');
    const gitRedirectFile = gitDir !== toplevelDotGit ? toplevelDotGit : null;
    return { gitCommonDir, gitDir, gitRedirectFile };
  } catch (error) {
    if (error instanceof GitError && /fatal: not a git repository/.test(error.stderr)) {
      const synthetic = path.join(cwd, '.git');
      return { gitCommonDir: synthetic, gitDir: synthetic, gitRedirectFile: null };
    }
    throw error;
  }
}

/** Trailing DI seams for {@link spawnCallerCommand}, grouped into one options object once a third seam (beyond `spawnAsUserImpl`) was needed -- see that function's own doc comment. Every field is independently optional; a test overrides only the seam it needs. */
export interface SpawnCallerCommandDeps {
  /** DI seam for `resolveAsrtCliPath` (see its own doc comment in `lib/server-config.ts`). */
  resolveAsrtCliPathImpl?: typeof resolveAsrtCliPath;
  /** DI seam for `lookupOsUser` (Overlay 3's home-directory resolution on the elevated branch, {@link resolveSandboxIdentity}). */
  lookupOsUserImpl?: LookupOsUserFn;
  /** DI seam for `git` (Overlay 2's git-common-dir/git-dir/show-toplevel resolution, {@link resolveSandboxGitDirs}). */
  gitImpl?: typeof git;
  /** DI seam for `writeSandboxConfigFile` (the per-command ASRT config-file write inside {@link prepareAsrtWrappedCommand}). */
  writeSandboxConfigFileImpl?: typeof writeSandboxConfigFile;
  /**
   * Last word before `spawnCallerCommand` spawns: called synchronously after
   * every preparation step, with nothing awaited between it and the spawn, so
   * what it reads is still true when the command starts. Throw to refuse; the
   * error reaches the caller unchanged. `runCallerHookCommand` does not call it.
   */
  beforeSpawn?: () => void;
}

/**
 * Resolves everything the ASRT-wrap branch of `spawnCallerCommand` needs
 * BEFORE it can write the per-command config file and spawn anything:
 * Overlay 3's `homeDir` anchor and Overlay 2's `gitCommonDir`/`gitDir`
 * anchors for the ACTUAL target OS user (`resolveSandboxIdentity` /
 * `resolveSandboxGitDirs`, both gated on `opts.username` the same way
 * `spawnAsUserImpl` itself elevates), the mapped `SandboxRuntimeConfig`
 * (`buildAsrtSandboxConfig`), and the ASRT CLI entry point
 * (`deps.resolveAsrtCliPathImpl`).
 *
 * Extracted (rather than inlined in `spawnCallerCommand` alone) so a call
 * site that must detect a preparation failure BEFORE spawning anything --
 * `create_conditional_wakeup`'s creation-time check in `mcp-server.ts` --
 * can reuse this SAME resolution instead of duplicating it
 * (`.claude/rules/elevation-helpers.md`'s two-PR-convergence trigger).
 * `spawnCallerCommand` itself is the other, and only other, caller.
 *
 * Returns `null` when `context.sandboxConfig` is not `{status: 'resolved',
 * config: {enabled: true, ...}}` -- there is nothing to prepare, and none
 * of the resolution steps below ever runs. This mirrors `spawnCallerCommand`'s
 * own pre-existing contract: `unresolved` / `enabled: false` / `null` are
 * unchanged by this function's existence.
 *
 * `deps.resolveAsrtCliPathImpl()` can THROW on its own (see
 * `resolveAsrtCliPath`'s own doc comment in `lib/server-config.ts`): in a
 * bundled production deploy with no `ASRT_CLI_PATH` configured, its
 * package-resolution fallback has nothing to fall back to. Any failure from
 * the three resolution steps in the `try` below -- that throw, a
 * `lookupOsUserFn` miss (home-directory resolution), or a non-"not a git
 * repository" `GitError` (git-directory resolution) -- is logged with its
 * raw detail here, server-side, then rethrown as the fixed-message,
 * category-only {@link SandboxPreparationError}: never the raw underlying
 * error, so it is safe to surface verbatim as a tool result or a
 * notification, the same discipline {@link BashPolicyUnresolvedError}
 * already follows. The config-file write itself is NOT part of this
 * function's own `try` block -- {@link prepareAsrtWrappedCommand} covers
 * that step with its own equivalent conversion to {@link
 * SandboxPreparationError} once this function returns. The spawn itself is
 * unchanged by either -- that remains each caller's own concern.
 */
export async function resolveAsrtWrapMaterials(
  opts: Pick<SpawnAsUserOpts, 'username' | 'cwd'>,
  context: Pick<CallerCommandContext, 'sandboxConfig'>,
  deps: SpawnCallerCommandDeps = {},
): Promise<{ asrtConfig: SandboxRuntimeConfig; asrtBunPath: string; asrtCliPath: string; directory: string } | null> {
  if (!(context.sandboxConfig?.status === 'resolved' && context.sandboxConfig.config.enabled)) {
    return null;
  }
  const {
    resolveAsrtCliPathImpl = resolveAsrtCliPath,
    lookupOsUserImpl = lookupOsUser,
    gitImpl = git,
  } = deps;

  try {
    const directory = opts.cwd ?? process.cwd();
    const [identity, gitDirs] = await Promise.all([
      resolveSandboxIdentity(opts.username, lookupOsUserImpl),
      resolveSandboxGitDirs(directory, opts.username, gitImpl),
    ]);
    const asrtConfig = buildAsrtSandboxConfig(context.sandboxConfig.config, {
      homeDir: identity.homeDir,
      gitCommonDir: gitDirs.gitCommonDir,
      gitDir: gitDirs.gitDir,
      gitRedirectFile: gitDirs.gitRedirectFile,
      // Overlay 4 (Finding 3, widened by Major 2): BOTH known roots --
      // this gateway's OWN fixed directory (`writeSandboxConfigFile`
      // writes this very call's own config file under it, back in
      // `spawnCallerCommand`) AND PR E's own root for the TARGET OS user
      // (`identity.uid`, resolved above from the SAME `lookupOsUserFn`
      // call as `homeDir` -- never a second lookup). Resolved here,
      // before the write, so every sandboxed command of this OS user --
      // including this one -- deny-writes BOTH paths regardless of its
      // own `allowWrite` -- closing the race where a sibling worker (on
      // EITHER engine)'s permissive policy could overwrite another
      // call's in-flight config file before it is read. See
      // `embedded-agent-sandbox-hardening.ts`'s header comment.
      sandboxConfigScratchDirs: [resolveSandboxConfigScratchDir(), resolveSrtConfigScratchDirForUid(identity.uid)],
    });
    const asrtBunPath = serverConfig.ASRT_BUN_PATH;
    const asrtCliPath = resolveAsrtCliPathImpl().path;
    return { asrtConfig, asrtBunPath, asrtCliPath, directory };
  } catch (error) {
    logger.warn({ err: error }, 'ASRT sandbox wrap preparation failed');
    throw new SandboxPreparationError();
  }
}

/** A wrapped command: what to run, where to start it, and the file to delete afterwards. */
interface PreparedAsrtCommand {
  wrappedCommand: string;
  configFilePath: string;
  cwd: string;
}

/**
 * Resolves the ASRT-wrap materials ({@link resolveAsrtWrapMaterials}) and,
 * when non-null, writes the per-command config file and builds the wrapped
 * command string -- the three steps shared by `spawnCallerCommand`'s and
 * `runCallerHookCommand`'s own ASRT-wrap branches. Returns
 * `null` under the exact same conditions {@link resolveAsrtWrapMaterials}
 * does (`context.sandboxConfig` not `{status: 'resolved', config: {enabled:
 * true, ...}}`) -- nothing is written and the caller's command is left
 * unchanged.
 *
 * Both paths in the wrapped command are shell-escaped: `ASRT_CLI_PATH` is
 * operator-supplied (trimmed, not otherwise validated), and an unescaped
 * path containing a space or shell metacharacter would split the command or
 * run extra shell text.
 *
 * Deleting the config file once the command has run is each caller's own
 * concern (a deferred `.exited.finally()` for `spawnCallerCommand`'s
 * long-lived subprocess handle; a `try`/`finally` around the run-to-
 * completion call for `runCallerHookCommand`) -- this helper only ever
 * creates the file, never deletes it.
 *
 * The config-file write (`deps.writeSandboxConfigFileImpl`) is wrapped in
 * its own `try`/`catch` here, separate from {@link resolveAsrtWrapMaterials}'s,
 * so a write failure (e.g. a disk error) converts to the same fixed-message
 * {@link SandboxPreparationError} a resolution failure already does --
 * rather than letting a plain `Error` escape. Both of this function's
 * callers (`spawnCallerCommand`, `runCallerHookCommand`) rely on that single
 * error type to decide how to report a preparation failure; without this,
 * `runCallerHookCommand`'s explicit `SandboxPreparationError` catch next to
 * its own call site would never see a write failure, and a plain `Error`
 * would surface instead.
 */
async function prepareAsrtWrappedCommand(
  opts: Pick<SpawnAsUserOpts, 'username' | 'cwd'> & { command: string },
  context: Pick<CallerCommandContext, 'sandboxConfig'>,
  deps: SpawnCallerCommandDeps = {},
): Promise<PreparedAsrtCommand | null> {
  const materials = await resolveAsrtWrapMaterials(opts, context, deps);
  if (!materials) return null;
  const { asrtConfig, asrtBunPath, asrtCliPath, directory } = materials;
  const { writeSandboxConfigFileImpl = writeSandboxConfigFile } = deps;
  let configFilePath: string;
  try {
    configFilePath = await writeSandboxConfigFileImpl(asrtConfig);
  } catch (error) {
    logger.warn({ err: error }, 'ASRT sandbox config-file write failed');
    throw new SandboxPreparationError();
  }
  const shimArgs = buildSandboxShimArgs({ directory, cliPath: asrtCliPath });
  const launch = [asrtBunPath, ...shimArgs].map(shellEscape).join(' ');
  const wrappedCommand = `exec ${launch} --settings ${shellEscape(configFilePath)} -c ${shellEscape(opts.command)}`;
  return { wrappedCommand, configFilePath, cwd: SANDBOX_SHIM_CWD };
}

/**
 * Gateway for the long-lived-subprocess shape (`run_process` /
 * `create_conditional_wakeup`'s periodic recheck). With
 * `context.bashRules === null` there is no Bash permission check. When `context.bashRules` is non-null, runs
 * `checkBashPermission` against `opts.command` first and throws
 * `BashPermissionDeniedError` BEFORE calling `spawnAsUserImpl` on a
 * `blocked` decision -- the success-path return shape is otherwise
 * unchanged. `context` is logged either way.
 *
 * When `context.sandboxConfig` is `{status: 'resolved', config: {enabled:
 * true, ...}}`, `opts.command` is wrapped to run inside its own per-command
 * ASRT `srt` CLI process (see `docs/design/embedded-agent-os-sandbox.md`'s
 * "The gateway wrap" section), via {@link resolveAsrtWrapMaterials}: the
 * per-command config file is written immediately before the spawn, and
 * deleted once the returned subprocess's `exited` promise settles.
 * `unresolved` / `enabled: false` / `null` behave EXACTLY as before this
 * wrap was added -- `opts.command` reaches `spawnAsUserImpl` unchanged, and
 * {@link resolveAsrtWrapMaterials} resolves to `null` without running any
 * of its resolution steps.
 *
 * {@link resolveAsrtWrapMaterials} REJECTS with {@link
 * SandboxPreparationError} when it cannot prepare the wrap (see its own doc
 * comment for the three ways that can happen). That rejection runs BEFORE
 * the config file is written, so it leaves no file behind, and this
 * function's returned promise REJECTS and the command never runs --
 * fail-closed, never fail-open. See
 * `docs/design/embedded-agent-os-sandbox.md`'s "Fail-closed behavior
 * when `ASRT_CLI_PATH` is absent" section for this and `run_process`'s
 * own concrete user-visible failure shape.
 *
 * A throw from `deps.beforeSpawn` or from `spawnAsUserImpl` itself (after the
 * config file already exists on disk) deletes the file before rethrowing --
 * see the inner `try`/`catch` below.
 */
export async function spawnCallerCommand(
  opts: SpawnAsUserOpts,
  context: CallerCommandContext,
  spawnAsUserImpl: SpawnAsUserFn = spawnAsUser,
  deps: SpawnCallerCommandDeps = {},
): Promise<SpawnAsUserResult> {
  logger.info({ ...context, command: opts.command }, 'Executing caller-supplied command');
  assertBashPermissionAllowed(opts.command, context);

  const spawnUnlessRefused: SpawnAsUserFn = (spawnOpts) => {
    deps.beforeSpawn?.();
    return spawnAsUserImpl(spawnOpts);
  };

  const prepared = await prepareAsrtWrappedCommand(opts, context, deps);
  if (prepared) {
    const { wrappedCommand, configFilePath, cwd } = prepared;
    let result: SpawnAsUserResult;
    try {
      result = await spawnUnlessRefused({ ...opts, command: wrappedCommand, cwd });
    } catch (err) {
      await deleteSandboxConfigFileSafely(configFilePath);
      throw err;
    }
    result.subprocess.exited.finally(() => {
      deleteSandboxConfigFileSafely(configFilePath).catch(() => {});
    });
    return result;
  }

  return spawnUnlessRefused(opts);
}

/**
 * Grace between the SIGTERM and the SIGKILL sent to a timed-out hook
 * command's process tree. A well-behaved process exits on SIGTERM; the
 * SIGKILL reaches the ones that ignore it.
 */
const HOOK_KILL_GRACE_MS = 2_000;

/**
 * Terminates a timed-out hook command: SIGTERM to the shell and every
 * descendant, then SIGKILL to the same pids after `HOOK_KILL_GRACE_MS`.
 *
 * The descendants are snapshotted BEFORE any signal is sent, because killing
 * the shell first would reparent its children to init and hide them from the
 * walk. The kill follows the process tree as observed at the deadline, so a
 * process that re-parents itself or changes process group before the deadline
 * can escape it. The grace timer is unref'd so it never keeps the server
 * alive, and the caller does not await it.
 */
async function terminateHookProcessTree(rootPid: number): Promise<void> {
  const pids = [...(await listDescendantPids(rootPid)), rootPid];
  signalPids(pids, 'SIGTERM');
  const escalation = setTimeout(() => signalPids(pids, 'SIGKILL'), HOOK_KILL_GRACE_MS);
  escalation.unref?.();
}

function hookTimeoutMessage(timeoutMs: number | undefined): string {
  return `Command timed out after ${timeoutMs} ms`;
}

/**
 * Gateway for the run-to-completion shape (`update_repository`'s
 * `setupCommand` / `cleanupCommand` / `pauseCommand` / `resumeCommand`,
 * executed via `WorktreeService.executeHookCommand`'s thin wrapper).
 *
 * `opts.command` must already be template-substituted by the caller.
 *
 * Elevated branch: routes through `runAsUserImpl` so the hook runs as the
 * worktree-owning user. Only engaged when `AUTH_MODE=multi-user` AND
 * `opts.requestUsername` differs from the server-process user -- otherwise
 * the non-elevated direct-spawn path below is preserved verbatim (including
 * the `getCleanChildProcessEnv()` env filter -- on the elevated path
 * `sudo -i` resets the env entirely, so the user gets their normal login env
 * plus the hook's own `env` variables via `runAsUser`'s inner-shell `export`
 * mechanism). The branch is gated at this caller (per
 * `.claude/rules/elevation-helpers.md` strict-thin-wrapper contract) rather
 * than threading the filter through `runAsUser`.
 *
 * The elevated branch passes the hook command as is and no `stdin`:
 * `runAsUser` delivers it off the elevated argv, so a multi-line command that
 * uses `$` runs as it does under the non-elevated `sh -c <command>`.
 *
 * `runAsUser` enforces its own timeout, but after killing the shell it still
 * waits for the pipes to close, which a grandchild can hold open; the
 * deadline race below is what makes the call return on time.
 */
export async function runCallerHookCommand(opts: {
  /** Already template-substituted by the caller. */
  command: string;
  worktreePath: string;
  env: Record<string, string>;
  /**
   * When set and elevation would engage, the hook runs as this user via
   * `runAsUser`. Null / undefined / single-user mode preserves the
   * historical direct-spawn behaviour verbatim.
   */
  requestUsername?: string | null;
  /**
   * Optional time box for the command. When set, a command still running
   * after this many milliseconds is killed and reported as a failed result.
   * When undefined, no timer is armed and the command runs unbounded.
   */
  timeoutMs?: number;
  context: CallerCommandContext;
  runAsUserImpl?: typeof runAsUser;
  /**
   * DI seam for the ASRT-wrap preparation steps, mirroring
   * `spawnCallerCommand`'s own `deps` parameter. Every field is
   * independently optional; a test overrides only the seam it needs.
   */
  deps?: SpawnCallerCommandDeps;
}): Promise<HookCommandResult> {
  const { command: substitutedCommand, worktreePath, env: hookEnv, requestUsername, timeoutMs, context } = opts;
  const deps = opts.deps ?? {};
  const runAsUserImpl = opts.runAsUserImpl ?? runAsUser;

  logger.info({ ...context, command: substitutedCommand }, 'Executing caller-supplied command');

  try {
    assertBashPermissionAllowed(substitutedCommand, context);
  } catch (error) {
    if (error instanceof BashPermissionDeniedError || error instanceof BashPolicyUnresolvedError) {
      return { success: false, error: error.message };
    }
    throw error;
  }

  let prepared: PreparedAsrtCommand | null;
  try {
    prepared = await prepareAsrtWrappedCommand(
      { username: requestUsername, cwd: worktreePath, command: substitutedCommand },
      context,
      deps,
    );
  } catch (error) {
    if (error instanceof SandboxPreparationError) {
      return { success: false, error: error.message };
    }
    throw error;
  }
  const commandToRun = prepared ? prepared.wrappedCommand : substitutedCommand;
  // A wrapped command enters `worktreePath` itself, in the shim.
  const spawnCwd = prepared ? prepared.cwd : worktreePath;

  try {
    return await runHookShape();
  } finally {
    if (prepared) {
      await deleteSandboxConfigFileSafely(prepared.configFilePath);
    }
  }

  async function runHookShape(): Promise<HookCommandResult> {
  if (shouldElevateForUser(requestUsername)) {
    try {
      const elevated = runAsUserImpl({
        username: requestUsername!,
        command: commandToRun,
        cwd: spawnCwd,
        env: hookEnv,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      let result: Awaited<typeof elevated>;
      if (timeoutMs === undefined) {
        result = await elevated;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let deadlineWon = false;
        const deadline = new Promise<'timed-out'>((resolve) => {
          timer = setTimeout(() => {
            deadlineWon = true;
            resolve('timed-out');
          }, timeoutMs);
        });
        // runAsUser's cleanup may settle (or reject) after the race is over;
        // record the eventual exit once so the journal still has it. A run that
        // settled inside the deadline is not late and logs nothing here.
        elevated.then(
          (late) => {
            if (!deadlineWon) return;
            logger.warn(
              { worktreePath, requestUsername, exitCode: late.exitCode, timedOut: late.timedOut },
              'Elevated hook command finished after its deadline',
            );
          },
          () => {},
        );
        try {
          const outcome = await Promise.race([elevated, deadline]);
          if (outcome === 'timed-out') {
            logger.warn(
              { worktreePath, timeoutMs, requestUsername },
              'Hook command timed out (elevated)',
            );
            return { success: false, error: hookTimeoutMessage(timeoutMs) };
          }
          result = outcome;
        } finally {
          clearTimeout(timer);
        }
      }

      if (result.timedOut) {
        logger.warn(
          { worktreePath, timeoutMs, requestUsername },
          'Hook command timed out (elevated)',
        );
        return {
          success: false,
          output: result.stdout || undefined,
          error: hookTimeoutMessage(timeoutMs),
        };
      }

      if (result.cwdFailed) {
        logger.warn(
          { worktreePath, requestUsername },
          'Hook command not run: worktree directory not available (elevated)',
        );
        return { success: false, error: 'working directory not available' };
      }

      if (result.exitCode === 0) {
        logger.info(
          { worktreePath, exitCode: result.exitCode, requestUsername },
          'Hook command completed successfully (elevated)',
        );
        return {
          success: true,
          output: result.stdout || undefined,
        };
      } else {
        logger.warn(
          {
            worktreePath,
            exitCode: result.exitCode,
            stderr: result.stderr,
            requestUsername,
          },
          'Hook command failed (elevated)',
        );
        return {
          success: false,
          output: result.stdout || undefined,
          error: result.stderr || `Command exited with code ${result.exitCode}`,
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error(
        { worktreePath, err: error, requestUsername },
        'Hook command execution error (elevated)',
      );
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  try {
    // Execute command using Bun.spawn with shell
    const proc = Bun.spawn(['sh', '-c', commandToRun], {
      cwd: spawnCwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...getCleanChildProcessEnv(),
        ...hookEnv,
      },
    });

    // Collect output
    const collect = (async () => {
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      return { stdout, stderr, exitCode };
    })();

    let collected: Awaited<typeof collect>;
    if (timeoutMs === undefined) {
      collected = await collect;
    } else {
      // Race against the time box instead of awaiting the pipes: a killed
      // shell can leave a grandchild holding the pipes open, which would
      // keep the reads (and so this call) pending past the deadline.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timed-out'>((resolve) => {
        timer = setTimeout(() => {
          // The request returns at the deadline; the tree kill (and its
          // SIGKILL escalation) proceeds in the background.
          terminateHookProcessTree(proc.pid).catch((error) => {
            logger.warn({ worktreePath, err: error }, 'Failed to terminate hook process tree');
          });
          resolve('timed-out');
        }, timeoutMs);
      });
      // The abandoned read may settle (or reject) after the race is over.
      collect.catch(() => {});
      try {
        const outcome = await Promise.race([collect, timeout]);
        if (outcome === 'timed-out') {
          logger.warn({ worktreePath, timeoutMs }, 'Hook command timed out');
          return { success: false, error: hookTimeoutMessage(timeoutMs) };
        }
        collected = outcome;
      } finally {
        clearTimeout(timer);
      }
    }
    const { stdout, stderr, exitCode } = collected;

    if (exitCode === 0) {
      logger.info({ worktreePath, exitCode }, 'Hook command completed successfully');
      return {
        success: true,
        output: stdout || undefined,
      };
    } else {
      logger.warn({ worktreePath, exitCode, stderr }, 'Hook command failed');
      return {
        success: false,
        output: stdout || undefined,
        error: stderr || `Command exited with code ${exitCode}`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error({ worktreePath, err: error }, 'Hook command execution error');
    return {
      success: false,
      error: errorMessage,
    };
  }
  }
}
