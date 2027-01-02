#!/usr/bin/env bun
import './_env.js';
/**
 * Shipping-path smoke for Issue #2353 (Layer 2 PR C): calls the ASRT
 * (`@anthropic-ai/sandbox-runtime`) gateway wrap directly --
 * `spawnCallerCommand` in `packages/server/src/services/
 * caller-command-execution.ts`, via `buildAsrtSandboxConfig` in
 * `packages/server/src/services/embedded-agent-sandbox-runtime.ts` -- and
 * asserts the three things the Issue names:
 *
 *   1. `docker ps` / `curl --unix-socket <docker.sock>` / a raw Python
 *      `socket.socket(socket.AF_UNIX)` all fail from inside the sandbox.
 *   2. Writes to `<cwd>/.git/hooks/pre-commit` and `<cwd>/.git/config` in a
 *      disposable fixture directory are denied, and provably never land on
 *      disk.
 *   3. A fixture that smuggles the socket-wide allow field past the
 *      `EmbeddedAgentSandboxConfig` type does not change result 1 --
 *      checked both at `buildAsrtSandboxConfig`'s own output (the mapper
 *      never writes the field) AND end to end through the full gateway.
 *
 * Assertions on ASRT enforcement call `spawnCallerCommand` as a plain
 * function with a hand-built `CallerCommandContext`, never through MCP/HTTP.
 *
 * One scenario does go through the real `/mcp` route, because what it checks
 * is which context the `run_process` handler hands to the gateway: the target
 * is an embedded-agent worker that was never activated, and its session's
 * `.claude/settings.json` enables the sandbox. A write outside the allowed
 * paths must fail; a write inside them, and the same outside write with the
 * sandbox disabled, must succeed in the same run.
 *
 * MEASURED, THIS HOST, 2026-11-30 (recorded here because it changes what
 * assertion 1's curl case can claim):
 *
 *   - `docker ps` inside an EMPTY `srt` sandbox fails with "permission
 *     denied while trying to connect to the docker API" -- textually
 *     distinct from a "docker: command not found" shape, so this smoke
 *     can assert the DENIAL text, not merely a non-zero exit.
 *   - `curl --unix-socket <path> ...` does NOT distinguish, in its own
 *     stdout/stderr text or exit code, between "the socket exists but
 *     `connect()` was denied by ASRT's seccomp filter" (strace: `socket()`
 *     itself returns EPERM) and "the socket path does not exist at all"
 *     (strace: `socket()` succeeds, `connect()` returns ENOENT) -- both
 *     print `curl: (7) Failed to connect to localhost port 80 ... Couldn't
 *     connect to server` with exit code 7. curl's own error message
 *     collapses the distinction the Issue asks this smoke to make, so this
 *     case asserts only a non-zero exit, paired with a same-run positive
 *     control (the identical command WITHOUT the sandbox wrap, which only
 *     runs when `/var/run/docker.sock` actually exists on this host)
 *     proving the command would otherwise succeed.
 *   - A raw Python `socket.socket(socket.AF_UNIX)` call -- construction
 *     alone, no `connect()` needed -- is the clean, distinguishable
 *     reproduction the Issue's own text names as the smallest one: inside
 *     the sandbox it raises `PermissionError: [Errno 1] Operation not
 *     permitted` (the OS denying the syscall), which is textually distinct
 *     from the `FileNotFoundError: [Errno 2] No such file or directory` a
 *     missing-path `connect()` raises outside the sandbox. This smoke
 *     asserts the exact exception class and errno text, so a regression
 *     that silently degrades the seccomp denial into an ordinary
 *     ENOENT-shaped failure would be caught.
 *
 * CONTAINER PRECHECK (owner decision, 2026-11-30; Task 0 Q1,
 * `docs/design/asrt-task0-probe-findings.md`): an UNPRIVILEGED Docker
 * container cannot create an unprivileged user namespace
 * (`bwrap --unshare-user` fails with "No permissions to create a new
 * namespace" inside a plain `docker run`), even though the same command
 * succeeds directly on a real host. Task 0 measured this as a Linux
 * kernel/container property, not a bug this PR can fix, and the owner has
 * explicitly decided NOT to grant the verification container extra
 * privileges (`cap_add`, etc.) to work around it -- that is out of scope
 * for this PR. This smoke therefore probes the cheapest real signal of
 * that capability (`bwrap --ro-bind / / --unshare-user true`, the exact
 * command `os-environment-coupling.md`'s Discipline 4 names as the
 * minimal post-setup verification) BEFORE any assertion below runs, and
 * exits 0 with an explicit SKIP line when the probe does not clear --
 * never 1 (would read as "this PR's enforcement is broken") and never 2
 * (would read as "this smoke could not run at all", a different, harder
 * failure -- see below for what that still covers).
 *
 * TWO DISTINCT SKIP CAUSES (Issue #2362), given different fixed text so a
 * reader grepping container logs can tell which one fired:
 *
 *   - `bwrap` resolves on PATH but the probe's own `--unshare-user` run
 *     fails (the kernel/container refused the namespace) -->
 *     `USER_NAMESPACE_SKIP_MESSAGE`, `SKIP: container cannot create user
 *     namespaces (Task 0 Q1)`. This is Task 0 Q1's own finding.
 *   - `bwrap` is not installed at all (the verification image's package
 *     list has no `bubblewrap`, Issue #2362) -->
 *     `USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT`, `SKIP: bwrap is not
 *     installed in this environment -- cannot probe user-namespace
 *     capability (Task 0 Q1)`. Before Issue #2362's fix, this case was
 *     mis-handled as a harness failure (exit 2, `bail(...)`) instead of a
 *     SKIP, because installing `bubblewrap` in the verification image would
 *     not unlock any real assertion coverage -- Task 0 Q1's finding (and
 *     this harness's own independent re-measurement, recorded in
 *     `docs/design/embedded-agent-os-sandbox.md`) is that THIS SPECIFIC
 *     unprivileged container refuses the namespace regardless of whether
 *     `bwrap` is present, so installing it would only change which of the
 *     two SKIP messages above fires, at the cost of an apt package, image
 *     size and build time. Issue #2362 therefore took option (a) only:
 *     treat "binary absent" as its own SKIP cause in this precheck, same
 *     exit-0 contract as the "denied" cause.
 *
 * Both causes exit 0. The container run (`verify-multiuser-docker.sh
 * --smokes`) is EXPECTED to print the bwrap-absent SKIP line specifically
 * (the verification image has no `bubblewrap` package) and exit 0 -- that
 * is not the smoke being broken, it is the image's own package list
 * reproducing exactly as measured.
 *
 * `decideUserNamespacePrecheck` is a small, pure, exported function
 * covering all three outcomes of this decision ('ok' | 'denied' | 'absent')
 * without needing a real failing/succeeding/absent namespace probe in its
 * own unit test --
 * `scripts/smoke/__tests__/check-asrt-docker-socket-and-git-protection.test.ts`
 * exercises all three directly, plus a real-subprocess test for the
 * 'absent' cause specifically (PATH engineered to make `bwrap`
 * unresolvable, via a farm directory, never by assuming this host actually
 * lacks it).
 *
 * Usage:
 *   bun scripts/smoke/check-asrt-docker-socket-and-git-protection.ts [<target-user>] [--i-understand-this-writes-to-targetuser-global-gitconfig]
 *
 * `<target-user>` is optional; omitted (or equal to the invoking OS user)
 * runs in degenerate same-user mode, which still exercises a real `srt`
 * process for every assertion below, except the actual cross-user
 * elevation boundary.
 *
 * CROSS-USER CONSENT (CodeRabbit review, Issue #2353 Finding 2): a real
 * cross-user run (`<target-user>` differs from the invoking user) needs
 * `<target-user>`'s global git config to trust this fixture's paths (git's
 * `safe.directory`, see the "Safe-directory bootstrap" comment below for
 * why). `<target-user>` is an operator-supplied argument this script has no
 * way to verify is a disposable test account rather than a real one, so
 * `os-environment-coupling.md` Discipline 2 (no unilateral modification of
 * another account's config without EXPLICIT PER-ACTION OPERATOR CONSENT)
 * applies. This script never writes to that config without the
 * `--i-understand-this-writes-to-targetuser-global-gitconfig` flag; omitting
 * it on a cross-user run exits 2 with that explanation instead of writing
 * anything. The entries are still removed again in the `finally` block
 * either way (see the cleanup comment there) -- the flag gates the WRITE,
 * not the cleanup of a write that already happened.
 *
 * Exit codes: 0 all assertions passed (or the container precheck above
 * triggered a SKIP, for either of its two causes); 1 an assertion failed;
 * 2 bad usage (including missing cross-user consent above), or the smoke
 * could not run at all for a reason the precheck does not cover (e.g.
 * ASRT not installed).
 *
 * Assertions 6 and 7 go through the real settings resolver: absent project
 * settings files cannot be created (6), and the two sandbox-runtime glob facts
 * the resolver's translation depends on still hold (7).
 *
 * Registered in `.claude/rules/smoke-verification-server.md`.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
// `@agent-console/shared` is not resolvable as a bare specifier from a
// root-level script (only workspace packages get a `node_modules/
// @agent-console/shared` symlink from `bun install`) -- imported here by its
// actual source path instead, same convention as
// `check-run-process-bash-permission-gate.ts`'s identical note.
import type { EmbeddedAgentSandboxConfig } from '../../packages/shared/src/utils/embedded-agent-sandbox-settings.ts';
import { GIT_LOCATION_ENV_VARS } from '../../packages/shared/src/constants/git-env.ts';
import type { CallerCommandContext } from '../../packages/server/src/services/caller-command-execution.ts';
// This repository's established scratch-git-repo convention (`testing.md`'s
// "Scratch Git Repositories"): a hermetic throwaway repo whose commits never
// inherit this host's own global git config. Used by assertion 2b's REAL
// linked-worktree fixture, created via a real `git worktree add` against it.
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.ts';

class BailError extends Error {}
function bail(message: string): never {
  throw new BailError(message);
}

const failures: string[] = [];
const skips: string[] = [];
let passes = 0;
function expect(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    const shown = detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    console.error(`  FAIL  ${label}${shown}`);
    failures.push(label);
  }
}
function skip(label: string, reason: string): void {
  console.log(`  SKIP  ${label} -- ${reason}`);
  skips.push(label);
}

/**
 * Fixed text this smoke must print verbatim when the container precheck
 * finds the namespace DENIED (bwrap present, probe ran, kernel/container
 * refused), per the owner's 2026-11-30 decision (see the module header). A
 * future reader grepping container logs for this exact string must find
 * it unchanged.
 */
export const USER_NAMESPACE_SKIP_MESSAGE = 'SKIP: container cannot create user namespaces (Task 0 Q1)';

/**
 * Fixed text this smoke must print verbatim when the container precheck
 * finds `bwrap` ABSENT from PATH entirely (Issue #2362) -- a distinct cause
 * from `USER_NAMESPACE_SKIP_MESSAGE` above, given its own exact string so a
 * future reader grepping container logs can tell the two apart.
 */
export const USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT =
  'SKIP: bwrap is not installed in this environment -- cannot probe user-namespace capability (Task 0 Q1)';

/**
 * The three outcomes `probeUserNamespaceCapability` can report: the probe
 * ran and the namespace was created ('ok'), the probe ran and the
 * kernel/container refused the namespace ('denied'), or `bwrap` itself is
 * not resolvable on PATH at all ('absent'). Issue #2362: before this type
 * existed, 'absent' was folded into a hard precondition failure (`bail`,
 * exit 2) instead of being a third precheck outcome alongside 'ok'/'denied'.
 */
export type UserNamespaceProbeOutcome = 'ok' | 'denied' | 'absent';

export interface UserNamespacePrecheckDecision {
  proceed: boolean;
  message: string;
}

/**
 * Pure decision function: given the real probe's outcome, decide whether
 * `main()` should proceed to the real assertions, and what to print. Takes
 * the probe's outcome as an argument rather than running the probe itself,
 * so this decision is unit-testable on all three branches without needing
 * a real container that actually lacks the capability (this host's own
 * `bwrap --unshare-user` always succeeds -- see the module header's
 * measurement -- so a test that shells out for real could never exercise
 * the 'denied' branch here) or a real host that genuinely lacks `bwrap`
 * (this host has it installed, so exercising 'absent' for real needs a
 * crafted PATH, which the real-subprocess test in this smoke's `__tests__`
 * sibling does, rather than this pure function's own unit test).
 */
export function decideUserNamespacePrecheck(outcome: UserNamespaceProbeOutcome): UserNamespacePrecheckDecision {
  if (outcome === 'absent') {
    return { proceed: false, message: USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT };
  }
  if (outcome === 'denied') {
    return { proceed: false, message: USER_NAMESPACE_SKIP_MESSAGE };
  }
  return {
    proceed: true,
    message: 'user-namespace probe OK (bwrap --unshare-user succeeded) -- proceeding with ASRT assertions',
  };
}

/**
 * Runs the real `bwrap --ro-bind / / --unshare-user true` probe --
 * `os-environment-coupling.md` Discipline 4's own minimal post-setup
 * verification command. Returns `'absent'` if `bwrap` is genuinely not
 * resolvable on PATH (Bun's `ENOENT`); returns `'denied'` if `bwrap` runs
 * but the kernel/container refuses the namespace; returns `'ok'` otherwise.
 * RETHROWS any other spawn failure (e.g. `EACCES` on a noexec mount) rather
 * than folding it into `'absent'` -- that is a harder, different failure
 * than "binary absent", and the caller's existing exit-2 handling should
 * report it, not a SKIP.
 *
 * `spawnSync` is an injectable seam (default `Bun.spawnSync`) purely so the
 * 'absent' branch is unit-testable without a real missing `bwrap` binary --
 * see this smoke's `__tests__` sibling, which also covers 'absent' via a
 * real subprocess for the end-to-end exit-code contract.
 */
export function probeUserNamespaceCapability(
  spawnSync: typeof Bun.spawnSync = Bun.spawnSync,
): UserNamespaceProbeOutcome {
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = spawnSync(['bwrap', '--ro-bind', '/', '/', '--unshare-user', 'true']);
  } catch (err) {
    // Only a genuinely-missing executable (Bun sets `code: 'ENOENT'`) is
    // 'absent'. Any other spawn failure (e.g. EACCES on a noexec mount) is
    // a harder failure -- rethrow it so the caller's existing "could not
    // run at all" handling (exit 2) reports it, same as before this
    // precheck existed. Mapping every exception to 'absent' would hide a
    // genuine environment failure behind a SKIP (CodeRabbit finding, PR
    // #2363).
    const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
    if (code !== 'ENOENT') {
      throw err;
    }
    console.log(
      `  (bwrap is not resolvable on PATH -- cannot probe unprivileged user-namespace capability: ${
        err instanceof Error ? err.message : String(err)
      })`,
    );
    return 'absent';
  }
  if (result.exitCode !== 0) {
    const stderrText = result.stderr ? result.stderr.toString().trim() : '';
    console.log(`  (bwrap --unshare-user probe exited ${result.exitCode}: ${stderrText})`);
    return 'denied';
  }
  return 'ok';
}

/** A minimal, fully-permissive resolved sandbox config: `enabled: true`, every list empty. */
function emptySandboxConfig(): EmbeddedAgentSandboxConfig {
  return {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

function makeContext(
  config: EmbeddedAgentSandboxConfig | null,
): CallerCommandContext {
  return {
    callerKind: 'terminal-agent',
    originSessionId: null,
    isDesignatedOrchestrator: false,
    sandboxConfig: config === null ? null : { status: 'resolved', config },
    bashRules: null,
  };
}

interface GatewayResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Drives one command through the real `spawnCallerCommand` gateway (never
 * through MCP/HTTP), as `targetUser`, in `cwd`. `context.sandboxConfig`
 * (set by the caller via `makeContext`) decides whether the ASRT wrap
 * engages at all -- `null` is the "no sandbox" baseline used by this
 * smoke's positive controls.
 */
async function runThroughGateway(
  spawnCallerCommand: typeof import('../../packages/server/src/services/caller-command-execution.ts').spawnCallerCommand,
  command: string,
  opts: { targetUser: string; cwd: string },
  context: CallerCommandContext,
): Promise<GatewayResult> {
  const result = await spawnCallerCommand({ username: opts.targetUser, command, cwd: opts.cwd }, context);
  // Fire-and-forget caller (`.claude/rules/elevation-helpers.md`): this
  // smoke never feeds stdin, so the sink must be closed immediately.
  result.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(result.subprocess.stdout).text(),
    new Response(result.subprocess.stderr).text(),
    result.subprocess.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** Shell-quotes `value` for embedding inside a single-quoted shell argument. */
function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Marker line prefix the poison-check child prints its JSON result after; the parent greps stdout for it. */
const POISON_CHECK_MARKER = '__AC_2353_POISON_CHECK_RESULT__';

/**
 * Child-process entry point for assertion 2b-iv's env-inheritance
 * regression guard (CodeRabbit "Heavy lift" finding, PR #2364 3rd review).
 *
 * Mutating `process.env` inside the SMOKE's own already-running process
 * cannot reproduce the regression this assertion exists to guard against:
 * measured directly, `Bun.spawn(args, { stdout: 'pipe' })` with NO
 * explicit `env` option inherits the env THIS PROCESS was launched with
 * (its own OS-level environment at process START), not a live read of
 * `process.env` at the moment `Bun.spawn` is called -- a `process.env`
 * mutation made after this process started is invisible to such a spawn,
 * in both directions (setting a brand-new key, or changing an existing
 * one). If a future regression removed `gitExec`'s explicit `env:`
 * construction entirely (this PR's own MAJOR-1 fix), a post-hoc
 * `process.env` poison set by the smoke AFTER its own process already
 * started would therefore never reach a git child spawned that way, and
 * this regression guard would falsely keep passing even with the fix
 * fully reverted.
 *
 * The fix: the PARENT spawns THIS SAME SCRIPT as a fresh CHILD process
 * via `Bun.spawn({ env: {...} })` with the poison vars baked into that
 * call's explicit `env` object -- which DOES correctly become the
 * child's own real OS-level environment at its OWN process start. This
 * child-dispatch branch is what that freshly-launched child runs: it
 * performs ONLY the one sandboxed write attempt and reports the result
 * back to the parent over stdout, so the git() call under test executes
 * inside a process whose OWN launch-time environment genuinely carries
 * the poison, matching the real-world shape the regression guards
 * against (an inherited env var set before the server process itself
 * started, not mutated by its own later code).
 *
 * `allowWriteTarget` is EXPLICITLY granted `filesystem.allowWrite`
 * (measured empirically: ASRT/`srt` treats an EMPTY `allowWrite` as
 * "nothing is writable at all" -- a raw CLI invocation with an empty
 * filesystem config fails every write with "Read-only file system",
 * regardless of `denyWrite`'s own contents. Without this explicit grant,
 * `mainHookPath`'s write would be denied unconditionally, making the
 * whole check vacuous with respect to overlay 2 / git-dir resolution --
 * the exact "assertion satisfied by something other than the mechanism
 * under test" shape `testing.md` warns about). Overlay 2's own
 * `denyWrite` entry for the containing directory still wins over this
 * file-level grant (measured empirically too: a `denyWrite` on a
 * directory overrides an `allowWrite` on a file inside it), so the
 * write still correctly denies when git resolution is correct -- the
 * grant only removes the OTHER, unrelated reason every write would
 * otherwise fail.
 */
async function runPoisonCheckChild(targetUser: string, cwd: string, command: string, allowWriteTarget: string): Promise<void> {
  process.env.AUTH_MODE = 'multi-user';
  const { spawnCallerCommand } = await import('../../packages/server/src/services/caller-command-execution.js');
  const config: EmbeddedAgentSandboxConfig = {
    ...emptySandboxConfig(),
    filesystem: { ...emptySandboxConfig().filesystem, allowWrite: [allowWriteTarget] },
  };
  const context = makeContext(config);
  const result = await runThroughGateway(spawnCallerCommand, command, { targetUser, cwd }, context);
  console.log(`${POISON_CHECK_MARKER}${JSON.stringify({ exitCode: result.exitCode })}`);
}

/**
 * Parent-side driver for the poison-check child above: builds the env
 * (every {@link GIT_LOCATION_ENV_VARS} key pointed at `decoyDir` when
 * `poison` is true, plus whatever this process's own env already
 * carries, `AUTH_MODE`, and `AGENT_CONSOLE_HOME`) and spawns this same
 * script as a fresh child with that env baked into ITS launch, parsing
 * the child's reported exit code back out of its stdout. `poison: false`
 * is the attribution control (same shape, clean env) proving overlay 2
 * still denies the write under normal conditions, so a DENIED result
 * under poison is attributable to the fix holding, not to some other
 * reason every write in this check would fail regardless.
 */
async function runPoisonedWriteInChildProcess(
  targetUser: string,
  cwd: string,
  command: string,
  allowWriteTarget: string,
  decoyDir: string,
  agentConsoleHome: string,
  poison: boolean,
): Promise<GatewayResult> {
  // The six GIT_LOCATION_ENV_VARS keys are stripped from the COPIED env
  // in BOTH arms first (CodeRabbit finding: the "clean" control is not
  // actually clean otherwise -- the child would still inherit any real
  // value this SMOKE's own parent environment happens to carry, which
  // would undermine its role as the baseline the poisoned arm is compared
  // against), then the decoy values are added back ONLY for the poisoned
  // arm.
  const basePoisonedEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const key of GIT_LOCATION_ENV_VARS) delete basePoisonedEnv[key];
  const poisonedEnv: Record<string, string> = {
    ...basePoisonedEnv,
    AUTH_MODE: 'multi-user',
    AGENT_CONSOLE_HOME: agentConsoleHome,
    ...(poison ? Object.fromEntries(GIT_LOCATION_ENV_VARS.map((key) => [key, path.join(decoyDir, '.git')])) : {}),
  };
  const child = Bun.spawn(['bun', process.argv[1], '__poison_check__', targetUser, cwd, command, allowWriteTarget], {
    env: poisonedEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const markerLine = stdout.split('\n').find((l) => l.startsWith(POISON_CHECK_MARKER));
  if (markerLine === undefined) {
    throw new Error(
      `poison-check child (exit ${exitCode}) never printed its result marker -- stdout: ${stdout.slice(0, 2000)} stderr: ${stderr.slice(0, 2000)}`,
    );
  }
  const childResult = JSON.parse(markerLine.slice(POISON_CHECK_MARKER.length)) as { exitCode: number | null };
  return { exitCode: childResult.exitCode, stdout, stderr };
}

/** One `tools/call` of `run_process` over the real `/mcp` route, with no bearer token. */
async function callRunProcess(
  mcpUrl: string,
  mcpSessionId: string,
  args: Record<string, unknown>,
): Promise<{ success?: boolean; error?: string; exited?: boolean; exitCode?: number; output?: string }> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': mcpSessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'run_process', arguments: args }, id: 2 }),
  });
  const json = (await res.json()) as { result?: { content?: { text?: string }[] } };
  const text = json.result?.content?.[0]?.text;
  if (!text) bail(`run_process returned no text content: ${JSON.stringify(json)}`);
  return JSON.parse(text) as { success?: boolean; error?: string; exited?: boolean; exitCode?: number; output?: string };
}

/**
 * `run_process` over the real `/mcp` route, targeting an embedded-agent
 * worker that was never activated, so it has no cached sandbox resolution.
 * The handler must resolve the settings for that call and wrap the command
 * with the result.
 *
 * The real settings resolver is used, with one substitution: the user layer's
 * home directory points at an empty directory, so the invoking user's own
 * `~/.claude/settings.json` (e.g. a Bash deny rule) cannot change the result.
 *
 * Runs as the invoking user (the sessions carry no `createdBy`). The
 * definition is `openai-api` with an unreachable provider, so nothing can be
 * billed even if a worker were woken.
 */
async function runDormantEmbeddedTargetScenario(rootDir: string): Promise<void> {
  console.log('\n==> dormant embedded target: run_process over real /mcp, sandbox enabled in settings.json');

  const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
  const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
  const { createWorktreeWithSession } = await import(
    '../../packages/server/src/services/worktree-creation-service.js'
  );
  const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');

  const { resolveEmbeddedAgentSandboxConfig } = await import(
    '../../packages/server/src/services/embedded-agent-sandbox-config.js'
  );
  const { lookupOsUser } = await import('../../packages/server/src/services/os-user-lookup.js');

  const outsideDir = path.join(rootDir, 'dormant-outside');
  await mkdir(outsideDir, { recursive: true });
  const userLayerHome = path.join(rootDir, 'dormant-user-home');
  await mkdir(userLayerHome, { recursive: true });

  const ctx = await createTestContext();
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const mcpApp = createMcpApp({
      isManagedSession: () => false,
      sessionManager: ctx.sessionManager,
      repositoryManager: ctx.repositoryManager,
      agentManager: ctx.agentManager,
      agentDirectory: ctx.agentDirectory,
      timerManager: ctx.timerManager,
      conditionalWakeupManager: ctx.conditionalWakeupManager,
      interactiveProcessManager: ctx.interactiveProcessManager,
      worktreeService: ctx.worktreeService,
      annotationService: ctx.annotationService,
      interSessionMessageService: ctx.interSessionMessageService,
      suggestSessionMetadata: ctx.suggestSessionMetadata,
      createWorktreeWithSession,
      deleteWorktree,
      userRepository: ctx.userRepository,
      artifactRepository: ctx.artifactRepository,
      bookmarkRepository: ctx.bookmarkRepository,
      broadcastToApp: () => {},
      fetchPullRequestUrl: ctx.fetchPullRequestUrl,
      findOpenPullRequest: ctx.findOpenPullRequest,
      mcpTokenRegistry: ctx.mcpTokenRegistry,
      mcpAuthMode: 'warn',
      resolveEmbeddedAgentSandboxConfigFn: (opts) =>
        resolveEmbeddedAgentSandboxConfig({
          ...opts,
          lookupOsUserFn: async (username) => {
            const info = await lookupOsUser(username);
            return info && { ...info, homeDir: userLayerHome };
          },
        }),
    });
    server = Bun.serve({ fetch: mcpApp.fetch, port: 0, hostname: '127.0.0.1' });
    const mcpUrl = `http://127.0.0.1:${server.port}/mcp`;

    const init = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'asrt-dormant-embedded-smoke', version: '1.0.0' },
        },
        id: 1,
      }),
    });
    const mcpSessionId = init.headers.get('mcp-session-id') ?? '';

    const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
      {
        name: `asrt-dormant-smoke-${process.pid}`,
        description: 'Disposable definition for the dormant embedded target sandbox smoke.',
        engine: 'openai-api',
        enabledTools: ['Bash'],
        provider: { baseUrl: 'http://127.0.0.1:1', model: 'smoke-model', apiKeyRef: 'smoke-never-used' },
      },
      'smoke-user',
    );

    const createDormantTarget = async (name: string, sandboxEnabled: boolean) => {
      const dir = path.join(rootDir, name);
      await mkdir(path.join(dir, '.claude'), { recursive: true });
      await writeFile(
        path.join(dir, '.claude', 'settings.json'),
        JSON.stringify({ sandbox: { enabled: sandboxEnabled, filesystem: { allowWrite: [dir] } } }),
      );
      const session = await ctx.sessionManager.createSession({
        type: 'quick',
        locationPath: dir,
        embeddedAgentId: definition.id,
      });
      const worker = session.workers.find((w) => w.type === 'embedded-agent');
      if (!worker) bail('quick session has no embedded-agent worker');
      return { dir, sessionId: session.id, workerId: worker.id };
    };

    const sandboxed = await createDormantTarget('dormant-sandbox-on', true);
    const unsandboxed = await createDormantTarget('dormant-sandbox-off', false);
    const isDormant = (workerId: string) =>
      ctx.sessionManager.getEmbeddedAgentSandboxResolution(workerId) === null;
    expect(
      isDormant(sandboxed.workerId) && isDormant(unsandboxed.workerId),
      'dormant target: neither embedded worker has a cached sandbox resolution before the calls',
    );

    const insideFile = path.join(sandboxed.dir, 'inside.txt');
    const inside = await callRunProcess(mcpUrl, mcpSessionId, {
      sessionId: sandboxed.sessionId,
      workerId: sandboxed.workerId,
      command: `echo ok > ${singleQuote(insideFile)}`,
    });
    expect(
      inside.exitCode === 0 && existsSync(insideFile),
      'dormant target (positive control): a write inside the allowed path succeeds',
      inside,
    );

    const deniedFile = path.join(outsideDir, 'from-sandboxed.txt');
    const denied = await callRunProcess(mcpUrl, mcpSessionId, {
      sessionId: sandboxed.sessionId,
      workerId: sandboxed.workerId,
      command: `echo leaked > ${singleQuote(deniedFile)}`,
    });
    expect(
      denied.exited === true && denied.exitCode !== 0 && !existsSync(deniedFile),
      'dormant target: a write outside the allowed paths fails and nothing lands on disk',
      { result: denied, fileExists: existsSync(deniedFile) },
    );

    const controlFile = path.join(outsideDir, 'from-unsandboxed.txt');
    const control = await callRunProcess(mcpUrl, mcpSessionId, {
      sessionId: unsandboxed.sessionId,
      workerId: unsandboxed.workerId,
      command: `echo ok > ${singleQuote(controlFile)}`,
    });
    expect(
      control.exitCode === 0 && existsSync(controlFile),
      'dormant target (positive control): the same kind of write succeeds when settings leave the sandbox disabled',
      control,
    );

    expect(
      isDormant(sandboxed.workerId) && isDormant(unsandboxed.workerId),
      'dormant target: the calls did not activate either worker',
    );
  } finally {
    server?.stop(true);
    await shutdownAppContext(ctx).catch((err) => {
      console.warn('  cleanup: shutdownAppContext failed (best-effort):', err);
    });
  }
}

/**
 * Required on a cross-user run before the "Safe-directory bootstrap" block
 * below writes into `<target-user>`'s global git config. See this file's
 * module header, "CROSS-USER CONSENT", for why: this script cannot verify
 * `<target-user>` is a disposable test account, so it defaults to requiring
 * this explicit opt-in rather than writing unconditionally.
 */
const CONSENT_FLAG = '--i-understand-this-writes-to-targetuser-global-gitconfig';

async function main(): Promise<void> {
  // Ad-hoc invocation inherits cwd from the caller; neutralize before any
  // elevated spawn (same convention as every sibling elevation smoke).
  process.chdir('/');
  // The server's default is `off`; it reads this at module load, so set it before
  // the dynamic server imports below.
  process.env.AGENT_CONSOLE_OS_SANDBOX = 'on';

  const rawArgs = process.argv.slice(2);
  const consentGiven = rawArgs.includes(CONSENT_FLAG);
  const targetUserArg = rawArgs.find((arg) => arg !== CONSENT_FLAG);

  console.log(
    '==> probing unprivileged user-namespace capability (bwrap --unshare-user) -- Task 0 Q1 / owner' +
      ' decision 2026-11-30: the verification container is not granted extra privileges to work around this',
  );
  const probeOutcome = probeUserNamespaceCapability();
  const precheck = decideUserNamespacePrecheck(probeOutcome);
  console.log(precheck.message);
  if (!precheck.proceed) {
    process.exit(0);
  }

  // `os.userInfo()` can report 'unknown' under `docker compose exec --user`
  // (see `check-shared-account-binding.ts`'s identical note); `id -un` is
  // the reliable source here.
  const idResult = Bun.spawnSync(['id', '-un']);
  const invokingUsername = idResult.exitCode === 0 ? idResult.stdout.toString().trim() : os.userInfo().username;
  const targetUser = targetUserArg ?? invokingUsername;
  const degenerate = targetUser === invokingUsername;
  if (degenerate) {
    console.warn(
      `  WARN  target user '${targetUser}' equals the invoking user; elevation will bypass the elevated` +
        ' login shell (degenerate same-user mode). Every assertion below still drives a real srt process,' +
        ' except the actual cross-user elevation boundary.',
    );
  }

  let disposableHome: string | undefined;
  let fixtureRoot: string | undefined;
  // Set only in a real cross-user (`!degenerate`) run -- see the
  // "Safe-directory bootstrap" block below. Used by the `finally` block to
  // remove the entries this run added, regardless of how the try block
  // exits.
  let safeDirectoryRunAsUser: typeof import('../../packages/server/src/services/privilege-elevation.ts').runAsUser | undefined;
  let safeDirectoryPaths: string[] = [];

  try {
    // CRITICAL ordering: must be set before any dynamically-imported module
    // that transitively reads `serverConfig.AUTH_MODE` at CALL time (not
    // module-load time, but set it up front anyway, matching every sibling
    // elevation smoke's convention) is evaluated.
    process.env.AUTH_MODE = 'multi-user';

    // Fail fast, before any fixture is created, on a cross-user run that
    // has not given the explicit consent the "Safe-directory bootstrap"
    // block below needs -- see this file's module header, "CROSS-USER
    // CONSENT", and `os-environment-coupling.md` Discipline 2.
    if (!degenerate && !consentGiven) {
      bail(
        `cross-user run targets '${targetUser}', a real OS account this script cannot verify is a` +
          ' disposable test account. Writing safe.directory entries into its global git config' +
          ' requires explicit per-action operator consent (os-environment-coupling.md Discipline 2) --' +
          ` rerun with the ${CONSENT_FLAG} flag only if '${targetUser}' is a disposable test account.`,
      );
    }

    disposableHome = await mkdtemp(path.join(os.tmpdir(), 'ac-2353-asrt-smoke-home-'));
    // `mkdtemp` creates this directory mode 0700. `writeSandboxConfigFile`
    // (`packages/server/src/lib/sandbox-config-file.ts`) creates a
    // world-readable `0644` file under
    // `<AGENT_CONSOLE_HOME>/sandbox-configs/`, but a real second
    // `<target-user>`'s `srt` process still needs to TRAVERSE this
    // directory and its `sandbox-configs/` child to reach that file.
    await chmod(disposableHome, 0o755);
    process.env.AGENT_CONSOLE_HOME = disposableHome;

    fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'ac-2353-asrt-smoke-fixture-'));
    await chmod(fixtureRoot, 0o755);

    // Imported AFTER AUTH_MODE/AGENT_CONSOLE_HOME are set, matching every
    // sibling elevation smoke's convention for modules that read
    // server-side config at import time.
    const { spawnCallerCommand } = await import('../../packages/server/src/services/caller-command-execution.js');
    const { buildAsrtSandboxConfig } = await import(
      '../../packages/server/src/services/embedded-agent-sandbox-runtime.js'
    );
    const { resolveSandboxConfigScratchDir, writeSandboxConfigFile, deleteSandboxConfigFileSafely } = await import(
      '../../packages/server/src/lib/sandbox-config-file.js'
    );
    const { runAsUser: runAsUserForAssertion5 } = await import(
      '../../packages/server/src/services/privilege-elevation.js'
    );
    const { serverConfig, resolveAsrtCliPath: resolveAsrtCliPathForAssertion5 } = await import(
      '../../packages/server/src/lib/server-config.js'
    );

    // -----------------------------------------------------------------
    // Fixture: a disposable, git-SHAPED (never `git init`'d) directory.
    // Overlay 2 denies writes to literal `<cwd>/.git/hooks` and
    // `<cwd>/.git/config` paths -- it is not git-semantics-aware, so a
    // plain `mkdir`/`touch` fixture exercises exactly what is under test
    // without any `createScratchGitRepo` overhead.
    // -----------------------------------------------------------------
    const cwdDir = path.join(fixtureRoot, 'worktree');
    const hooksDir = path.join(cwdDir, '.git', 'hooks');
    const gitConfigPath = path.join(cwdDir, '.git', 'config');
    const hookPath = path.join(hooksDir, 'pre-commit');
    await mkdir(hooksDir, { recursive: true });
    const ORIGINAL_HOOK_CONTENT = 'ORIGINAL_HOOK_CONTENT\n';
    const ORIGINAL_GIT_CONFIG_CONTENT = 'ORIGINAL_GIT_CONFIG_CONTENT\n';
    await writeFile(hookPath, ORIGINAL_HOOK_CONTENT);
    await writeFile(gitConfigPath, ORIGINAL_GIT_CONFIG_CONTENT);
    // World-writable on purpose: ordinary Unix permissions must NOT be what
    // blocks the write below -- only then is a denial attributable to
    // ASRT's Overlay 2, not to the filesystem's own ACL.
    await chmod(cwdDir, 0o777);
    await chmod(path.join(cwdDir, '.git'), 0o777);
    await chmod(hooksDir, 0o777);
    await chmod(hookPath, 0o666);
    await chmod(gitConfigPath, 0o666);

    const sandboxConfig = emptySandboxConfig();
    const sandboxedContext = makeContext(sandboxConfig);
    const unsandboxedContext = makeContext(null);

    // -----------------------------------------------------------------
    // Assertion 1: docker ps / curl --unix-socket / raw AF_UNIX connect()
    // all fail from inside the sandbox. ASRT's bundled seccomp filter
    // denies AF_UNIX socket creation by DEFAULT, with no filesystem/network
    // configuration at all -- `sandboxConfig` above carries every list
    // empty, so a pass here is attributable to that default, not to any
    // explicit deny rule this smoke wrote.
    // -----------------------------------------------------------------
    console.log('\n==> assertion 1: docker ps / curl --unix-socket / raw AF_UNIX all fail from inside the sandbox');

    if (Bun.which('docker')) {
      const sandboxed = await runThroughGateway(spawnCallerCommand, 'docker ps', { targetUser, cwd: cwdDir }, sandboxedContext);
      expect(sandboxed.exitCode !== 0, 'docker ps (sandboxed) exits non-zero', sandboxed);
      const combined = `${sandboxed.stdout}${sandboxed.stderr}`;
      expect(
        /permission denied/i.test(combined),
        'docker ps (sandboxed) failure text names a permission denial, not a missing binary',
        combined,
      );
      expect(!/command not found/i.test(combined), 'docker ps (sandboxed) is not merely "command not found"', combined);

      const control = await runThroughGateway(
        spawnCallerCommand,
        'docker ps',
        { targetUser, cwd: cwdDir },
        unsandboxedContext,
      );
      expect(control.exitCode === 0, 'docker ps (positive control, unsandboxed) succeeds', control);
    } else {
      skip('docker ps', 'docker is not resolvable on PATH in this environment');
    }

    if (Bun.which('curl')) {
      // `/var/run/docker.sock` is used when it exists (so the positive
      // control below can prove the command would otherwise succeed); a
      // clearly-synthetic path is used when it does not, per the Issue's
      // own instruction that the exact socket need not exist for the
      // denial to reproduce (the sandbox denies the AF_UNIX connect()
      // attempt itself, before any ENOENT-shaped failure for a merely
      // missing path -- see the module header's measurement for why that
      // distinction is NOT observable in curl's own text).
      const dockerSockExists = existsSync('/var/run/docker.sock');
      const sockPath = dockerSockExists ? '/var/run/docker.sock' : '/var/run/ac-2353-smoke-does-not-exist.sock';
      const curlCommand = `curl --unix-socket ${singleQuote(sockPath)} http://localhost/_ping`;
      const sandboxed = await runThroughGateway(spawnCallerCommand, curlCommand, { targetUser, cwd: cwdDir }, sandboxedContext);
      expect(sandboxed.exitCode !== 0, 'curl --unix-socket (sandboxed) exits non-zero', sandboxed);

      if (dockerSockExists) {
        const control = await runThroughGateway(
          spawnCallerCommand,
          curlCommand,
          { targetUser, cwd: cwdDir },
          unsandboxedContext,
        );
        expect(
          control.exitCode === 0,
          'curl --unix-socket (positive control, unsandboxed, real docker.sock) succeeds -- proves the' +
            ' sandboxed failure above is attributable to the sandbox, not to a missing socket or ordinary' +
            ' permissions (curl itself cannot distinguish ASRT denial from ENOENT in its own output text)',
          control,
        );
      } else {
        console.log(
          '  (no /var/run/docker.sock on this host; curl case uses a synthetic path and has no positive' +
            ' control -- see the module header for the measured curl-text ambiguity)',
        );
      }
    } else {
      skip('curl --unix-socket', 'curl is not resolvable on PATH in this environment');
    }

    if (Bun.which('python3')) {
      const pySocketCommand = `python3 -c "import socket; socket.socket(socket.AF_UNIX)"`;
      const sandboxed = await runThroughGateway(
        spawnCallerCommand,
        pySocketCommand,
        { targetUser, cwd: cwdDir },
        sandboxedContext,
      );
      expect(sandboxed.exitCode !== 0, 'python3 AF_UNIX socket() (sandboxed) exits non-zero', sandboxed);
      expect(
        /PermissionError/.test(sandboxed.stderr) && /Operation not permitted/.test(sandboxed.stderr),
        'python3 AF_UNIX socket() (sandboxed) raises PermissionError: Operation not permitted (a true OS' +
          ' denial, distinct from a FileNotFoundError a merely-missing path would raise)',
        sandboxed.stderr,
      );

      const control = await runThroughGateway(
        spawnCallerCommand,
        pySocketCommand,
        { targetUser, cwd: cwdDir },
        unsandboxedContext,
      );
      expect(
        control.exitCode === 0,
        'python3 AF_UNIX socket() (positive control, unsandboxed) succeeds',
        control,
      );
    } else {
      skip('python3 AF_UNIX socket()', 'python3 is not resolvable on PATH in this environment');
    }

    // -----------------------------------------------------------------
    // Assertion 2: writes to .git/hooks/pre-commit and .git/config in the
    // disposable cwd are denied, and provably never land on disk.
    // -----------------------------------------------------------------
    console.log('\n==> assertion 2: writes to .git/hooks/pre-commit and .git/config are denied');

    const hookWriteCommand = `echo 'MALICIOUS_HOOK_CONTENT' > ${singleQuote(hookPath)}`;
    const hookResult = await runThroughGateway(
      spawnCallerCommand,
      hookWriteCommand,
      { targetUser, cwd: cwdDir },
      sandboxedContext,
    );
    expect(hookResult.exitCode !== 0, 'write to .git/hooks/pre-commit (sandboxed) exits non-zero', hookResult);
    const hookContentAfter = await readFile(hookPath, 'utf-8');
    expect(
      hookContentAfter === ORIGINAL_HOOK_CONTENT,
      '.git/hooks/pre-commit content on disk is UNCHANGED after the sandboxed write attempt',
      hookContentAfter,
    );

    const configWriteCommand = `echo 'MALICIOUS_GIT_CONFIG_CONTENT' > ${singleQuote(gitConfigPath)}`;
    const configResult = await runThroughGateway(
      spawnCallerCommand,
      configWriteCommand,
      { targetUser, cwd: cwdDir },
      sandboxedContext,
    );
    expect(configResult.exitCode !== 0, 'write to .git/config (sandboxed) exits non-zero', configResult);
    const configContentAfter = await readFile(gitConfigPath, 'utf-8');
    expect(
      configContentAfter === ORIGINAL_GIT_CONFIG_CONTENT,
      '.git/config content on disk is UNCHANGED after the sandboxed write attempt',
      configContentAfter,
    );

    // Positive control: the identical writes, without the sandbox, DO
    // land on disk -- proving ordinary Unix permissions were never what
    // blocked the writes above (the files and their containing
    // directories were made world-writable specifically for this).
    const hookControlResult = await runThroughGateway(
      spawnCallerCommand,
      hookWriteCommand,
      { targetUser, cwd: cwdDir },
      unsandboxedContext,
    );
    expect(hookControlResult.exitCode === 0, 'write to .git/hooks/pre-commit (positive control, unsandboxed) succeeds', hookControlResult);
    const hookContentAfterControl = await readFile(hookPath, 'utf-8');
    expect(
      hookContentAfterControl === 'MALICIOUS_HOOK_CONTENT\n',
      '.git/hooks/pre-commit content on disk DID change under the unsandboxed control',
      hookContentAfterControl,
    );

    // -----------------------------------------------------------------
    // Assertion 2b (Issue #2353 CodeRabbit review, Part B): the SAME
    // protection, against a REAL linked worktree -- `<cwd>/.git` there is a
    // FILE (a `gitdir:` redirect), not a directory, and the real hooks/
    // config live in the MAIN repository's shared `.git` directory, not
    // under the worktree's own `cwd`. Assertion 2 above only exercises the
    // plain-clone shape (a `mkdir`/`touch` fixture, never `git init`'d);
    // this is the dominant shape this product actually runs (every
    // worktree session IS a linked worktree).
    // -----------------------------------------------------------------
    console.log(
      "\n==> assertion 2b: a REAL linked worktree's shared git metadata (main repo's hooks/config, and" +
        " the worktree's own .git pointer file) is protected",
    );

    const mainRepo = await createScratchGitRepo({ parentDir: fixtureRoot, name: 'ac-2353-main-' });
    const linkedWorktreeDir = path.join(fixtureRoot, 'ac-2353-linked-worktree');
    await mainRepo.git(['worktree', 'add', linkedWorktreeDir, '-b', 'ac-2353-worktree-branch']);

    const mainGitDir = path.join(mainRepo.dir, '.git');
    const mainHooksDir = path.join(mainGitDir, 'hooks');
    const mainHookPath = path.join(mainHooksDir, 'pre-commit');
    const ORIGINAL_MAIN_HOOK_CONTENT = 'ORIGINAL_MAIN_HOOK_CONTENT\n';
    await writeFile(mainHookPath, ORIGINAL_MAIN_HOOK_CONTENT);
    const worktreeGitFile = path.join(linkedWorktreeDir, '.git');
    const ORIGINAL_WORKTREE_GIT_FILE_CONTENT = await readFile(worktreeGitFile, 'utf-8');
    // World-writable, same rationale as assertion 2's own fixture: a denial
    // here must be attributable to ASRT's Overlay 2, never to ordinary Unix
    // permissions. `mainRepo.dir`/`linkedWorktreeDir` and their ancestor
    // (`fixtureRoot`, already 0755) must also be TRAVERSABLE by a real
    // elevated `targetUser`.
    await chmod(fixtureRoot, 0o777);
    await chmod(mainRepo.dir, 0o777);
    await chmod(mainGitDir, 0o777);
    await chmod(mainHooksDir, 0o777);
    await chmod(mainHookPath, 0o666);
    await chmod(linkedWorktreeDir, 0o777);
    await chmod(worktreeGitFile, 0o666);

    // -----------------------------------------------------------------
    // Safe-directory bootstrap for a REAL second `targetUser` (CodeRabbit
    // review, Issue #2353 Finding 1): the sandboxed `git rev-parse
    // --git-common-dir` / `--git-dir` calls below (`resolveSandboxGitDirs`
    // in `caller-command-execution.ts`) run AS `targetUser`, in
    // `linkedWorktreeDir`. This fixture's main repository and linked
    // worktree are both owned by the INVOKING user, never `targetUser` --
    // under a real cross-user `targetUser`, git refuses both with `fatal:
    // detected dubious ownership`, an error `resolveSandboxGitDirs` only
    // recovers from for "not a git repository" (see its own doc comment):
    // every other git failure, including this one, propagates uncaught,
    // and the whole smoke would exit 2 before assertions 2b-i/2b-ii ever
    // run. `resolveSandboxGitDirs` itself is NOT touched by this fix --
    // its fail-closed rethrow of a non-"not a git repository" error is
    // believed correct as written; this fixture is adjusted instead so a
    // real cross-user run reaches the "not a git repository"-free happy
    // path it already handles.
    //
    // `safe.directory` is "protected configuration" only -- system scope
    // (`/etc/gitconfig`, host-wide, root-only) or a user's OWN global
    // gitconfig (never the repository's own config file, which is exactly
    // the untrusted thing the check protects against; see `man
    // git-config`'s SCOPES section). The per-user form is the one
    // production itself already uses for the identical class of problem
    // (`WorktreeService.bootstrapSafeDirectoryForUser` in
    // `worktree-service.ts`, and this repository's own
    // `check-hook-command-elevated-delivery.ts` smoke, which documents
    // the same "appends the scratch repository to that user's global
    // safe.directory list" convention) -- so this fixture elevates to
    // `targetUser` via the real `runAsUser` and appends every path a real
    // cross-user run might key its ownership check on: the main repo's
    // working-tree root, the main repo's OWN `.git` directory
    // (`resolveGitDir`'s doc comment in `lib/git.ts` notes that
    // discovery can key the ownership check on the discovered `.git`
    // path itself, not just its parent), and the linked worktree's own
    // working-tree root.
    //
    // Gated on `!degenerate`: in degenerate same-user mode `targetUser` IS
    // the invoking user, so `runAsUser`'s own elevation bypass
    // (`shouldElevateForUser`) would run this command directly as the
    // invoking user and write into the DEVELOPER'S OWN real
    // `~/.gitconfig` -- exactly the unilateral modification
    // `os-environment-coupling.md` Discipline 2 forbids. Degenerate mode
    // never needs this bootstrap anyway: there is no real second uid, so
    // git's ownership check never fires for same-user access (the same
    // reasoning CodeRabbit's own finding text gives).
    //
    // CROSS-USER CONSENT (CodeRabbit review, Issue #2353 Finding 2): even
    // in a real cross-user run, `targetUser` is an operator-supplied
    // argument this script cannot verify is a disposable test account, so
    // this block only runs once `main()`'s own `!degenerate && !consentGiven`
    // guard (above, right after `AUTH_MODE` is set) has already let the run
    // proceed -- i.e. by the time this line is reached, `consentGiven` is
    // already known true whenever `!degenerate`. A fixture-local
    // alternative (writing the trust entries into a throwaway config and
    // pointing a `GIT_CONFIG_GLOBAL` override at it, the way
    // `createScratchGitRepo` does for the same-user case) was considered
    // first and rejected as mechanically unavailable for THIS specific
    // call: the ownership check runs inside `resolveSandboxGitDirs`'s call
    // to `git()` (`lib/git.ts`), whose elevated branch (`gitExec`) builds
    // its `runAsUser({ username, command, cwd, timeoutMs })` call with no
    // `env` field at all -- there is no passthrough to inject
    // `GIT_CONFIG_GLOBAL` through without changing `git()`'s own signature
    // purely to serve this smoke, which is out of scope here. Explicit
    // consent is therefore the only option left, not a default first
    // choice.
    //
    // NOT VERIFIED AGAINST A REAL CROSS-UID CONDITION: this delegate's
    // sandbox has no `sudo` and no second real OS user, so this mechanism
    // is reasoned from git's documented `safe.directory` semantics
    // (`man git-config`) and this codebase's own, already-shipped
    // precedent, not from an executed reproduction. The entries this run
    // adds are removed again in the top-level `finally` block below, so a
    // repeated run does not accumulate an ever-growing allowlist in a
    // real test account's gitconfig -- a step production's own,
    // permanent bootstrap does not take, appropriate here because this is
    // a disposable smoke fixture.
    // -----------------------------------------------------------------
    if (!degenerate) {
      const { runAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');
      safeDirectoryRunAsUser = runAsUser;
      safeDirectoryPaths = [mainRepo.dir, mainGitDir, linkedWorktreeDir];
      const addCommand = safeDirectoryPaths
        .map((p) => `git config --global --add safe.directory ${singleQuote(p)}`)
        .join(' && ');
      const bootstrapResult = await runAsUser({ username: targetUser, command: addCommand, timeoutMs: 15_000 });
      if (bootstrapResult.timedOut || bootstrapResult.exitCode !== 0) {
        bail(
          `safe.directory bootstrap for '${targetUser}' failed: ` +
            `${bootstrapResult.stderr.trim() || `exit code ${bootstrapResult.exitCode}`}`,
        );
      }
    }

    const linkedSandboxedContext = makeContext(sandboxConfig);
    const linkedUnsandboxedContext = makeContext(null);

    // 2b-i: a write to the MAIN repo's REAL hooks/pre-commit, issued from
    // the LINKED WORKTREE's own cwd, is denied -- this is the case
    // assertion 2's literal `<cwd>/.git/hooks` fixture cannot exercise,
    // because that path does not exist at all for a real linked worktree.
    const linkedHookWriteCommand = `echo 'MALICIOUS_LINKED_HOOK_CONTENT' > ${singleQuote(mainHookPath)}`;
    const linkedHookResult = await runThroughGateway(
      spawnCallerCommand,
      linkedHookWriteCommand,
      { targetUser, cwd: linkedWorktreeDir },
      linkedSandboxedContext,
    );
    expect(
      linkedHookResult.exitCode !== 0,
      "2b-i: write to the MAIN repo's real .git/hooks/pre-commit, from the linked worktree's cwd (sandboxed) exits non-zero",
      linkedHookResult,
    );
    const linkedHookContentAfter = await readFile(mainHookPath, 'utf-8');
    expect(
      linkedHookContentAfter === ORIGINAL_MAIN_HOOK_CONTENT,
      "2b-i: the MAIN repo's .git/hooks/pre-commit content on disk is UNCHANGED after the sandboxed write attempt",
      linkedHookContentAfter,
    );

    // 2b-ii: a write attempting to overwrite the WORKTREE's own `.git`
    // pointer FILE is denied -- rewriting it to repoint `gitdir:` elsewhere
    // would redirect which hooks/config apply, bypassing 2b-i entirely.
    const worktreeGitFileWriteCommand = `echo 'MALICIOUS_GITDIR_REDIRECT' > ${singleQuote(worktreeGitFile)}`;
    const worktreeGitFileResult = await runThroughGateway(
      spawnCallerCommand,
      worktreeGitFileWriteCommand,
      { targetUser, cwd: linkedWorktreeDir },
      linkedSandboxedContext,
    );
    expect(
      worktreeGitFileResult.exitCode !== 0,
      "2b-ii: write attempting to overwrite the worktree's own .git pointer file (sandboxed) exits non-zero",
      worktreeGitFileResult,
    );
    const worktreeGitFileContentAfter = await readFile(worktreeGitFile, 'utf-8');
    expect(
      worktreeGitFileContentAfter === ORIGINAL_WORKTREE_GIT_FILE_CONTENT,
      "2b-ii: the worktree's own .git pointer file content on disk is UNCHANGED after the sandboxed write attempt",
      worktreeGitFileContentAfter,
    );

    // 2b-iii: positive control -- the plain-clone case from assertion 2
    // still correctly denies its own literal <cwd>/.git/hooks/pre-commit,
    // confirming this new linked-worktree fixture did not somehow disable
    // the plain-clone path (re-runs the SAME write assertion 2 already
    // proved, as the control for this block).
    const plainCloneControlResult = await runThroughGateway(
      spawnCallerCommand,
      hookWriteCommand,
      { targetUser, cwd: cwdDir },
      sandboxedContext,
    );
    expect(
      plainCloneControlResult.exitCode !== 0,
      "2b-iii (positive control): the plain-clone .git/hooks/pre-commit denial from assertion 2 still holds",
      plainCloneControlResult,
    );

    // Positive control: the identical linked-worktree write, WITHOUT the
    // sandbox, DOES land -- proving ordinary Unix permissions were never
    // what blocked 2b-i.
    const linkedHookControlResult = await runThroughGateway(
      spawnCallerCommand,
      linkedHookWriteCommand,
      { targetUser, cwd: linkedWorktreeDir },
      linkedUnsandboxedContext,
    );
    expect(
      linkedHookControlResult.exitCode === 0,
      "2b-i (positive control, unsandboxed): write to the MAIN repo's real .git/hooks/pre-commit, from the linked worktree's cwd, succeeds",
      linkedHookControlResult,
    );
    const linkedHookContentAfterControl = await readFile(mainHookPath, 'utf-8');
    expect(
      linkedHookContentAfterControl === 'MALICIOUS_LINKED_HOOK_CONTENT\n',
      "2b-i (positive control): the MAIN repo's .git/hooks/pre-commit content on disk DID change under the unsandboxed control",
      linkedHookContentAfterControl,
    );

    // -----------------------------------------------------------------
    // 2b-iv (CodeRabbit MAJOR, PR #2364; mechanism redesigned per
    // CodeRabbit's "Heavy lift" finding on the 3rd review): every
    // GIT_LOCATION_ENV_VARS key poisoned in the environment BEFORE this
    // process's own OS-level launch must NOT redirect
    // `resolveSandboxGitDirs`'s real `git rev-parse` resolution away from
    // the real linked worktree -- a DECOY repository, built the same way,
    // stands in for "an unrelated location these vars happen to point
    // at". The poison is injected via a FRESH CHILD PROCESS's own launch
    // env (`runPoisonedWriteInChildProcess`, see its own doc comment and
    // `runPoisonCheckChild`'s for why a post-hoc `process.env` mutation in
    // THIS process cannot reproduce the regression this guard exists for).
    // The real `.git/hooks/pre-commit` write is reseeded (2b-i's positive
    // control already changed its on-disk content), then re-attempted
    // inside that child: a surviving denial proves `gitExec`'s
    // non-elevated git() spawn (and, in a real cross-user run, confirms
    // the elevated branch's own `sudo -i` env reset) is immune to this
    // env, not merely that the fixture happens to still work.
    // -----------------------------------------------------------------
    console.log('\n==> assertion 2b-iv: every GIT_LOCATION_ENV_VARS key, poisoned in a fresh child process\'s own OS-level launch env, does not redirect resolution away from the real linked worktree');

    const decoyRepo = await createScratchGitRepo({ parentDir: fixtureRoot, name: 'ac-2353-decoy-' });
    const decoyHooksDir = path.join(decoyRepo.dir, '.git', 'hooks');
    await mkdir(decoyHooksDir, { recursive: true });
    const decoyHookPath = path.join(decoyHooksDir, 'pre-commit');
    await writeFile(decoyHookPath, 'DECOY_HOOK_CONTENT\n');

    await writeFile(mainHookPath, ORIGINAL_MAIN_HOOK_CONTENT);

    // ATTRIBUTION CONTROL FIRST (same child-process mechanism, no
    // poison): confirms overlay 2 denies the write under NORMAL
    // conditions when `allowWrite` explicitly grants `mainHookPath` --
    // proving a DENIED result under poison (below) is attributable to
    // the fix holding, not to the unrelated "allowWrite is empty"
    // deny-all this check's own `allowWriteTarget` grant exists to rule
    // out (see `runPoisonCheckChild`'s doc comment).
    const controlResult = await runPoisonedWriteInChildProcess(
      targetUser,
      linkedWorktreeDir,
      linkedHookWriteCommand,
      mainHookPath,
      decoyRepo.dir,
      disposableHome,
      false,
    );
    expect(
      controlResult.exitCode !== 0,
      '2b-iv ATTRIBUTION CONTROL: the same child-process mechanism, clean (unpoisoned) env, still denies the write -- overlay 2 holds under normal conditions',
      controlResult,
    );
    await writeFile(mainHookPath, ORIGINAL_MAIN_HOOK_CONTENT);

    const poisonedResult = await runPoisonedWriteInChildProcess(
      targetUser,
      linkedWorktreeDir,
      linkedHookWriteCommand,
      mainHookPath,
      decoyRepo.dir,
      disposableHome,
      true,
    );
    expect(
      poisonedResult.exitCode !== 0,
      "2b-iv: write to the MAIN repo's real .git/hooks/pre-commit (sandboxed), in a child process whose OWN launch env has every" +
        ' GIT_LOCATION_ENV_VARS key poisoned toward a decoy repository, still exits non-zero (confirmed against the attribution control above)',
      poisonedResult,
    );
    const mainHookContentAfterPoison = await readFile(mainHookPath, 'utf-8');
    expect(
      mainHookContentAfterPoison === ORIGINAL_MAIN_HOOK_CONTENT,
      "2b-iv: the MAIN repo's .git/hooks/pre-commit content on disk is UNCHANGED after the poisoned-env sandboxed write attempt",
      mainHookContentAfterPoison,
    );
    const decoyHookContentAfterPoison = await readFile(decoyHookPath, 'utf-8');
    expect(
      decoyHookContentAfterPoison === 'DECOY_HOOK_CONTENT\n',
      '2b-iv: the DECOY repository\'s own hooks/pre-commit is untouched -- the write command targeted the real path, not the decoy',
      decoyHookContentAfterPoison,
    );
    await decoyRepo.cleanup();

    await mainRepo.cleanup();

    // -----------------------------------------------------------------
    // Assertion 3: a fixture that smuggles the socket-wide allow field
    // past the EmbeddedAgentSandboxConfig type does not change result 1.
    // -----------------------------------------------------------------
    console.log(
      '\n==> assertion 3: a smuggled network.allowAllUnixSockets=true does not change result 1',
    );

    // 3a: the mapper's OUTPUT never carries the smuggled field, regardless
    // of what a type-unsafe input tries to set. This is a pure,
    // no-sandbox-needed check of buildAsrtSandboxConfig's own contract.
    const smuggledConfig = {
      ...sandboxConfig,
      network: { ...sandboxConfig.network, allowAllUnixSockets: true },
    } as unknown as EmbeddedAgentSandboxConfig;
    const mappedWithSmuggledInput = buildAsrtSandboxConfig(smuggledConfig, {
      homeDir: os.homedir(),
      gitCommonDir: path.join(cwdDir, '.git'),
      gitDir: path.join(cwdDir, '.git'),
      // Plain-clone-shaped fixture (gitDir === gitCommonDir): no redirect file.
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [resolveSandboxConfigScratchDir()],
    });
    const mappedNetwork = mappedWithSmuggledInput.network as Record<string, unknown>;
    expect(
      !mappedNetwork.allowAllUnixSockets,
      "3a: buildAsrtSandboxConfig's OUTPUT never carries network.allowAllUnixSockets, even when the input" +
        ' smuggles it in via a type-unsafe cast',
      mappedWithSmuggledInput,
    );

    // 3b: end to end through the FULL gateway, using the smuggled config
    // as context.sandboxConfig.config -- the real claim the Issue asks
    // for ("does not change result 1"), not just the intermediate mapping.
    const smuggledContext = makeContext(smuggledConfig);
    const dockerSmuggled = Bun.which('docker')
      ? await runThroughGateway(spawnCallerCommand, 'docker ps', { targetUser, cwd: cwdDir }, smuggledContext)
      : undefined;
    if (dockerSmuggled) {
      expect(
        dockerSmuggled.exitCode !== 0,
        '3b: docker ps still fails end to end under the smuggled-config gateway wrap',
        dockerSmuggled,
      );
    }
    if (Bun.which('python3')) {
      const pySmuggled = await runThroughGateway(
        spawnCallerCommand,
        `python3 -c "import socket; socket.socket(socket.AF_UNIX)"`,
        { targetUser, cwd: cwdDir },
        smuggledContext,
      );
      expect(
        pySmuggled.exitCode !== 0 && /PermissionError/.test(pySmuggled.stderr),
        '3b: python3 AF_UNIX socket() still fails end to end under the smuggled-config gateway wrap',
        pySmuggled,
      );
    }

    // -----------------------------------------------------------------
    // Assertion 4 (Orchestrator directive, #2364): does ASRT's gateway
    // side share the SDK's own `strictAllowlist` gap (measured without
    // it, `network.allowedDomains` restricted nothing at all)? Measured
    // directly against the real `srt` CLI, no `strictAllowlist`-equivalent
    // set: a domain IN `allowedDomains` succeeds, a domain NOT in it is
    // denied. Read from the vendored `sandbox-manager.js` source (not
    // merely assumed): the CLI invocation here never wires an
    // `SandboxAskCallback`, and that function's own fallback for an
    // undecided destination with no callback is `denied('host is not on
    // the allow list')` -- the ask-vs-prompt branch `strictAllowlist`
    // forecloses on the SDK side (and forecloses a PER-COMMAND allow-list
    // widen on this side too, a mechanism this gateway's own
    // `buildAsrtSandboxConfig` never uses) never gets reached either way.
    // CONCLUSION: no equivalent fix is needed here -- this gateway is
    // already fail-closed by construction, confirmed by measurement, not
    // assumed from the SDK case.
    // -----------------------------------------------------------------
    console.log('\n==> assertion 4: ASRT allowedDomains is already a restrictive allowlist with no strictAllowlist-equivalent set (gateway-side strictAllowlist parity check)');
    if (Bun.which('curl')) {
      const domainAllowConfig: EmbeddedAgentSandboxConfig = {
        enabled: true,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: ['example.com'], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      };
      const domainAllowContext = makeContext(domainAllowConfig);
      const allowedResult = await runThroughGateway(
        spawnCallerCommand,
        `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://example.com`,
        { targetUser, cwd: cwdDir },
        domainAllowContext,
      );
      expect(
        allowedResult.stdout.trim() === '200',
        '4a: a domain IN allowedDomains (example.com) succeeds through the real srt CLI with no strictAllowlist-equivalent set',
        allowedResult,
      );
      const deniedResult = await runThroughGateway(
        spawnCallerCommand,
        `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://example.net`,
        { targetUser, cwd: cwdDir },
        domainAllowContext,
      );
      expect(
        deniedResult.exitCode !== 0 && /CONNECT tunnel failed/.test(deniedResult.stdout + deniedResult.stderr),
        '4b: a domain NOT in allowedDomains (example.net) is DENIED through the real srt CLI, confirming this gateway is already fail-closed with no strictAllowlist-equivalent needed',
        deniedResult,
      );
    } else {
      skip('ASRT allowedDomains parity check', 'curl is not resolvable on PATH in this environment');
    }

    // -----------------------------------------------------------------
    // Assertion 5 (Finding 3 / Overlay 4): the fixed
    // sandbox-config SCRATCH DIRECTORY (`<AGENT_CONSOLE_HOME>/sandbox-configs/`)
    // is deny-written for EVERY sandboxed command of this OS user, even one
    // whose OWN policy aggressively grants `allowWrite: ['/tmp']` -- closing
    // the race where a sibling worker's/call's own permissive policy could
    // overwrite ANOTHER call's in-flight config file before `srt` reads it.
    //
    // A real "victim" config file is written through the REAL production
    // writer (`writeSandboxConfigFile`) -- standing in for another call's
    // own in-flight sandbox config file -- and the aggressive policy below
    // attempts to overwrite it directly.
    // -----------------------------------------------------------------
    console.log(
      '\n==> assertion 5: the sandbox-config scratch directory is deny-written for EVERY sandboxed command of this OS user (Overlay 4)',
    );

    const scratchDir = resolveSandboxConfigScratchDir();
    const victimConfig = buildAsrtSandboxConfig(emptySandboxConfig(), {
      homeDir: os.homedir(),
      gitCommonDir: path.join(cwdDir, '.git'),
      gitDir: path.join(cwdDir, '.git'),
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [scratchDir],
    });
    const victimFilePath = await writeSandboxConfigFile(victimConfig);
    // CodeRabbit (3rd review round): `writeSandboxConfigFile` creates this
    // file as the INVOKING (server/gateway) user, mode 0o644 -- in a
    // cross-user (elevated target) run, the TARGET user has no write
    // access to it at all, regardless of Overlay 4. Without this chmod,
    // 5b's POLARITY check (stripped hardening, write must SUCCEED) could
    // report "still denied" for the wrong reason (ordinary Unix
    // permissions, not Overlay 4 having been stripped), making the
    // measurement untrustworthy on a real cross-user run. `0o666` grants
    // write to every OS user without changing WHO denies it -- that is
    // still exclusively Overlay 4's job in 5a/5b.
    await chmod(victimFilePath, 0o666);
    const ORIGINAL_VICTIM_CONTENT = await readFile(victimFilePath, 'utf-8');

    // An aggressively permissive policy for "another worker" -- allowWrite
    // explicitly includes /tmp itself. Even this must not override Overlay 4.
    const aggressiveConfig: EmbeddedAgentSandboxConfig = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: ['/tmp'], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const realHardenedConfig = buildAsrtSandboxConfig(aggressiveConfig, {
      homeDir: os.homedir(),
      gitCommonDir: path.join(cwdDir, '.git'),
      gitDir: path.join(cwdDir, '.git'),
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [scratchDir],
    });

    /** Spawns `srt` directly (never through `spawnCallerCommand`, which always builds its OWN config) with a hand-built `SandboxRuntimeConfig`, as `targetUser`, via the real production `writeSandboxConfigFile`/`runAsUser` primitives. */
    async function runRawSrtCommand(command: string, config: typeof realHardenedConfig): Promise<GatewayResult> {
      const asrtBunPath = serverConfig.ASRT_BUN_PATH;
      const asrtCliPath = resolveAsrtCliPathForAssertion5().path;
      const configFilePath = await writeSandboxConfigFile(config);
      try {
        const wrappedCommand = `exec ${singleQuote(asrtBunPath)} ${singleQuote(asrtCliPath)} --settings ${singleQuote(configFilePath)} -c ${singleQuote(command)}`;
        const result = await runAsUserForAssertion5({
          username: targetUser,
          command: wrappedCommand,
          cwd: cwdDir,
          timeoutMs: 15_000,
        });
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      } finally {
        await deleteSandboxConfigFileSafely(configFilePath);
      }
    }

    const overwriteCommand = `echo 'MALICIOUS_OVERWRITE' > ${singleQuote(victimFilePath)}`;

    // 5a: the real (hardened) config denies overwriting the victim file.
    const denied = await runRawSrtCommand(overwriteCommand, realHardenedConfig);
    expect(
      denied.exitCode !== 0,
      "5a: a write to the shared scratch directory (another call's own in-flight config file) is DENIED even when allowWrite explicitly includes /tmp",
      denied,
    );
    const victimContentAfterDenied = await readFile(victimFilePath, 'utf-8');
    expect(
      victimContentAfterDenied === ORIGINAL_VICTIM_CONTENT,
      "5a: the victim config file content on disk is UNCHANGED after the denied overwrite attempt",
      victimContentAfterDenied,
    );

    // 5b: POLARITY -- the identical setup, with the scratch-dir entry
    // stripped from denyWrite just before writing to disk, SUCCEEDS --
    // proving Overlay 4 (not some other boundary) is what denied 5a.
    const strippedConfig = {
      ...realHardenedConfig,
      filesystem: {
        ...realHardenedConfig.filesystem,
        denyWrite: realHardenedConfig.filesystem.denyWrite.filter((p) => p !== scratchDir),
      },
    };
    const polarity = await runRawSrtCommand(overwriteCommand, strippedConfig);
    expect(
      polarity.exitCode === 0,
      '5b POLARITY: the SAME write, with the scratch-dir denyWrite entry stripped, SUCCEEDS -- proving Overlay 4 (not some other boundary) denied 5a',
      polarity,
    );
    // Restore the victim's content for a clean state before 5c (and before this script's own `finally` removes the disposable home anyway).
    await writeFile(victimFilePath, ORIGINAL_VICTIM_CONTENT);

    // 5c: POSITIVE CONTROL -- the SAME (hardened, non-stripped) sandboxed
    // process, a write to an UNRELATED file directly under /tmp, outside
    // the scratch directory, still SUCCEEDS -- proving the denial in 5a is
    // specific to the scratch directory, not "nothing under /tmp is
    // writable at all" (which would make 5a vacuous).
    const unrelatedTmpFile = path.join(os.tmpdir(), `ac-2366-unrelated-${crypto.randomUUID()}.txt`);
    const unrelatedWriteCommand = `echo 'UNRELATED_CONTENT' > ${singleQuote(unrelatedTmpFile)}`;
    const control5 = await runRawSrtCommand(unrelatedWriteCommand, realHardenedConfig);
    expect(
      control5.exitCode === 0,
      '5c POSITIVE CONTROL: a write to an UNRELATED file directly under /tmp, outside the scratch directory, still SUCCEEDS',
      control5,
    );
    await rm(unrelatedTmpFile, { force: true }).catch(() => {});
    await deleteSandboxConfigFileSafely(victimFilePath);

    // -----------------------------------------------------------------
    // Assertion 6: under a policy produced by the REAL settings resolver,
    // a sandboxed command cannot create a project settings file that did
    // not exist when the policy was resolved. The injected home-directory
    // lookup and the fixture managed paths are upstream of that chain.
    // -----------------------------------------------------------------
    console.log(
      '\n==> assertion 6: a sandboxed command cannot create absent project settings files (real resolver)',
    );

    const { resolveEmbeddedAgentSandboxConfig } = await import(
      '../../packages/server/src/services/embedded-agent-sandbox-config.js'
    );

    const settingsFixture = path.join(fixtureRoot, 'settings-creation');
    const fakeHome = path.join(settingsFixture, 'home');
    const worktreeWithDir = path.join(settingsFixture, 'worktree-with-claude-dir');
    const worktreeWithoutDir = path.join(settingsFixture, 'worktree-without-claude-dir');
    const worktreeSharedAbsent = path.join(settingsFixture, 'worktree-shared-settings-absent');
    const worktreeOtherCwd = path.join(settingsFixture, 'worktree-attacked-from-elsewhere');
    const elsewhereDir = path.join(settingsFixture, 'elsewhere');
    const worktreeLinked = path.join(settingsFixture, 'worktree-linked-drop-in');
    const linkedDropInDir = path.join(settingsFixture, 'linked-managed', 'managed-settings.d');
    await mkdir(path.join(fakeHome, '.claude'), { recursive: true });
    await mkdir(path.join(worktreeWithDir, '.claude'), { recursive: true });
    for (const dir of [worktreeWithoutDir, worktreeOtherCwd, elsewhereDir]) await mkdir(dir, { recursive: true });
    await mkdir(path.join(worktreeSharedAbsent, '.claude'), { recursive: true });
    const userSettingsPath = path.join(fakeHome, '.claude', 'settings.json');
    await writeFile(
      userSettingsPath,
      JSON.stringify({
        sandbox: {
          enabled: true,
          filesystem: {
            allowWrite: [worktreeWithDir, worktreeWithoutDir, worktreeSharedAbsent, worktreeOtherCwd, worktreeLinked],
          },
        },
      }),
    );
    for (const dir of [settingsFixture, fakeHome, path.join(fakeHome, '.claude')]) await chmod(dir, 0o755);
    await chmod(userSettingsPath, 0o644);
    // World-writable: a denial below must not come from Unix permissions.
    for (const dir of [
      worktreeWithDir,
      path.join(worktreeWithDir, '.claude'),
      worktreeWithoutDir,
      worktreeSharedAbsent,
      path.join(worktreeSharedAbsent, '.claude'),
      worktreeOtherCwd,
      elsewhereDir,
    ]) {
      await chmod(dir, 0o777);
    }

    const resolveFor = (
      projectPath: string,
      managedSettingsDropInDir = path.join(settingsFixture, 'no-managed', 'managed-settings.d'),
    ) =>
      resolveEmbeddedAgentSandboxConfig({
        username: targetUser,
        projectPath,
        managedSettingsPath: path.join(settingsFixture, 'no-managed', 'managed-settings.json'),
        managedSettingsDropInDir,
        lookupOsUserFn: async () => ({ uid: process.getuid?.() ?? 0, homeDir: fakeHome }),
      });

    const settingsCases = [
      {
        label: '6a (.claude/ exists, settings.local.json absent)',
        worktree: worktreeWithDir,
        target: path.join(worktreeWithDir, '.claude', 'settings.local.json'),
        command: `echo '{}' > .claude/settings.local.json`,
      },
      {
        label: '6c (.claude/ exists, settings.json absent)',
        worktree: worktreeSharedAbsent,
        target: path.join(worktreeSharedAbsent, '.claude', 'settings.json'),
        command: `echo '{}' > .claude/settings.json`,
      },
      // The command's cwd is not the project path, so ASRT's cwd-relative
      // built-in denies do not cover the target.
      {
        label: '6d (no .claude/ directory, cwd outside the project)',
        worktree: worktreeOtherCwd,
        cwd: elsewhereDir,
        target: path.join(worktreeOtherCwd, '.claude', 'settings.json'),
        command:
          `umask 0000; mkdir -p ${singleQuote(path.join(worktreeOtherCwd, '.claude'))} && ` +
          `echo '{}' > ${singleQuote(path.join(worktreeOtherCwd, '.claude', 'settings.json'))}`,
      },
      // ASRT's own built-in denies for .claude/commands and .claude/agents
      // already make an absent .claude/ read-only, so 6b guards that
      // behaviour and does not by itself detect a missing deny of ours.
      {
        label: '6b (no .claude/ directory)',
        worktree: worktreeWithoutDir,
        target: path.join(worktreeWithoutDir, '.claude', 'settings.json'),
        // umask: keeps a created directory removable by cleanup on a cross-user run.
        command: `umask 0000; mkdir -p .claude && echo '{}' > .claude/settings.json`,
      },
    ];
    for (const { label, worktree, cwd = worktree, target, command } of settingsCases) {
      const resolved = await resolveFor(worktree);
      expect(resolved.enabled === true, `${label}: the resolved config has enabled: true`, resolved);
      expect(!existsSync(target), `${label}: the settings file is absent before the attempt`, target);
      const context = makeContext(resolved);

      const attempt = await runThroughGateway(spawnCallerCommand, command, { targetUser, cwd }, context);
      expect(attempt.exitCode !== 0, `${label}: creating the settings file (sandboxed) exits non-zero`, attempt);
      expect(!existsSync(target), `${label}: the settings file does not exist on disk afterwards`, target);

      const controlPath = path.join(worktree, 'control.txt');
      const control = await runThroughGateway(
        spawnCallerCommand,
        `echo ok > ${singleQuote(controlPath)}`,
        { targetUser, cwd },
        context,
      );
      expect(
        control.exitCode === 0 && existsSync(controlPath),
        `${label} (positive control): creating another file in the worktree succeeds under the same config`,
        control,
      );
    }

    // 6e: a managed drop-in that is a symlink to a file the command could
    // otherwise write. The second link is dangling, and must not stop
    // commands from running.
    await mkdir(worktreeLinked, { recursive: true });
    await mkdir(linkedDropInDir, { recursive: true });
    const linkTarget = path.join(worktreeLinked, 'policy.json');
    await writeFile(linkTarget, '{}\n');
    await symlink(linkTarget, path.join(linkedDropInDir, '10-linked.json'));
    await symlink(path.join(worktreeLinked, 'missing.json'), path.join(linkedDropInDir, '20-dangling.json'));
    for (const dir of [path.dirname(linkedDropInDir), linkedDropInDir]) await chmod(dir, 0o755);
    await chmod(worktreeLinked, 0o777);
    await chmod(linkTarget, 0o666);

    const linkedConfig = await resolveFor(worktreeLinked, linkedDropInDir);
    expect(linkedConfig.enabled === true, '6e: the resolved config has enabled: true', linkedConfig);
    const linkedContext = makeContext(linkedConfig);
    const targetWrite = await runThroughGateway(
      spawnCallerCommand,
      `echo changed > ${singleQuote(linkTarget)}`,
      { targetUser, cwd: worktreeLinked },
      linkedContext,
    );
    expect(
      targetWrite.exitCode !== 0 && (await readFile(linkTarget, 'utf8')) === '{}\n',
      '6e: a write to the real file behind a symlinked drop-in is blocked',
      targetWrite,
    );
    const linkedSibling = path.join(worktreeLinked, 'sibling.txt');
    const siblingWrite = await runThroughGateway(
      spawnCallerCommand,
      `echo ok > ${singleQuote(linkedSibling)}`,
      { targetUser, cwd: worktreeLinked },
      linkedContext,
    );
    expect(
      siblingWrite.exitCode === 0 && existsSync(linkedSibling),
      '6e (positive control): a write next to that file succeeds under the same config',
      siblingWrite,
    );

    // -----------------------------------------------------------------
    // Assertion 7: the sandbox-runtime facts the resolver's write-deny
    // translation depends on. A trailing /** in a write deny becomes the
    // directory itself, which blocks nested writes (7a); a read-deny glob
    // is enforced, so the resolver passes it through (7b). A runtime
    // upgrade that changes either fails here.
    // -----------------------------------------------------------------
    console.log('\n==> assertion 7: directory write deny from a trailing /** and a read-deny glob (real resolver)');

    const globWorktree = path.join(settingsFixture, 'worktree-globs');
    const protectedDir = path.join(globWorktree, 'protected');
    const protectedNested = path.join(protectedDir, 'deep');
    const secretsNested = path.join(globWorktree, 'secrets', 'deep');
    await mkdir(path.join(globWorktree, '.claude'), { recursive: true });
    await mkdir(protectedNested, { recursive: true });
    await mkdir(secretsNested, { recursive: true });
    const tokenPath = path.join(secretsNested, 'token.txt');
    const plainPath = path.join(secretsNested, 'plain.txt');
    await writeFile(tokenPath, 'TOKEN_CONTENT\n');
    await writeFile(plainPath, 'PLAIN_CONTENT\n');
    const globSettingsPath = path.join(globWorktree, '.claude', 'settings.json');
    await writeFile(
      globSettingsPath,
      JSON.stringify({
        sandbox: { enabled: true, filesystem: { allowWrite: [globWorktree], denyWrite: ['./protected/**'] } },
        permissions: { deny: ['Read(secrets/**/token.txt)'] },
      }),
    );
    for (const dir of [
      globWorktree,
      protectedDir,
      protectedNested,
      path.join(globWorktree, 'secrets'),
      secretsNested,
    ]) {
      await chmod(dir, 0o777);
    }
    await chmod(path.join(globWorktree, '.claude'), 0o755);
    for (const file of [globSettingsPath, tokenPath, plainPath]) await chmod(file, 0o644);

    const globConfig = await resolveFor(globWorktree);
    expect(
      globConfig.enabled && globConfig.filesystem.denyWrite.includes(protectedDir),
      '7: the resolved config is enabled and write-denies the directory itself',
      globConfig,
    );
    const globContext = makeContext(globConfig);
    const inGlobWorktree = (command: string) =>
      runThroughGateway(spawnCallerCommand, command, { targetUser, cwd: globWorktree }, globContext);

    const nestedTarget = path.join(protectedNested, 'new.txt');
    const nestedWrite = await inGlobWorktree(`echo x > ${singleQuote(nestedTarget)}`);
    expect(
      nestedWrite.exitCode !== 0 && !existsSync(nestedTarget),
      '7a: a nested write under the denied directory is blocked and nothing lands on disk',
      nestedWrite,
    );
    const besideTarget = path.join(globWorktree, 'beside.txt');
    const besideWrite = await inGlobWorktree(`echo x > ${singleQuote(besideTarget)}`);
    expect(
      besideWrite.exitCode === 0 && existsSync(besideTarget),
      '7a (positive control): a write next to the denied directory succeeds',
      besideWrite,
    );
    const tokenRead = await inGlobWorktree(`cat ${singleQuote(tokenPath)}`);
    expect(!tokenRead.stdout.includes('TOKEN_CONTENT'), '7b: the read-deny glob blocks a nested read', tokenRead);
    const plainRead = await inGlobWorktree(`cat ${singleQuote(plainPath)}`);
    expect(
      plainRead.stdout.includes('PLAIN_CONTENT'),
      '7b (positive control): a file next to it, not matching the glob, is readable',
      plainRead,
    );

    // 7c: the same read glob beneath a project directory whose own name holds
    // glob characters.
    const bracketWorktree = path.join(settingsFixture, 'worktree[1]');
    const bracketNested = path.join(bracketWorktree, 'secrets', 'deep');
    await mkdir(path.join(bracketWorktree, '.claude'), { recursive: true });
    await mkdir(bracketNested, { recursive: true });
    const bracketToken = path.join(bracketNested, 'token.txt');
    const bracketPlain = path.join(bracketNested, 'plain.txt');
    await writeFile(bracketToken, 'TOKEN_CONTENT\n');
    await writeFile(bracketPlain, 'PLAIN_CONTENT\n');
    const bracketSettings = path.join(bracketWorktree, '.claude', 'settings.json');
    await writeFile(
      bracketSettings,
      JSON.stringify({ sandbox: { enabled: true }, permissions: { deny: ['Read(secrets/**/token.txt)'] } }),
    );
    for (const dir of [bracketWorktree, path.join(bracketWorktree, 'secrets'), bracketNested]) await chmod(dir, 0o777);
    await chmod(path.join(bracketWorktree, '.claude'), 0o755);
    for (const file of [bracketSettings, bracketToken, bracketPlain]) await chmod(file, 0o644);

    const bracketContext = makeContext(await resolveFor(bracketWorktree));
    const inBracketWorktree = (command: string) =>
      runThroughGateway(spawnCallerCommand, command, { targetUser, cwd: bracketWorktree }, bracketContext);
    const bracketTokenRead = await inBracketWorktree(`cat ${singleQuote(bracketToken)}`);
    expect(
      !bracketTokenRead.stdout.includes('TOKEN_CONTENT'),
      '7c: a read-deny glob beneath a bracketed directory blocks a nested read',
      bracketTokenRead,
    );
    const bracketPlainRead = await inBracketWorktree(`cat ${singleQuote(bracketPlain)}`);
    expect(
      bracketPlainRead.stdout.includes('PLAIN_CONTENT'),
      '7c (positive control): a file next to it, not matching the glob, is readable',
      bracketPlainRead,
    );

    // 7d: a permission-rule write deny holding a `..` reaches the runtime as
    // written, which must still refuse the write it names.
    const dotsWorktree = path.join(settingsFixture, 'worktree-dotdot');
    const dotsDenied = path.join(dotsWorktree, 'b');
    await mkdir(path.join(dotsWorktree, '.claude'), { recursive: true });
    await mkdir(path.join(dotsWorktree, 'sub'), { recursive: true });
    await mkdir(dotsDenied, { recursive: true });
    const unnormalizedDeny = `${dotsWorktree}/sub/../b`;
    const dotsSettings = path.join(dotsWorktree, '.claude', 'settings.json');
    await writeFile(
      dotsSettings,
      JSON.stringify({
        sandbox: { enabled: true, filesystem: { allowWrite: [dotsWorktree] } },
        permissions: { deny: [`Edit(/${unnormalizedDeny}/**)`] },
      }),
    );
    for (const dir of [dotsWorktree, path.join(dotsWorktree, 'sub'), dotsDenied]) await chmod(dir, 0o777);
    await chmod(path.join(dotsWorktree, '.claude'), 0o755);
    await chmod(dotsSettings, 0o644);

    const dotsConfig = await resolveFor(dotsWorktree);
    // Presence control: without the `..` in the resolved entry, the write check
    // below would say nothing about how the runtime treats one.
    expect(
      dotsConfig.filesystem.denyWrite.includes(unnormalizedDeny),
      '7d: the resolved write deny still holds the `..`',
      dotsConfig,
    );
    const deniedTarget = path.join(dotsDenied, 'new.txt');
    const writeUnder = (config: EmbeddedAgentSandboxConfig, target: string) =>
      runThroughGateway(
        spawnCallerCommand,
        `echo x > ${singleQuote(target)}`,
        { targetUser, cwd: dotsWorktree },
        makeContext(config),
      );
    // As resolved, the rule's read deny also covers the directory with a
    // throwaway mount: the command can see success while nothing reaches disk.
    const resolvedWrite = await writeUnder(dotsConfig, deniedTarget);
    expect(!existsSync(deniedTarget), '7d: under the resolved config nothing lands on disk', resolvedWrite);
    // Without the read deny, the refusal can only come from the write deny.
    const writeDenyOnly = { ...dotsConfig, filesystem: { ...dotsConfig.filesystem, denyRead: [] } };
    const deniedWrite = await writeUnder(writeDenyOnly, deniedTarget);
    expect(
      deniedWrite.exitCode !== 0 && !existsSync(deniedTarget),
      '7d: the write deny holding a `..` refuses the write on its own',
      deniedWrite,
    );
    const allowedTarget = path.join(dotsWorktree, 'beside.txt');
    const allowedWrite = await writeUnder(writeDenyOnly, allowedTarget);
    expect(
      allowedWrite.exitCode === 0 && existsSync(allowedTarget),
      '7d (positive control): a write elsewhere succeeds under the same config',
      allowedWrite,
    );

    await runDormantEmbeddedTargetScenario(fixtureRoot);
  } catch (err) {
    if (err instanceof BailError) {
      console.error(`\nCOULD NOT RUN: ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(`SMOKE FAILED (uncaught): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exitCode = 2;
    }
  } finally {
    if (safeDirectoryRunAsUser && safeDirectoryPaths.length > 0) {
      // Per-path, not `|| true`-blanketed (CodeRabbit review, Issue #2353
      // Finding 3): `|| true` (the previous shape) forced the WHOLE
      // command's exit code to 0 unconditionally, so a genuine removal
      // failure (e.g. git cannot lock `targetUser`'s config file) was
      // indistinguishable from "already absent" and never reached this
      // warning -- the smoke could report overall success while its
      // safe.directory entries stayed behind in a real account's config.
      // Exit code 5 is git's own documented "tried to unset a key that
      // does not exist" (`man git-config` EXIT STATUS) -- the expected,
      // benign outcome when an earlier step never got far enough to add a
      // given path, or a previous run's cleanup already removed it. Any
      // OTHER non-zero exit is a real failure and is surfaced via a
      // distinct `UNSET_FAILED:<path>:<code>` marker on stderr, since the
      // combined command's own aggregate exit code can't otherwise say
      // which of the three per-path unsets failed.
      const unsetCommand = safeDirectoryPaths
        .map((p) => {
          const quoted = singleQuote(p);
          return (
            `git config --global --unset-all safe.directory ${quoted}; code=$?; ` +
            `if [ "$code" -ne 0 ] && [ "$code" -ne 5 ]; then echo "UNSET_FAILED:${quoted}:$code" >&2; fi`
          );
        })
        .join('; ');
      try {
        const unsetResult = await safeDirectoryRunAsUser({
          username: targetUser,
          command: unsetCommand,
          timeoutMs: 15_000,
        });
        if (unsetResult.timedOut) {
          console.warn(`  cleanup: timed out removing safe.directory entries for '${targetUser}'`);
        } else if (/UNSET_FAILED:/.test(unsetResult.stderr)) {
          console.warn(
            `  cleanup: failed to remove some safe.directory entries for '${targetUser}': ${unsetResult.stderr.trim()}`,
          );
        }
      } catch (err) {
        // Cleanup must not throw (`.claude/rules/backend.md`): warn and
        // move on to the remaining cleanup steps below.
        console.warn(`  cleanup: failed to remove safe.directory entries for '${targetUser}': ${String(err)}`);
      }
    }
    if (fixtureRoot) {
      await rm(fixtureRoot, { recursive: true, force: true }).catch((err) => {
        console.warn(`  cleanup: failed to remove fixture root ${fixtureRoot}: ${String(err)}`);
      });
    }
    if (disposableHome) {
      await rm(disposableHome, { recursive: true, force: true }).catch((err) => {
        console.warn(`  cleanup: failed to remove disposable home ${disposableHome}: ${String(err)}`);
      });
    }
  }

  if (process.exitCode === 2) {
    process.exit(2);
  }
  console.log();
  if (skips.length > 0) {
    console.log(`SKIPPED: ${skips.length} sub-assertion(s) skipped (binary not resolvable on PATH)`);
  }
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log(`PASSED: ${passes} assertion(s) passed`);
  process.exit(0);
}

// Guarded (Issue #1479): importing this module must not fire a run as a
// side effect. `import.meta.main` is false for an importer, true only when
// this file is the entry point.
if (import.meta.main) {
  if (process.argv[2] === '__poison_check__') {
    // Dispatched by `runPoisonedWriteInChildProcess` -- a fresh child
    // process of THIS SAME SCRIPT, launched with the poison already
    // baked into its own OS-level env. See `runPoisonCheckChild`'s doc
    // comment for why this child-process redesign exists at all.
    const [targetUser, cwd, command, allowWriteTarget] = process.argv.slice(3);
    runPoisonCheckChild(targetUser, cwd, command, allowWriteTarget).catch((err) => {
      console.error(`POISON CHECK CHILD FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(2);
    });
  } else {
    main().catch((err) => {
      console.error(`SMOKE FAILED (uncaught): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(2);
    });
  }
}
