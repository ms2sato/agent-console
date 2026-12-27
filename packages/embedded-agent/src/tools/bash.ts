/**
 * Builtin `Bash` tool: executes a shell command via `sh -c`, confined to the
 * session's locationPath as cwd. Opt-in only (excluded from
 * DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS) — see docs/design/embedded-agent-worker.md
 * Part II.
 *
 * Uses `node:child_process` `spawn` with `detached: true` so the spawned `sh`
 * becomes its own process-group leader. On timeout, the ENTIRE process group
 * is signaled (`process.kill(-pid, ...)`, note the negative pid), so
 * backgrounded/detached grandchildren (e.g. `nohup foo &` inside a
 * non-interactive `sh -c` script, where job control is off and `&` does not
 * fork a new pgid) are killed along with the shell itself.
 */

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { checkBashPermission } from '@agent-console/shared';
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from './types.js';
import { truncateToBytes } from '../truncate.js';
import { buildBashEnv } from './env-cleaner.js';
import { prepareSrtInvocation, SandboxScratchDirIntegrityError } from '../sandbox-srt-wrap.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1;
const KILL_GRACE_MS = 2_000;
const OUTPUT_MAX_BYTES = 16 * 1024;

interface BashArgs {
  command: string;
  timeoutMs: number;
}

export interface RunBashOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /**
   * Optional turn-level abort signal (sourced from `AgentLoop`'s per-turn
   * `AbortController`, threaded via `BuiltinTool.execute`'s third parameter).
   * Firing it kills the process group via the same SIGTERM -> grace ->
   * SIGKILL sequence used on timeout; final settlement still happens from
   * `child.on('close', ...)` once the kill actually takes effect.
   */
  signal?: AbortSignal;
  /**
   * Layer 2 PR E (#2365): when present, spawn THIS binary/argv instead of
   * the default `sh -c command` -- the OS-level sandbox wrap
   * (`sandbox-srt-wrap.ts`'s `prepareSrtInvocation`) uses this to route the
   * command through `srt` instead. Everything else in `runBash` (timeout,
   * abort, process-group kill, output capture/truncation, decoder flush)
   * stays unchanged -- it already operates on `child.pid`/`child.stdout`/
   * `child.stderr`/`child.on(...)` generically, agnostic to what binary is
   * running.
   */
  spawnOverride?: { bin: string; args: string[]; cwd: string };
}

export interface RunBashResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function parseArgs(args: unknown): { ok: true; value: BashArgs } | { ok: false; message: string } {
  const a = (args ?? {}) as Record<string, unknown>;
  if (typeof a.command !== 'string') {
    return { ok: false, message: 'command is required and must be a string' };
  }
  if (a.timeout !== undefined && typeof a.timeout !== 'number') {
    return { ok: false, message: 'timeout must be a number' };
  }
  if (a.description !== undefined && typeof a.description !== 'string') {
    return { ok: false, message: 'description must be a string' };
  }
  const timeoutMs =
    typeof a.timeout === 'number'
      ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, a.timeout))
      : DEFAULT_TIMEOUT_MS;
  return { ok: true, value: { command: a.command, timeoutMs } };
}

/**
 * Spawns `sh -c command` as a detached process-group leader and resolves once
 * the child's stdio streams have closed. Never rejects/throws: infra failures
 * (spawn error, timeout, abort) are reported via the resolved
 * `{ ok: false, ... }` shape so callers don't need a try/catch around this
 * call.
 *
 * @internal Exported for testing (timeout / abort / process-group-kill polarity).
 */
export function runBash(command: string, opts: RunBashOptions): Promise<RunBashResult> {
  return new Promise((resolve) => {
    const { bin, args, cwd } = opts.spawnOverride ?? { bin: 'sh', args: ['-c', command], cwd: opts.cwd };
    const child = spawn(bin, args, {
      cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stdoutBytes = 0;
    const stdoutDecoder = new StringDecoder('utf-8');
    let stderr = '';
    let stderrBytes = 0;
    const stderrDecoder = new StringDecoder('utf-8');
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < OUTPUT_MAX_BYTES) {
        stdout += stdoutDecoder.write(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < OUTPUT_MAX_BYTES) {
        stderr += stderrDecoder.write(chunk);
        stderrBytes += chunk.length;
      }
    });

    // SIGTERM the entire process group, then escalate to SIGKILL after
    // KILL_GRACE_MS if it's still alive. Shared by the timeout path and the
    // abort path below so both signal sources drive the exact same sequence.
    function killProcessGroup(): void {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // ESRCH: process group already gone.
        }
      }
      killTimer = setTimeout(() => {
        if (settled || child.pid === undefined) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ESRCH: process group already gone.
        }
      }, KILL_GRACE_MS);
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
    }, opts.timeoutMs);

    function onAbort(): void {
      if (settled || aborted) return;
      aborted = true;
      killProcessGroup();
    }

    opts.signal?.addEventListener('abort', onAbort);
    if (opts.signal?.aborted) {
      // The signal fired before runBash was even called (or synchronously
      // during spawn, before the listener above could observe the event) —
      // the 'abort' event will not fire again, so trigger the same kill path
      // directly.
      onAbort();
    }

    function settle(result: Omit<RunBashResult, 'stdout' | 'stderr'>): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      // Flush each decoder exactly once to catch any trailing incomplete
      // multi-byte sequence still buffered inside it, BEFORE truncation.
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      resolve({
        ...result,
        stdout: truncateToBytes(stdout, OUTPUT_MAX_BYTES).text,
        stderr: truncateToBytes(stderr, OUTPUT_MAX_BYTES).text,
      });
    }

    child.on('error', (err) => {
      stderr += `\n[Failed to spawn command: ${err.message}]`;
      settle({
        ok: false,
        exitCode: null,
        timedOut: false,
        aborted,
      });
    });

    child.on('close', (code) => {
      settle({
        ok: !timedOut && !aborted,
        exitCode: code,
        timedOut,
        aborted,
      });
    });
  });
}

/**
 * Renders a `RunBashResult` into the single string the wire protocol carries.
 * `result.stdout` / `result.stderr` are already bounded to OUTPUT_MAX_BYTES by
 * `runBash`, so no further truncation happens here.
 */
export function formatBashResult(result: RunBashResult, timeoutMs: number): string {
  let output = '';
  if (result.stdout.length > 0) {
    output += result.stdout;
  }
  if (result.stderr.length > 0) {
    output += `\n\n[stderr]\n${result.stderr}`;
  }
  if (result.aborted) {
    output += `\n\n[Command aborted and its process group was terminated.]`;
  } else if (result.timedOut) {
    output += `\n\n[Command timed out after ${timeoutMs}ms and was killed (process group terminated).]`;
  } else if (result.exitCode === null) {
    output += `\n\n[Killed by signal]`;
  } else if (result.exitCode !== 0) {
    output += `\n\n[Exit code: ${result.exitCode}]`;
  }
  return output.length > 0 ? output : '(no output)';
}

async function execute(args: unknown, ctx: BuiltinToolContext, signal?: AbortSignal): Promise<BuiltinToolResult> {
  const parsed = parseArgs(args);
  if (!parsed.ok) {
    return { ok: false, result: parsed.message };
  }
  const { command, timeoutMs } = parsed.value;

  // Layer 2 PR F3a (#2371): the agent's OWN Claude Code Bash permission
  // rules (deny/ask/allow), applied UNCONDITIONALLY -- regardless of
  // whether the OS-level sandbox below is enabled or disabled for this
  // worker. Runs FIRST, before the sandbox-wrap branches, mirroring the
  // ordering of the server-side `run_process` gateway's own check
  // (`caller-command-execution.ts`'s `spawnCallerCommand`, gated on
  // `context.bashRules !== null`): the permission check is a SEPARATE
  // concern from the sandbox wrap and must not be bypassed just because
  // the sandbox happens to be off (the "Final-state principle" in
  // `docs/design/embedded-agent-os-sandbox.md`). `ctx.bashRules` is
  // `undefined` exactly when the server's `init.sandboxConfig` was `null`,
  // which means the resolver that would have produced the rules object
  // threw at activation (`'unresolved'`) -- NEVER "no settings exist",
  // which resolves successfully server-side to a real, non-null config
  // (empty rules included) and so is never `undefined` here.
  // An unresolved policy may be hiding a `deny` rule, so this REFUSES the
  // call rather than degrading to empty rules -- the same fail-closed rule
  // `caller-command-execution.ts`'s `BashPolicyUnresolvedError` applies to
  // the gateway's own `bashRules` on the identical trigger.
  if (ctx.bashRules === undefined) {
    return {
      ok: false,
      result:
        ctx.sandboxRefusalText ??
        "This agent's Bash permission policy could not be resolved; refusing to run this command.",
    };
  }
  const permission = checkBashPermission(command, ctx.bashRules);
  if (permission.decision === 'blocked' && permission.matchedRule) {
    const { matchedRule } = permission;
    return {
      ok: false,
      result: `Blocked by this agent's Bash permission rule "${matchedRule.pattern}" (${matchedRule.mode}). Matched subcommand: "${matchedRule.subcommand}"`,
    };
  }

  // Layer 2 PR E (#2365): the openai-api engine's OS-level sandbox. `undefined`
  // means the sandbox is disabled for this worker -- unchanged behavior
  // (byte-identical to before this PR). `'unavailable'` means the sandbox IS
  // configured but the `srt` CLI could not be located -- fail closed: refuse
  // this one call rather than run it unsandboxed. `'enabled'` wraps the
  // command through `srt` via an argv override (see `sandbox-srt-wrap.ts`'s
  // header comment for why this never needs shell-escaping, unlike PR C's
  // gateway wrap).
  const wrap = ctx.sandboxWrap;
  if (wrap?.status === 'unavailable') {
    return {
      ok: false,
      result:
        'This command requires the OS-level sandbox, but the sandbox CLI could not be located; refusing to run it unsandboxed.',
    };
  }
  if (wrap?.status === 'enabled') {
    let prepared;
    try {
      prepared = await prepareSrtInvocation(wrap, command, ctx.locationPath);
    } catch (err) {
      if (err instanceof SandboxScratchDirIntegrityError) {
        return {
          ok: false,
          result:
            'This command requires the OS-level sandbox, but its per-call config directory failed an integrity check; refusing to run it unsandboxed.',
        };
      }
      throw err;
    }
    const { spawnOverride, cleanup } = prepared;
    try {
      const result = await runBash(command, {
        cwd: ctx.locationPath,
        env: buildBashEnv(),
        timeoutMs,
        signal,
        spawnOverride,
      });
      return { ok: result.ok, result: formatBashResult(result, timeoutMs) };
    } finally {
      await cleanup();
    }
  }

  const result = await runBash(command, {
    cwd: ctx.locationPath,
    env: buildBashEnv(),
    timeoutMs,
    signal,
  });

  return { ok: result.ok, result: formatBashResult(result, timeoutMs) };
}

export const bashTool: BuiltinTool = {
  name: 'Bash',
  definition: {
    name: 'Bash',
    description:
      'Execute a shell command via sh -c. The command runs with a timeout ' +
      '(default 120000ms, max 600000ms); on timeout the entire process group is killed ' +
      '(SIGTERM, then SIGKILL after a grace period), so backgrounded/detached children ' +
      'do not survive a timeout. Output (stdout/stderr) is truncated to 16 KiB.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to execute' },
        timeout: {
          type: 'number',
          description: 'Optional timeout in milliseconds (default 120000, max 600000)',
        },
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does, 5-10 words',
        },
      },
      required: ['command'],
    },
  },
  execute,
};
