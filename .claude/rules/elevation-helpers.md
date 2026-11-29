---
paths:
  - "packages/server/**"
  - "scripts/**"
---

# Elevation Helpers

`packages/server/src/services/privilege-elevation.ts` is the single source for OS-level privilege-elevation primitives in this codebase: `runAsUser`, `spawnAsUser`, and `rmRecursiveAsUser`. This rule defines what a helper in this family must (and must not) do, and when a new helper should be extracted instead of inlining the same elevated-shell construction across multiple consumers.

## Why this rule exists

Sprint 2026-06-25 surfaced a cluster of PRs (Issues / PRs #871, #878, #879, #882, #884, #887) that all added privilege-elevation in different parts of the server. The first wave inlined the same `sh`-level command construction (recursive removal with `shellEscape`-protected path + `cwd: '/'`) at the service layer in each PR. Owner feedback during PR #888 review was the operative principle: "it's not enough that it just works; whether the code belongs at this layer matters." The pattern parallels git ops, which already have a clean encapsulation layer (`lib/git.ts`); inlined elevation-shell construction at the service layer broke that parallel.

This rule captures the design decisions that came out of that coordination so future elevation work is self-serve: helpers stay strict, semantic layering lives at the caller, and we extract a helper as soon as two PRs converge on the same shell-construction pattern.

## The strict-thin-wrapper contract

Every primitive in `privilege-elevation.ts` is a **thin wrapper** over `runAsUser` / `spawnAsUser` (or, for `runAsUser` / `spawnAsUser` themselves, over `Bun.spawn` with the `sudo -i` argv shape). The contract:

1. **Composes a fixed command shape** — argv, cwd, escape policy — for one elevation operation. Does not parameterize the shell beyond what the operation requires.
2. **Does NOT add semantic layering**: no ENOENT swallowing, no retries, no error wrapping into domain types, no idempotency contracts beyond what the underlying POSIX / shell command already provides.
3. **Returns the underlying `RunAsUserResult` / `SpawnAsUserResult` unchanged.** Callers branch on `exitCode` / `timedOut` / `stderr` and decide what those signals mean in their layer (e.g. "ENOENT on `rm -rf` is fine because cleanup is idempotent at the handler level"; "ENOENT on a setup helper is fatal because the artifact must exist").
4. **Bypasses elevation when** `username` is null / undefined / matches the server process user, via `runAsUser`'s existing short-circuit (`shouldElevateForUser`). The wrapper does not re-check; it inherits the contract from the layer below.
5. **Pins outer cwd to a safe location** (`/` for fs ops where the target may not exist) when the operation's semantics demand it. Document why in the helper's JSDoc.

### Why strict matters

Idempotency, retry, ENOENT-tolerance, and error categorization are properties of the **caller's semantics**, not properties of "do X as user". Examples from #882 review:

- `rmRecursiveAsUser`'s POSIX `rm -rf --` is exit-0 on missing-path because that's the POSIX `rm` contract speaking — *not* because the helper added idempotency. The handler's existing ENOENT branch on the in-process `fs.rm` side handles its own layer's semantics.
- A setup-time `mkdir -p` helper that succeeds on existing-dir does so because `mkdir -p` says so — not because we wrapped semantics around it.

When a helper starts layering semantics, downstream callers fight it: "I want the helper's ENOENT-swallow except in this one branch where I need to detect the missing path"; "I want the helper's retry except in this rebuild-only branch". Strict helpers are composable; semantic helpers spawn variants.

## Test-correctness DI is orthogonal to strict semantics

The strict-thin-wrapper agreement **does not preclude** transparently composable dependency injection for test seams. The DI hook is a *test-correctness* concern, not a *semantic* one.

Specifically: when a consumer class already maintains its own `runAsUser` injection point (e.g. `WorktreeService.runAsUserImpl` in the constructor), the helper must accept an optional `runAsUserImpl` parameter so the consumer can thread its seam through:

```ts
export async function rmRecursiveAsUser(
  path: string,
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<RunAsUserResult> {
  const impl = opts.runAsUserImpl ?? runAsUser;
  return impl({ username, command: `rm -rf -- ${shellEscape(path)}`, cwd: '/', timeoutMs: opts.timeoutMs });
}
```

Without this, a `WorktreeService` test that mocks `runAsUserImpl` to capture argv assertions would silently turn into a real-`sh -c` invocation against the host filesystem the moment the helper is introduced. The DI param is **pay-as-you-go**: consumers without an existing seam ignore it and use the module-level default; consumers with a seam pay one 1-line `runAsUserImpl: this._runAsUser` opt-in.

This rule was discovered late in PR #888 (helper extracted in commit 4 of 4 after owner feedback). It would have been free to start with on commit 1 if the principle had already been documented.

## When to extract a new helper

Extract a new helper in `privilege-elevation.ts` when **either**:

- **Two-PR convergence**: two in-flight or recently-merged PRs introduce the same elevation-shell construction (same argv shape modulo arguments, same cwd-pinning, same escape policy), OR
- **One-PR multi-callsite**: a single PR introduces the same construction at three or more callsites within the same service.

PR #888 hit both: worktree-service.ts inlined `rm -rf -- ${escaped}` at two sites (force-fallback removal + orphan recovery), and PRs #890 and #891 were about to inline the same construction in unrelated services (cleanup-repository job, partial-clone cleanup). One coordinated extraction lands the helper in the elevation-helpers module and lets the sibling PRs consume it on their next rebase.

Do **not** extract a helper for:

- A one-off construction unique to a single consumer (the construction lives at the consumer; if a second consumer appears later, that PR triggers the extraction).
- A construction that diverges across callers in non-trivial ways (different cwd-pinning policy, different escape strategy, different stdin handling). Extraction would force a parameterized helper that is no longer a "thin wrapper".

## How extractions land

1. **Add the helper** in `privilege-elevation.ts` alongside its siblings. Keep the API surface minimal (the operation's required arguments + `timeoutMs` + `runAsUserImpl` DI).
2. **Add sibling tests** in `privilege-elevation.test.ts` covering the strict contract: null-bypass routes through `runAsUser`, elevated argv has the expected shape (including shellEscape edge cases like single quotes), cwd is pinned to the documented value, `timeoutMs` is forwarded, and the underlying `RunAsUserResult` is returned unchanged. Do NOT assert any semantic behavior beyond what the helper's contract guarantees.
3. **Refactor the originating consumer** in the same PR. The replacement must be line-for-line semantic-preserving — existing `runAsUser`-shape assertions on the consumer's tests should match without modification (because the helper composes the same argv).
4. **Update `docs/glossary.md`** entry for `requestUsername` (or the relevant entry) to mention the new helper alongside its siblings.
5. **Coordinate with sibling PRs** via the orchestrator: PRs that consume the new helper rebase and adopt it (typically a `force-with-lease` after explicit per-PR approval per `workflow.md`).

## When consuming the primitives

The strict-thin-wrapper contract above describes what the elevation helpers must (and must not) do. This section describes the consumer's reciprocal discipline -- correctness obligations that follow from the primitives' shape and that the helper itself cannot enforce.

### `spawnAsUser`: close stdin when not feeding input

`spawnAsUser` always pipes stdin (`stdin: 'pipe'`). This is the right default for its long-lived consumers (`run_process` / `InteractiveProcessManager`), which feed bytes to the child over time via `subprocess.stdin.write(...)` / `flush()`. **Any consumer that does not feed stdin must close it immediately after spawn**, by calling `stdin.end()` on the returned `SpawnAsUserResult.stdin` (a `FileSink`).

```ts
const { subprocess, stdin } = spawnAsUser({
  username: requestUsername,
  command: 'some-condition-check.sh',
});
stdin.end();   // <-- mandatory for fire-and-forget callers
// ... await subprocess.exited / read exit code / etc.
```

Without `stdin.end()`, a child that reads from stdin (`read`, an interactive prompt, a stray `sudo` password prompt) blocks indefinitely waiting for input. `subprocess.exited` never resolves. The failure mode is **silent**:

- No error is logged (the spawn succeeded).
- No notification fires (the consumer's await on `subprocess.exited` is suspended).
- A polling consumer's `checking` flag (or equivalent) stays true; every subsequent interval tick short-circuits on the in-flight check; the consumer appears to "stop checking" with no signal.
- A test would catch this only if it explicitly runs a stdin-reading script. Default tests (using `exit 0` / `exit 1` scripts) pass even with the bug.

The fix is a one-liner; the cost of missing it is a class of bugs that does not surface in CI.

**Worked example**: PR [#889](https://github.com/ms2sato/agent-console/pull/889) (Issue #886) shipped this consumer fix for `ConditionalWakeupManager` after CodeRabbit MAJOR caught the missing `stdin.end()`. The conditional-wakeup callsite was migrated from raw `Bun.spawn(['sh', '-c', script])` (stdin defaults to `'ignore'`) to `spawnAsUser(...)` (stdin defaults to `'pipe'`). The migration was byte-identical at the argv level but the stdin contract diverged silently.

**Proactive audit candidates** (the bug shape, not current sites):
- Future MCP tools wrapping `spawnAsUser` that aren't `run_process`-style. Any "execute and observe exit code only" tool (e.g. a future `run_health_check` / `validate_branch_state` / `precheck_*`) inherits the same asymmetry between the primitive's stdin contract and the consumer's actual need.
- Cron-like internal poll consumers analogous to conditional-wakeup but watching different state (repository freshness, gh PR state, external service liveness, etc.). Same fire-and-forget shape.
- Any `Bun.spawn → spawnAsUser` migration where the prior call used `stdin: 'ignore'` (default) or `stdin: 'inherit'`. The argv looks identical; the stdin contract is the silent-regression vector.

The `stdin.end()` discipline is structurally similar to "drain stdout/stderr after spawnAsUser if you do not consume them" (also a `spawnAsUser` consumer obligation, addressed in PR #889 via the same conditional-wakeup migration's `drainAndDiscard` helper). Both follow from the primitive piping streams that its long-lived consumers need but that fire-and-forget consumers do not. Future helpers in this family may introduce analogous consumer-side disciplines; the principle is the same: **the primitive's defaults are tuned for its loudest consumer; quieter consumers inherit obligations that the primitive cannot encode**.

### `spawnAsUser`: close stdin at teardown for feeding consumers

The fire-and-forget rule above is written against the shape "never writes to stdin". It is silent about the opposite shape: a **feeding** consumer that writes to stdin across the process's whole lifetime (a long-lived worker fed commands over time). A feeding consumer correctly concludes the fire-and-forget obligation is not theirs -- and then nothing tells them what IS theirs. The obligation does not disappear; it moves from "immediately" to "at teardown".

**Rule**: every teardown path for a feeding `spawnAsUser` consumer -- every place that stops tracking the subprocess (a kill call, a map deletion/clear, an activation-failure cleanup catch) -- must close the stdin `FileSink` via a per-service private `endStdinSafely(stdin)` helper, not merely drop the reference and let GC incidentally reclaim the pipe fd. This is the same reachability argument Issue #1196 established for the PTY master fd: a worker object referenced from a session/worker map stays reachable for the worker's whole life, so "unreachable, therefore GC'd" is not a real release path in production.

The helper is a thin, per-service, private wrapper -- NOT a new elevation primitive (the strict-thin-wrapper contract in this file's "The strict-thin-wrapper contract" section stands; a tolerant "safe end" is *semantics*, and semantics live at the caller). Duplicate it in each consumer once a second consumer needs it, rather than extracting a shared helper before a third consumer exists (see "When to extract a new helper" above). It must tolerate, without throwing into the teardown path:

- `stdin` being `null` (not yet activated / already torn down),
- an already-exited child (`end()` on a broken pipe),
- being invoked more than once for the same sink (a defensive property, not necessarily a reachable production sequence -- teardown code should still never assume it is the only caller).

```ts
function endStdinSafely(stdin: FileSink | null): void {
  if (!stdin) return;
  try {
    stdin.end();
  } catch (err) {
    logger.warn({ err }, 'Failed to close subprocess stdin sink at teardown');
  }
}
```

**Ordering matters when a signal is also involved.** If a teardown path both signals the process (SIGTERM/SIGKILL) and closes stdin, signal FIRST, then close -- kill-then-end keeps existing signal-based exit semantics byte-identical, because closing stdin first would give the child an EOF-triggered exit path that races the signal, introducing a second, previously-nonexistent exit mechanism. The end is purely additive resource release once the signal path is already in flight; it must never become alternative exit machinery.

**Ordering matters relative to the reference itself.** Close the sink BEFORE nulling the field that held it (`worker.stdin = null` or equivalent) -- once the reference is dropped, `endStdinSafely` cannot reach the sink to close it.

**Worked example**: Issue [#1230](https://github.com/ms2sato/agent-console/issues/1230) found this gap in both of this codebase's feeding `spawnAsUser` consumers -- `interactive-process-manager.ts` (3 teardown sites: `killProcess()`, the per-session cleanup loop, the shutdown-all path) and `embedded-agent-worker-service.ts` (the exit observer, which is every exit's single choke point, managed or unexpected; and the activation-failure catch, which the exit observer never runs for, since a spawn that fails before the exit observer is registered has no observer to fall back on). `embedded-agent-worker-service.ts`'s own header comment had stated the fire-and-forget exemption correctly but never mentioned the teardown obligation that replaces it -- confident-but-incomplete phrasing hid the gap from a reader auditing for exactly this class of bug.

### Caller-side pre-filter discipline

When the consumer's existing direct-spawn path applies an env / arg / shape transformation that `runAsUser`'s non-elevated branch does NOT replicate (e.g., `getCleanChildProcessEnv()` stripping `AGENT_CONSOLE_*` / `SERVER_ONLY_ENV_VARS` before spawn), **gate the elevation at the caller** via `shouldElevateForUser(requestUsername)` and keep the legacy direct-spawn branch verbatim for the non-elevated case. Do NOT push the filter into `runAsUser` — that would violate the strict-thin-wrapper contract by adding semantic layering inside the primitive.

```ts
async function executeHook(cmd: string, requestUsername: string | null) {
  if (shouldElevateForUser(requestUsername)) {
    // Elevated branch: runAsUser does NOT filter env; that is correct for
    // its primitive role. Pass the env we intentionally want forwarded.
    return runAsUser({ username: requestUsername!, command: cmd, env: hookEnv });
  }
  // Non-elevated branch: preserve the existing filter (was `Bun.spawn` with
  // `getCleanChildProcessEnv()`). Do not migrate this path to runAsUser
  // just for symmetry — the filter is the consumer's reciprocal obligation
  // and belongs at this layer.
  return Bun.spawn(['sh', '-c', cmd], { env: { ...getCleanChildProcessEnv(), ...hookEnv } });
}
```

The reciprocal cost of preserving two branches is a small per-caller `if (shouldElevateForUser(...))` gate. This is the correct layer for filter semantics — the primitive stays strict, the consumer owns the filter.

**Worked example**: PR [#896](https://github.com/ms2sato/agent-console/pull/896) (Issue #883) added elevation to `executeHookCommand`. The existing direct path used `getCleanChildProcessEnv()` to strip `AGENT_CONSOLE_*` / `SERVER_ONLY_ENV_VARS` before spawn; `runAsUser`'s non-elevated branch merges `{ ...process.env, ...opts.env }` and would have leaked those server env vars to hooks. The implementation gates elevation at the caller, keeping the legacy `Bun.spawn` branch with the filter intact. Pushing the filter into `runAsUser` would have broken the strict-thin-wrapper contract.

**Proactive audit candidates** (the bug shape, not current sites):
- Any caller currently doing `Bun.spawn(['sh','-c', cmd], { env: getCleanChildProcessEnv() })` (or analogous env-shape transformation) that is about to gain a multi-user elevation path. Check `getCleanChildProcessEnv` usage in `packages/server/src/`.
- Any caller doing pre-spawn arg sanitization (path normalization, secret stripping, etc.) where the sanitization is not encoded in the spawn primitive.

### `timeoutMs` on `runAsUser`: bounded return, possibly partial output

When `timeoutMs` fires, `runAsUser` terminates the user-side process tree and returns. The worst-case bound is `timeoutMs` + 5 s (the `ps` process-table bound) + 500 ms (`TIMEOUT_DRAIN_BUDGET_MS`); the descendant snapshot reads `ps`, whose ppid graph is readable across users even though signalling is not. The 500 ms drain clock starts AFTER the snapshot returns, so a slow `ps` cannot eat the SIGTERM grace. In order: snapshot the wrapper's descendants BEFORE any signal (a killed shell reparents its children to init), send them SIGTERM (elevated: ONE elevated `kill -s TERM -- <pids>` spawned through the same injected `spawn`, never through `runAsUser` itself; direct: `signalPids` from the server), kill the wrapper, then wait for the wrapper's exit, the kill command and both pipes under ONE shared deadline. At the deadline the snapshot and wrapper get SIGKILL, the pipes are abandoned and the call returns.

Consequences for a consumer:

- **`stdout` / `stderr` may be PARTIAL when `timedOut` is true** (before this, a timed-out call with a surviving grandchild never returned at all). A consumer that reads output after a timeout must not treat it as a complete result; branch on `timedOut` first, as `gitExec` does by throwing.
- The exit code is `137` and `cwdFailed` is `false` on a timeout, unchanged.
- A descendant that detaches itself (its own `setsid` or a double fork) before the snapshot escapes; `orphan-process-sweeper.ts` covers those, not `runAsUser`.
- **The bound holds in both orders.** Timer before the wrapper exits: the tree is terminated and the 500 ms drain applies. Wrapper exits first while a background child still holds the pipes: the streams are abandoned at `timeoutMs` and the call returns `timedOut: true`, exit code 137 (the wrapper's real exit code only appears in a warn log as `wrapperExitCode`), partial output, no snapshot and no drain budget.
- **In that second order the background child is left alive.** It was reparented before the timer fired and cannot be identified; the orphan sweep covers session-marked processes only, so nothing covers an unmarked one.
- Without `timeoutMs` (or with `<= 0`) there is no timer, no snapshot and no kill command: the hot path is unchanged.
- The `listDescendants` third parameter of `runAsUser` is a test seam, not a caller option; do not add it to `RunAsUserOpts`.

### `cwd` on the elevated path: branch on `cwdFailed`, not on exit 125

The elevated inner command is `cd <cwd> || { echo '<CWD_FAILED_SENTINEL><cwd> is not available' >&2; exit 125; }; export ...; <command>` (built once by `buildCwdGuard` in `elevation-args.ts`), so a `cwd` that cannot be entered stops the shell before the command runs (the command used to run in the target user's HOME). `runAsUser` reports this as `RunAsUserResult.cwdFailed`: true only when a `cwd` was given, the run was elevated, there was no timeout, the exit code is `CWD_FAILED_EXIT_CODE` (125) AND stderr contains `CWD_FAILED_SENTINEL` (`deriveCwdFailed`). The elevated command is arbitrary and may exit 125 on its own, so a bare 125 is an ordinary non-zero exit. A consumer that runs a cwd-relative command (every `git` call) maps `cwdFailed` to its own error, as `gitExec` does with a `GitError` naming the cwd; it does not compare against 125 itself. The non-elevated path has no cd guard: Bun rejects the spawn when the `cwd` is unusable, which callers already see as a thrown error. The PTY login path (`buildElevationArgs`) uses the same guard, but a PTY cannot read stderr separately, so there exit 125 plus the visible line is the contract; the agent-worker exit handler turns an elevated exit 125 seen before the login-shell sentinel into the same notification the direct path emits when it refuses the spawn.

### Multi-line or variable-using elevated commands: `runAsUser` handles it, `spawnAsUser` does not

The arguments after `-i` do not reach the target shell as written. They are joined into one string, with every character except alphanumerics, `_`, `-` and `$` backslash-escaped, and the target user's login shell parses that string again. Two things follow for anything carried there: newlines are lost (a multi-line `for ... do ... done` fails with `sh: 1: Syntax error: "do" unexpected`), and `$name` is expanded by the login shell even inside single quotes, so `export B='feat/a$b'` exports `feat/a` and a variable the command sets itself is empty where it reads it. `$(` and `${` survive only because `(` and `{` are escaped. The non-elevated branch (`['sh', '-c', command]`, direct `execve`) has none of this.

**`runAsUser`**: its elevated branch puts no cwd, env or command text in argv, so a `command` may be multi-line and use `$`, and callers need no workaround. The trailing argv is a fixed `sh -c <boot>`, and stdin carries a length-framed preamble (per-call random begin marker, one `exec sh -c '<cd; export; command>'`, end marker) followed by the caller's `opts.stdin` untouched, with nothing between. Without `opts.stdin` nothing follows and the command sees end-of-file. The builder is `buildStdinPreambleDelivery`. `cd` and `export` run inside that inner shell, so an `env.PATH` applies to the command and not to finding the shell that runs it; do not move the exports in front of the `exec`.

The boot line reads exactly the preamble's byte length with `dd bs=1 count=N` and leaves the rest for the command. Do not replace `dd` with `head -c`, which may over-read through buffering on some platforms and eat caller bytes. It is fail-closed: unless what it read starts with this call's begin marker, ends with the end marker AND has exactly the preamble's byte count (`wc -c`), it exits 70 with nothing run. Keep all three. The count alone accepts a preamble whose front was drained when the caller's bytes make up the length; markers alone accept a wrong-length read that happens to start and end right; and a FIXED begin marker was defeated by a command containing that line (drained up to it, the rest of the command ran in the boot shell), hence the random one.

**A fail-closed check must live in argv.** A check placed inside stdin content does not run on a path where that stdin is never read. The case to design against is a login profile that reads stdin before the shell named in argv starts. With the script itself on stdin (`sh -s` behind a quoted-heredoc wrapper with its own `|| exit`), a profile that drained everything gave exit 0 with nothing run, and one that drained the first line left the command lines to run directly in the outer shell. An end marker alone is not enough either: whatever is left after a drained front still ends with it and gets evaluated (with `cd` and `export` written directly in the preamble, that ran the command with cwd and env silently missing). Hence the checks sit in the boot line.

**The boot line depends on the re-escaping rule.** It contains `$`, and works because it uses only the `${ac}` and `$(` forms: `{` and `(` are escaped, while a bare `$name` would be expanded by the login shell. If the elevation tool ever changes which characters it leaves unescaped, unit tests cannot notice (they emulate the rule). `scripts/smoke/check-run-as-user-delivery.ts` is the real-host canary that fails in that case, and it runs on every Tier 2 `--smokes` run.

**`spawnAsUser`** still carries cwd, env and command in argv (`buildSpawnArgs`), with both defects. Its `command` must be single-line and must not read a variable the command itself sets, and `env` / `cwd` values containing `$name` are not delivered intact. For a multi-line payload keep `command` fixed to `'sh -s'` and write the script to the returned `stdin`, only for a server-composed script that contains no stdin-reading command (such a command consumes the part of the script the shell has not read yet, and the exit code can still be 0). **That `sh -s` shape is not fail-closed**: a login profile that reads stdin leaves `sh -s` with nothing (exit 0, nothing run) or with the script minus its first lines (later lines run without whatever the earlier ones set up, such as a `cd`), and no check inside the script can prevent it. Where that matters, use `runAsUser`, or carry the script as the `command` of `buildStdinPreambleDelivery` (its `shellArgs` as the trailing argv, its `preamble` written first), whose check is in argv; `spawnAsUser` itself builds no such argv today. A `$VAR` in the command is harmless only when the login shell and the inner shell hold the same value for it (for example the `SSH_AUTH_SOCK` test in `packages/server/src/services/elevation-args.ts`). Being an environment variable is not enough: `$PWD`, or any variable the command's `cd` or `export` changes, is expanded to the login shell's old value. `buildStdinPreambleDelivery` is not specific to `runAsUser`: a long-lived consumer can write `preamble` to the sink first and its own data afterward, which is the preferred way to carry such a payload for a `spawnAsUser` caller that feeds its own stdin.

**Proactive audit candidates** (the bug shape, not current sites): any `spawnAsUser` caller that passes a multi-line command, a command that assigns and reads a shell variable, or an `env` / `cwd` value that can contain `$`. Any new code that appends content to the elevation argv after `-i` outside these helpers (`buildElevationArgs`, the PTY path, builds its own).

## How this rule is expected to evolve

As the helper family grows (`chmodAsUser`, `lstatAsUser`, etc. are plausible future additions when fs operations on cross-user paths come up), the naming pattern (`<verb>AsUser`) and the strict-thin-wrapper contract self-extend. This rule's body should not need to change; the glossary entry's enumeration of helpers should be updated in the same PR that adds the new primitive.

If a consumer surfaces a recurring need for semantic layering (e.g. "every caller of `rmRecursiveAsUser` ends up writing the same `if (exitCode !== 0) throw new DomainError(...)` block"), that is a signal to add a **separate** domain-level helper at the caller's layer — NOT to break the strict contract of the elevation primitive. The domain-level helper composes the elevation primitive plus the caller's semantics.

## Cross-references

- **Source**: [`packages/server/src/services/privilege-elevation.ts`](../../packages/server/src/services/privilege-elevation.ts) — current helper definitions.
- **Glossary entry**: [`docs/glossary.md` § requestUsername](../../docs/glossary.md) — the elevation context concept itself.
- **Umbrella issue**: [#837](https://github.com/ms2sato/agent-console/issues/837) — privilege-elevation pattern across the server.
- **Canonical example PRs**:
  - [PR #888](https://github.com/ms2sato/agent-console/pull/888) (Issue #882) — `rmRecursiveAsUser` extracted; first helper landed after owner's layer-correction feedback.
  - [PR #843](https://github.com/ms2sato/agent-console/pull/843) (Issue #838) — `git worktree add` elevation via `runAsUser`.
  - [PR #881](https://github.com/ms2sato/agent-console/pull/881) (Issues #869 / #870) — `lib/git.ts` consolidation; `gitExec`-routed helpers accept `requestUser`.
  - [PR #877](https://github.com/ms2sato/agent-console/pull/877) (Issue #876) — `delegate_to_worktree` resolves `parentSession.createdBy → osUsername`, hoist pattern.
  - [PR #880](https://github.com/ms2sato/agent-console/pull/880) (Issue #879) — `run_process` elevated via `spawnAsUser`.
  - [PR #1219](https://github.com/ms2sato/agent-console/pull/1219) (Issue #1197 Part B) — `orphan-process-sweeper.ts`'s multi-line sweep script; where the argv-join-collapses-newlines behaviour this rule's "Multi-line or variable-using elevated commands" subsection documents was first found.
- **Related Issues** (multi-PR convergence drivers):
  - [#871](https://github.com/ms2sato/agent-console/issues/871) — unregister-repository error surfacing (separate identity audit).
  - [#878](https://github.com/ms2sato/agent-console/issues/878) — MCP auth-boundary (caller-claimed `sessionId` verification); explicit out-of-scope for elevation PRs, addressed horizontally.
  - [#884](https://github.com/ms2sato/agent-console/issues/884) — CLEANUP_REPOSITORY job (PR #890), one of the consumers of `rmRecursiveAsUser`.
  - [#887](https://github.com/ms2sato/agent-console/issues/887) — `cleanupPartialClone` (PR #891), the other consumer.
- **Sibling rules**:
  - [`os-environment-coupling.md`](./os-environment-coupling.md) — when code depends on OS-level mechanisms (PATH, sudoers, login-shell init), real-machine smoke tests are mandatory. Elevation helpers are OS-coupled by definition; their consumers MUST follow the smoke-test discipline when introducing new elevated paths.
  - [`design-principles.md`](./design-principles.md) — "Grep for sibling call sites before implementing root-cause fixes" generalises the two-PR convergence trigger here.
