/**
 * Per-Bash-call `srt` wrap for the openai-api engine (Layer 2 PR E, Issue
 * #2365). See `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR E"
 * section for the full rationale.
 *
 * **Decision 2 (recorded here, not duplicated from PR C's gateway wrap):**
 * this subprocess already runs as the target OS user for its whole life (no
 * cross-process elevation -- see `sandbox-context-resolver.ts`'s header
 * comment), so there is no `sudo -i sh -c '<string>'` argv-join problem,
 * no `shellEscape`, and no `exec` keyword to reason about. `srt` is spawned
 * directly via an argv array (`{ bin, args }`), exactly like `bash.ts`'s
 * existing `spawn('sh', ['-c', command], ...)` -- Node passes the array
 * straight to `execve`, so `command` needs no shell-quoting at all (same as
 * today). This is simpler than, not a lesser copy of, PR C's gateway wrap
 * (`packages/server/src/services/caller-command-execution.ts`), which
 * cannot avoid the elevation argv-join problem because it may cross OS
 * users.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import {
  buildSandboxShimArgs,
  SANDBOX_SHIM_CWD,
  type EmbeddedAgentSandboxConfig,
} from '@agent-console/shared';
import {
  resolveSandboxContext,
  type SandboxContext,
  type SandboxContextResolverDeps,
} from './sandbox-context-resolver.js';
import { buildSrtSandboxConfig } from './sandbox-srt-config.js';

/**
 * The per-activation sandbox-wrap state for the `Bash` tool. `undefined`
 * means the sandbox is disabled for this worker -- the config is `null`
 * (unresolved server-side) OR `config.enabled` is `false` (Layer 2 PR F3a,
 * #2371: before this PR, `enabled: false` was collapsed into `null` by the
 * server's own composition, so this function's own `config === null` check
 * was sufficient; it no longer is, because the server now sends the full
 * config whenever resolution succeeded, REGARDLESS of `enabled` -- see
 * `embedded-agent-worker-service.ts`'s `wireSandboxConfig` comment). This
 * mirrors `buildSandboxOptions`'s own `undefined`-when-disabled contract
 * (same two-part check there), so `main.ts` can treat "no field on
 * `BuiltinToolContext`" as "sandbox disabled", exactly parallel to how
 * `Options.sandbox` is omitted entirely when disabled. `'unavailable'`
 * means the sandbox IS configured but the `srt` CLI binaries could not be
 * resolved -- every `Bash` call must then fail closed (refuse, never run
 * unsandboxed).
 */
export type BashSandboxWrapContext =
  | {
      status: 'enabled';
      asrtBunPath: string;
      asrtCliPath: string;
      config: EmbeddedAgentSandboxConfig;
      context: SandboxContext;
    }
  | { status: 'unavailable' };

/**
 * Resolves the two binary paths the embedded-agent subprocess needs to
 * invoke `srt`: `ASRT_BUN_PATH` and `ASRT_CLI_PATH`, read from `env`
 * (defaults to `process.env`). The server resolves and passes both
 * explicitly in the subprocess's spawn `env` when the sandbox is enabled
 * for an openai-api worker (`EmbeddedAgentWorkerService`'s `asrtEnv`
 * composition) -- this subprocess does not reliably see them otherwise.
 *
 * Returns `null` unless BOTH are defined, non-empty after trim, absolute,
 * AND pass `fs.access(path, X_OK)` without throwing. Never throws itself --
 * an `access` rejection just means that path fails the check.
 */
export async function resolveSrtBinaryPaths(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ asrtBunPath: string; asrtCliPath: string } | null> {
  const asrtBunPath = env.ASRT_BUN_PATH?.trim();
  const asrtCliPath = env.ASRT_CLI_PATH?.trim();
  if (!asrtBunPath || !asrtCliPath) return null;
  if (!path.isAbsolute(asrtBunPath) || !path.isAbsolute(asrtCliPath)) return null;

  const [bunExecutable, cliExecutable] = await Promise.all([
    fs
      .access(asrtBunPath, fsConstants.X_OK)
      .then(() => true)
      .catch(() => false),
    fs
      .access(asrtCliPath, fsConstants.X_OK)
      .then(() => true)
      .catch(() => false),
  ]);
  if (!bunExecutable || !cliExecutable) return null;

  return { asrtBunPath, asrtCliPath };
}

/**
 * Builds the per-activation {@link BashSandboxWrapContext} from the `init`
 * command's `sandboxConfig` and the loop's own `cwd`. Returns `undefined`
 * when `config` is `null` (unresolved server-side) OR `config.enabled` is
 * `false` (#2371 -- see {@link BashSandboxWrapContext}'s own doc comment
 * for why the `enabled` check is needed here now). Otherwise resolves the
 * `srt` binary paths via {@link resolveSrtBinaryPaths}
 * FIRST, and only then resolves the sandbox context (home dir, git dirs)
 * via the shared `resolveSandboxContext`. Returns `{status: 'unavailable'}`
 * when either binary cannot be resolved, OR when context resolution throws
 * -- **this function never throws/rejects**, by design.
 *
 * **Never propagating a git-resolution failure is a DELIBERATE, documented
 * narrowing from D2's own `sandbox-options-builder.ts`'s
 * `buildSandboxOptions`, which DOES let a non-"not a git repository" git
 * failure (`SandboxGitResolutionError` -- e.g. a missing `git` binary)
 * propagate and abort the SDK engine's construction.** That is D2's own
 * accepted design and is unrelated to, and unchanged by, this module. PR
 * E's own requirement is broader than the srt-path case alone: per the
 * Orchestrator's fail-closed-granularity directive (recorded in
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR E" section), NO
 * sandbox-SETUP failure on the openai-api engine's path may ever block
 * worker activation -- only a `Bash` TOOL CALL itself fails closed, per
 * call, via `BashSandboxWrapContext`'s `'unavailable'` status (see
 * `bash.ts`'s `execute`). A future reader must not "fix" this to match D2's
 * propagating behavior; the two are intentionally different, because
 * `initializeLoop`'s call site (`main.ts`) sits inside the SAME `try` block
 * that aborts the whole worker on an MCP-connect failure -- an uncaught
 * rejection here would reach that same `catch` and emit a `fatal` event,
 * exactly the outcome this PR exists to prevent (* Findings 1/2).
 *
 * Binaries are resolved before git context (not concurrently) so a missing
 * `ASRT_CLI_PATH`/`ASRT_BUN_PATH` short-circuits without ever attempting
 * git resolution at all -- there is no point resolving context for a wrap
 * that can never run.
 */
export async function buildSrtSandboxWrapContext(
  config: EmbeddedAgentSandboxConfig | null,
  cwd: string,
  deps: { resolveSandboxContextDeps?: SandboxContextResolverDeps; env?: NodeJS.ProcessEnv } = {},
): Promise<BashSandboxWrapContext | undefined> {
  if (config === null || !config.enabled) return undefined;

  const binaries = await resolveSrtBinaryPaths(deps.env);
  if (binaries === null) {
    return { status: 'unavailable' };
  }

  let context: SandboxContext;
  try {
    context = await resolveSandboxContext(cwd, deps.resolveSandboxContextDeps);
  } catch {
    return { status: 'unavailable' };
  }

  return {
    status: 'enabled',
    asrtBunPath: binaries.asrtBunPath,
    asrtCliPath: binaries.asrtCliPath,
    config,
    context,
  };
}

/**
 * The FIXED, per-OS-user parent directory every per-call `srt` config file
 * lives under (as a fresh `fs.mkdtemp`'d subdirectory per call -- see
 * {@link prepareSrtInvocation}). FIXED (never random) specifically so it
 * can be passed to `buildSrtSandboxConfig` as `sandboxConfigScratchDir`
 * (Finding 3 / Overlay 4): every one of THIS OS
 * user's own sandboxed `Bash` calls then deny-writes this exact path,
 * regardless of that call's own `allowWrite` -- closing the race where a
 * SIBLING worker's own permissive policy (e.g. `allowWrite` covering
 * `os.tmpdir()`) could watch this directory, see a new call's config file
 * appear, and overwrite it with a different policy before `srt` reads it.
 *
 * The uid suffix keeps two different OS users (multi-user mode) from
 * colliding on, or inheriting ownership of, the same directory -- without
 * it, the FIRST OS user to create this fixed path at `0o700` would make it
 * permanently inaccessible to every OTHER OS user's own worker, not just
 * unsafe. `process.getuid` is POSIX-only (this is a Linux-only deploy); the
 * `process.pid` fallback only protects within a single process's own
 * lifetime, which is still strictly better than a shared, predictable path
 * on a platform where this branch is unreachable in practice.
 */
export function resolveSrtConfigScratchDir(): string {
  const suffix = process.getuid?.() ?? process.pid;
  return path.join(os.tmpdir(), `agent-console-srt-configs-${suffix}`);
}

/** What `bash.ts` needs to spawn the wrapped command, plus how to release the per-call config directory afterward. */
export interface PreparedSrtInvocation {
  spawnOverride: { bin: string; args: string[]; cwd: string };
  /** Best-effort delete of the per-call config directory (recursive). Never throws. */
  cleanup(): Promise<void>;
}

/**
 * Thrown by {@link prepareSrtInvocation} when the FIXED scratch directory
 * (`resolveSrtConfigScratchDir()`'s path) fails the post-`mkdir` integrity
 * check (TOCTOU hardening). `bash.ts`'s `execute` must catch this and turn
 * it into the SAME per-call-only refusal as a `{status: 'unavailable'}`
 * wrap -- never let it propagate up to `main.ts`'s activation `try` block,
 * same fail-closed-per-call discipline as the rest of this module (see
 * `buildSrtSandboxWrapContext`'s own doc comment for why that boundary
 * matters here).
 */
export class SandboxScratchDirIntegrityError extends Error {}

/**
 * Ensures `dir` exists (creating it mode `0700` if entirely absent) and
 * verifies it is actually safe to use as a sandbox scratch root: not a
 * symlink, is a real directory, owned by the current OS user, and
 * exactly mode `0700`. Throws {@link SandboxScratchDirIntegrityError} on
 * any mismatch.
 *
 * Parameterized by `dir` -- rather than calling
 * {@link resolveSrtConfigScratchDir} itself -- SPECIFICALLY so a test can
 * exercise every branch against an ISOLATED, test-owned path instead of
 * the real, FIXED, uid-based production scratch root (CodeRabbit, 3rd
 * review round). That real root is shared with every concurrently-running
 * `Bash` call this OS user's embedded-agent workers make; a test that
 * renamed or chmod'd it in place, even temporarily and even restored in
 * `finally`, could break another worker's in-flight `srt` invocation on
 * the same host. `prepareSrtInvocation` is this function's one production
 * caller, always with the real {@link resolveSrtConfigScratchDir} path.
 *
 * `fs.mkdir({ recursive: true })` is a no-op on an ALREADY-EXISTING path
 * -- it neither fixes an existing directory's mode/owner nor refuses to
 * follow a pre-existing symlink. Because the production path is
 * predictable (fixed, uid-suffixed), another process could have
 * pre-created it as a symlink to an attacker-controlled directory, or as
 * a real directory with a looser mode, before this worker's first `Bash`
 * call ever runs -- see {@link resolveSrtConfigScratchDir}'s own doc
 * comment for why the path must stay FIXED rather than randomized, so the
 * defense here is a check, not a rename. After `mkdir`, `fs.lstat` (NOT
 * `fs.stat` -- must not follow a symlink) performs that check.
 */
export async function ensureScratchDirIntegrity(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const stat = await fs.lstat(dir);
  const expectedUid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== expectedUid || (stat.mode & 0o777) !== 0o700) {
    throw new SandboxScratchDirIntegrityError(
      `Sandbox scratch directory ${dir} failed an integrity check: expected a non-symlink, mode-0700 directory owned by uid ${expectedUid}, got ${JSON.stringify({ isSymlink: stat.isSymbolicLink(), isDirectory: stat.isDirectory(), uid: stat.uid, mode: (stat.mode & 0o777).toString(8) })}.`,
    );
  }
}

/**
 * Builds the per-`Bash`-call `SandboxRuntimeConfig`, writes it to a fresh
 * file inside a freshly `fs.mkdtemp`'d (mode `0o700`) subdirectory of the
 * FIXED {@link resolveSrtConfigScratchDir}, and returns the argv and working
 * directory that start `srt` in `directory` (see `buildSandboxShimArgs`) plus a
 * cleanup callback that removes that whole subdirectory.
 *
 * Two layers of protection, not one (Finding 3):
 * - PRIMARY, same-OS-user cross-worker case: the FIXED parent directory is
 *   added to every built config's own `denyWrite` (via
 *   `buildSrtSandboxConfig`'s `sandboxConfigScratchDir` parameter) --
 *   UNCONDITIONALLY, regardless of that worker's own `allowWrite`. This is
 *   what structurally closes the race (see {@link resolveSrtConfigScratchDir}'s
 *   own doc comment).
 * - DEFENSE IN DEPTH, cross-OS-user case (multi-user mode): the per-call
 *   `mkdtemp` subdirectory's mode `0o700` keeps a DIFFERENT OS user's own
 *   process from reading or writing it at the OS level, even if that
 *   different user somehow guessed its random name -- mode `0700` alone
 *   does NOT protect against a SAME-uid sibling worker, which is exactly
 *   why the primary mechanism above exists.
 *
 * No elevation here either way: the subprocess already runs as the
 * correct, already-isolated-per-worker OS user for its whole life (unlike
 * PR C's gateway, `lib/sandbox-config-file.ts`, which may cross OS users).
 *
 * **TOCTOU hardening on the scratch directory itself** is
 * {@link ensureScratchDirIntegrity}'s own job (see its doc comment) --
 * any mismatch throws {@link SandboxScratchDirIntegrityError}, which
 * `bash.ts` must catch and turn into a refusal of THIS ONE `Bash` call --
 * never a worker-wide abort (same fail-closed-per-call discipline as
 * `{status: 'unavailable'}`).
 */
export async function prepareSrtInvocation(
  wrap: Extract<BashSandboxWrapContext, { status: 'enabled' }>,
  command: string,
  directory: string,
  deps: {
    env?: NodeJS.ProcessEnv;
    /**
     * DI seam for the config-file write (CodeRabbit, 3rd review round):
     * defaults to `Bun.write`. Lets a test inject a failure at exactly
     * this step without needing to engineer an unwritable real path.
     */
    writeConfigFileImpl?: (path: string, content: string) => Promise<unknown>;
  } = {},
): Promise<PreparedSrtInvocation> {
  const scratchDir = resolveSrtConfigScratchDir();
  await ensureScratchDirIntegrity(scratchDir);

  const callDir = await fs.mkdtemp(path.join(scratchDir, 'call-'));

  // CodeRabbit (3rd review round): everything from here on can fail
  // AFTER `callDir` already exists on disk (most concretely, the
  // config-file write below) -- without this try/catch, such a failure
  // threw out of this function with no `cleanup` ever handed back to the
  // caller, leaking `callDir` under the shared scratch root. On any
  // failure here, remove `callDir` ourselves and rethrow the ORIGINAL
  // error unchanged -- the caller sees the same failure it would have
  // seen before, just without the leak.
  try {
    // Major 2: deny-write the gateway's own known root too (passed through
    // the spawn env, since this subprocess cannot see the server's own
    // config directly -- see `buildSrtSandboxConfig`'s doc comment and
    // `embedded-agent-sandbox-hardening.ts`'s "every known root" rationale).
    // Absence just means degraded-not-broken: this engine's own root is
    // still protected either way.
    const env = deps.env ?? process.env;
    const gatewayScratchDir = env.SANDBOX_GATEWAY_SCRATCH_DIR?.trim();
    const sandboxConfigScratchDirs = [scratchDir, ...(gatewayScratchDir ? [gatewayScratchDir] : [])];

    const srtConfig = buildSrtSandboxConfig(wrap.config, wrap.context, sandboxConfigScratchDirs);
    const configFilePath = path.join(callDir, 'config.json');
    const writeConfigFileImpl = deps.writeConfigFileImpl ?? ((p, c) => Bun.write(p, c));
    await writeConfigFileImpl(configFilePath, JSON.stringify(srtConfig));

    return {
      spawnOverride: {
        bin: wrap.asrtBunPath,
        args: [
          ...buildSandboxShimArgs({ directory, cliPath: wrap.asrtCliPath }),
          '--settings',
          configFilePath,
          '-c',
          command,
        ],
        cwd: SANDBOX_SHIM_CWD,
      },
      cleanup: async () => {
        try {
          await fs.rm(callDir, { recursive: true, force: true });
        } catch (err) {
          console.warn(
            `Failed to delete per-command sandbox config directory ${callDir}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    };
  } catch (err) {
    await fs.rm(callDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
