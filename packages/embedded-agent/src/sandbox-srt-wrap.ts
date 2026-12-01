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
import { randomUUID } from 'node:crypto';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import {
  resolveSandboxContext,
  type SandboxContext,
  type SandboxContextResolverDeps,
} from './sandbox-context-resolver.js';
import { buildSrtSandboxConfig } from './sandbox-srt-config.js';

/**
 * The per-activation sandbox-wrap state for the `Bash` tool. `undefined`
 * means the sandbox is disabled for this worker (mirrors
 * `buildSandboxOptions`'s own `undefined`-when-null contract, so `main.ts`
 * can treat "no field on `BuiltinToolContext`" as "sandbox disabled",
 * exactly parallel to how `Options.sandbox` is omitted entirely when
 * undefined). `'unavailable'` means the sandbox IS configured but the
 * `srt` CLI binaries could not be resolved -- every `Bash` call must then
 * fail closed (refuse, never run unsandboxed).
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
 * when `config` is `null` (sandbox disabled or unresolved server-side).
 * Otherwise resolves the sandbox context (home dir, git dirs) via the
 * shared `resolveSandboxContext`, resolves the `srt` binary paths via
 * {@link resolveSrtBinaryPaths}, and returns `{status: 'unavailable'}` when
 * either binary cannot be resolved -- never throws for that case, only for
 * a genuine git-resolution failure propagated from `resolveSandboxContext`
 * (mirrors `buildSandboxOptions`'s own propagation of a non-"not a git
 * repository" failure).
 */
export async function buildSrtSandboxWrapContext(
  config: EmbeddedAgentSandboxConfig | null,
  cwd: string,
  deps: { resolveSandboxContextDeps?: SandboxContextResolverDeps; env?: NodeJS.ProcessEnv } = {},
): Promise<BashSandboxWrapContext | undefined> {
  if (config === null) return undefined;

  const [context, binaries] = await Promise.all([
    resolveSandboxContext(cwd, deps.resolveSandboxContextDeps),
    resolveSrtBinaryPaths(deps.env),
  ]);

  if (binaries === null) {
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

/** What `bash.ts` needs to spawn the wrapped command, plus how to release the per-call config file afterward. */
export interface PreparedSrtInvocation {
  spawnOverride: { bin: string; args: string[] };
  /** Best-effort delete of the per-call config file. Never throws. */
  cleanup(): Promise<void>;
}

/**
 * Builds the per-`Bash`-call `SandboxRuntimeConfig`, writes it to a fresh,
 * uniquely-named file under `os.tmpdir()`, and returns the argv to spawn
 * `srt` with plus a cleanup callback that deletes that file.
 *
 * No elevation and no shared/trusted-dir concern here (unlike PR C's
 * gateway, `lib/sandbox-config-file.ts`): the subprocess already runs as
 * the correct, already-isolated-per-worker OS user, and nothing else reads
 * this directory.
 */
export async function prepareSrtInvocation(
  wrap: Extract<BashSandboxWrapContext, { status: 'enabled' }>,
  command: string,
): Promise<PreparedSrtInvocation> {
  const srtConfig = buildSrtSandboxConfig(wrap.config, wrap.context);
  const configFilePath = path.join(os.tmpdir(), `agent-console-srt-config-${randomUUID()}.json`);
  await Bun.write(configFilePath, JSON.stringify(srtConfig));

  return {
    spawnOverride: {
      bin: wrap.asrtBunPath,
      args: [wrap.asrtCliPath, '--settings', configFilePath, '-c', command],
    },
    cleanup: async () => {
      try {
        await fs.rm(configFilePath, { force: true });
      } catch (err) {
        console.warn(
          `Failed to delete per-command sandbox config file ${configFilePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
