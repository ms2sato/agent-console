---
paths:
  - "**/*.test.*"
  - "**/__tests__/**"
---

# Testing Rules

## Core Principles

1. **Tests Must Test Production Code** - Import and test production code directly. Never duplicate production logic in test files. Test-only classes that mirror production classes, or functions in test files that replicate production behavior, are signs of logic duplication.
2. **Test Through Public Interface** - If you feel the need to test a private method, reconsider the design. Test observable behavior via public API. If a private method is complex enough to warrant direct testing, consider extracting it to a separate module.
3. **Mock at the Lowest Level** - Mock at the communication layer (`fetch`, `WebSocket`, file system) rather than mocking intermediate modules. `mock.module()` is process-global in bun:test and pollutes all test files in the same process. Prefer dependency injection over module mocking for cross-cutting concerns.
4. **Do Not Change Production Code for Testing Without Discussion** - Changes that improve testability often also improve design, but this should be a deliberate decision, not an afterthought. Consult with the team first.

## Anti-Patterns

### 1. Logic Duplication
Test file re-implements production logic instead of importing it. Signs: test-only classes mirroring production classes, functions in test files doing the same thing as production code, tests that wouldn't break when production code changes.

### 2. Module-Level Mocking
Using `mock.module()` or `vi.mock()` instead of fetch-level mocks. Problems: bypasses actual API function logic, `mock.module()` is permanent in bun:test, tests pass even when integration is broken. Has caused production incidents (mocking `config.js` broke 26+ unrelated tests). **Preferred: dependency injection over module mocking.**

**Never `mock.module()` a target that any other test file imports for real.** `bun:test`'s `mock.module()` is process-global and irreversible for the life of the test process, so it poisons every test file loaded afterward in the same process — and bun runs test files in directory readdir order (not CLI-arg order), which differs across operating systems. A suite that is green on one OS and red on another (or green locally and red in CI) is the signature of this failure mode (Issue #970, PR #976, Issue #977).

- **Prohibited example:** `mock.module('../../routes/__root', () => ({ useWorktreeCreationTasksContext: () => ({ ... }) }))`. `routes/__root` is the route root, so multiple other test files (route tests, sibling component tests) import it for real; a mock factory that only re-declares a subset of its exports silently breaks any file that loads afterward and needs an export the factory omitted.
- **Permitted example:** a module consumed exclusively by the one test file mocking it (e.g. a component's own tightly-scoped internal helper with no other importer) may still use `mock.module()`, but confirm the exclusivity first — grep the repo for other real importers before relying on this exception.
- **Before adding a new `mock.module()` call**, grep the repository for other files that import the target module without mocking it. If any exist, do not use `mock.module()` — use one of, in order of preference: (1) a DI seam (prop / injected factory) on the component or hook under test, (2) `spyOn()` on the module's named export (restorable per-test via `.mockRestore()` in `afterEach`), (3) fetch-level request stubbing, (4) a real store/context with an injected fake value. See `test-standards` skill for worked conversion patterns.
- **This prohibition is mechanically enforced.** `scripts/check-mock-module-poisoners.mjs` (CI: `mock-module-lint`) AST-parses every `packages/*/src/**/*.{ts,tsx}` file and fails on any new `mock.module()` call outside the central mock registry (`packages/server/src/__tests__/test-utils.ts` and `packages/server/src/__tests__/utils/**`). Run it locally via `bun run check:mock-module`. The permitted file-exclusive exception above is exercised by adding a justified `file + specifier` entry to the script's `KNOWN_VIOLATIONS` (reviewed), or preferably by moving the mock into the central registry.
- **A `spyOn` on a module-level singleton (`rootLogger`, `fs`, `Bun`) is process-global in `bun test`; restore it in `finally`/`afterEach` -- an unrestored spy leaks into every later file (Issue #2059).**
- **`spyOn` on a property that is ALREADY a spy returns the SAME mock object and `.mockImplementation` overwrites it in place** (measured on Bun 1.3.14). Two consequences for any helper that spies a shared module function (`fs/promises`'s `stat`, `rootLogger`'s methods, `Bun.spawn`): a pass-through implementation that captured the current value as "the real one" captured the earlier spy, so its first call recurses into itself and dies with `RangeError: Maximum call stack size exceeded`; and two independent installs in one test do not stack, the second silently replaces the first. Write spy helpers as **single-install**: one `spyOn` per property per test, dispatching internally (a `Map` keyed by argument) when several targets need different behaviour; **capture the original at module top** (`const REAL_STAT = fsPromises.stat;` at import time, before any test runs) and call that, never the current property value; and **assert `fsPromises.stat === REAL_STAT` before installing and again after `mockRestore`**, so a spy leaked from an earlier file fails with a named reason instead of a stack overflow or a faked result. Never fake a RESULT through such a spy (`isFile: () => true` for every caller): in the shared real-fs process every concurrent caller of that function sees the fake, and the test can pass or block depending on which files ran before it, which is exactly a CI-only failure. (Lesson: PR [#2214](https://github.com/ms2sato/agent-console/pull/2214), 2026-10-18 -- a TOCTOU test installed `spyOn(fsPromises, 'stat')` twice in one test through a helper that captured "the real stat" each time. Locally the production code never called the spied function, so nothing happened; on the runner an earlier file's leftover async called `stat`, the second spy called itself, and the run failed with a `RangeError` that looked like a leak from another file. Its predecessor had faked `isFile` for every caller and blocked on CI for a reason that was never named. Two spies in one test is the shape a reviewer does not spot: each line is correct on its own. The same week, a process-global `mock.module` of `lib/git` from `mock-git-helper.ts`, imported by one file in the shared real-fs process, replaced the production `readWorkingTreeFile` for every later file in that process; it is now forbidden mechanically by `real-fs-invocation.test.ts` check (iv).)

A related protocol-hygiene constraint uses the same mechanical-enforcement pattern: the embedded-agent subprocess loop's stdout is the NDJSON wire-protocol channel to the server, so `console.log`/`console.info`/`console.debug`/`process.stdout.write`/`Bun.stdout` are forbidden anywhere in `packages/embedded-agent/src/**` except the wire-protocol writer itself. `scripts/check-embedded-agent-stdout-writers.mjs` (CI: `embedded-agent-stdout-lint`) AST-parses every source file and fails on a non-allowlisted hit. Run it locally via `bun run check:embedded-agent-stdout`.

**Static import order determines which mock a dependency binds to.** `bun test` runs every selected file in ONE process, and `mock.module()`'s registration is permanent for that process's lifetime, so the mocks a test file's own static imports install become every later-loaded file's mocks too. A test file must import a central mock helper (`mock-fs-helper.ts`, `mock-open-helper.ts`, etc.) BEFORE any of its other static imports whose graph reaches production code — a static import placed after the mock helper in the same file still binds correctly (module evaluation follows declaration order), but a static import placed BEFORE it does not, because the module it reaches gets evaluated, and its own bindings resolved, against whatever mock state existed at that earlier point (real `node:fs`, if no memfs-using file has run yet in this process; a differently-shaped mock, if one has). This is exactly how `packages/server/src/routes/__tests__/workers.test.ts` masked a missing-`default` mock factory for as long as it did: the file's own import of `../routes/api.js` (reaching `open` -> `is-wsl`'s `import fs from 'node:fs'`) came before its import of `mock-fs-helper.js`, so the file passed whenever it ran first or alone -- the real `node:fs` bound before the mock ever existed -- and only failed once some other file's mock-fs-helper import had already run earlier in the same process.

### 3. Private Method Testing
Attempting to test internal/private methods directly. Test through public interface instead, or extract to a separate module if complexity warrants it.

### 4. Boundary Testing Gaps
Missing client-server boundary tests for forms. Must catch: `null` vs `undefined` mismatches, JSON serialization issues, schema validation mismatches. Unit tests on client or server alone cannot catch these.

### 5. Form Testing Gaps
Schema unit tests alone are insufficient. Required: actual form interaction tests, conditional field tests (hidden fields don't block submission), empty default value handling, validation error message verification, explicit "cannot submit" cases.

### 6. Fixture identity as a hidden premise

A fixture that hands ONE mock object to every callback (`onOpen`, `onMessage`, `onClose` all receive the same `mockWs`) asserts that the framework keeps object identity across callbacks. Production code that keys a `Map` or `Set` by that object then passes every unit test and fails on the real adapter if the premise is false. hono/bun's `WSContext` is minted per event (`createWSContext(ws)` in `open`, `message`, `close`); only `ws.raw` is stable. Measured 2026-10-24 (Issue #2242): every `WSContext`-keyed collection leaked one entry per close, and the git-diff client messages failed on every send, while 100% of the unit tests were green on the same code.

**Rule.** When production keys a collection by a framework-provided object, (1) measure the identity on the real adapter once, in a test that boots it (here `Bun.serve` + `hono/bun`), and record the result in the key helper's header; (2) build the fixture to mint a FRESH object per callback that shares the stable part (`anotherContextFor(ws)` with a common `raw`), so the unit layer can see the class; (3) key by the measured stable part through one helper (`socketKey`), and pin with a grep that the framework type never reappears in a `Map`/`Set` type position.

**Boundary.** This is not "never share a mock between callbacks". Sharing is fine when nothing is keyed by the object. The trigger is the key position: a `Map<T, ...>` or `Set<T>` where `T` is a type the framework constructs, not one we construct.

## Test Strategy: Unit vs Integration

- **Unit tests**: Exhaustively cover all patterns defined in the spec (all event types, all handler cases)
- **Integration tests**: Verify pipeline connectivity with 1-2 representative events -- exhaustive coverage is the unit test's job
- These responsibilities must not be confused

## Test File Naming Convention

- Test files MUST be named after the production file they test: `foo-bar.ts` -> `__tests__/foo-bar.test.ts`
- Place test files in the `__tests__/` directory at the same level as the production file

A test belongs in `packages/server`'s real-fs second `bun test` invocation (`package.json`, Issue [#1699](https://github.com/ms2sato/agent-console/issues/1699)) if and only if it asserts something memfs cannot simulate — mode bits, gid / setgid inheritance, symlink + `mkdir` semantics, `/proc`, or a Bun binding's real behavior. Such a test stays in its ordinary sibling `__tests__/` directory (no subdirectory, no filename suffix — `packages/server/src/__tests__/real-fs-invocation.test.ts` pins the sibling-mapping reason), calls `assertRealFs(label)` (`packages/server/src/__tests__/utils/memfs-detection.ts`) in every such case instead of skipping, and is added to BOTH halves of `package.json`'s `test` script — once as an exclusion via `--path-ignore-patterns` in the first invocation, once as an explicit path in the second. It must never import `mock-fs-helper.ts`. Everything that CAN pass under memfs stays in the first invocation. Use one `--path-ignore-patterns` flag per excluded file, never a comma-joined value — bun 1.3.14 does not split a comma-separated `--path-ignore-patterns` argument into multiple patterns; it is parsed as one literal glob that matches nothing, which silently excludes zero files.

## A `SessionManager` Created in a Test Is Disposed by the Preload

`packages/server/bunfig.toml` preloads `src/__tests__/utils/dispose-live-session-managers-preload.ts`, which registers a global `afterEach` that disposes every `SessionManager` created since the previous test (`SessionManager.create` registers each one in `services/live-session-managers.ts`). `dispose()` stops the outbox retry timers, held conversion messages and in-flight readiness waits, and touches no database. A test file therefore needs no teardown of its own to stop a manager's timers. `dispose()` does not wait for a notification attempt that is already in flight, so a test that has such an attempt pending settles it (awaits the call or `until`s its effect) before it closes the database or releases other fixtures. The preload disposes after EACH test, so a manager created in `beforeAll` or at module scope and reused across tests would be disposed after the file's first test (a disposed outbox holds every later submit); create it in `beforeEach` or inside the test. The preload imports only the registry, never `session-manager.ts`, because files install their mocks and fake file system before importing it. Run package tests from `packages/server` (the `package.json` scripts do), since `bun test` from the repository root does not read this `bunfig.toml`.

## The Orphan Sweep Does Nothing in Tests

The server and integration preloads replace `sweepOrphanProcesses` with a no-op (`src/__tests__/utils/noop-orphan-sweep-preload.ts`), so a test needs no `sweepOrphanProcessesImpl` to avoid a scan of the host's `/proc`. A test whose subject is the real sweep calls `useRealOrphanSweep()`; without it, an assertion that the sweep found nothing passes without any sweep. The request ends after each test, so call it in the test or in `beforeEach`, not in `beforeAll`.

## Scratch Git Repositories

A test or smoke that creates a throwaway git repository and commits inside it must use `createScratchGitRepo` (`packages/server/src/__tests__/utils/scratch-git.ts`), never a hand-rolled `git init`/`git commit` sequence. Without it, the commit inherits the operator's own global git config (signing program, `core.hooksPath`, `init.defaultBranch`, aliases) via the ordinary git config resolution chain, so the test's outcome depends on host state it never declared -- see `os-environment-coupling.md`. In particular, a host with commit signing enabled (`commit.gpgsign = true` and a real `gpg.ssh.program`) fails the commit before the code under test is ever reached, producing a false red with zero billed turns for a billable smoke.

The helper writes its own throwaway global config and points `GIT_CONFIG_GLOBAL` at it for the scratch repository's own commands only -- it never touches `git config --global` or the operator's real `~/.gitconfig`, and its structural guards make it impossible to aim the scratch config at anything but a directory the helper itself just created under a temp root. The guards protect *where the helper creates the repository*; they do not police how a caller subsequently uses the returned `repo.env`. A caller that spawns its own git command using `repo.env` must keep that spawn's `cwd` at `repo.dir` -- pointing `repo.env` at a different `cwd` (a real checkout, a different scratch dir) is not something the helper detects or prevents. Never write `-c commit.gpgsign=false` or `git config --global` directly in a test or smoke as a substitute. This does not collide with the standing rule that commits in this repository are never made with signing disabled: that rule governs commits that can reach a real PR, and a scratch config applied only to a directory the helper itself just created under a temp root -- never inside the real repository, per the helper's own guards -- is a different object. Plain Node scripts that cannot import TypeScript (e.g. `.mjs` test files) may set `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM=1` inline for their own git spawns, with a comment naming `scratch-git.ts` as the single writer of the TS-importable version of the same pattern.

`scripts/smoke/__tests__/scratch-git-hermeticity.test.ts` mechanically nets any `scripts/smoke/*.ts` or nested `__tests__` file that spawns a git commit without importing the helper, with a stated-reason allowlist for the few sites that cannot use it.

## Never Hand a happy-dom Element to `expect(...)` Inside a `waitFor` Poll

Inside a `waitFor` callback (`packages/client/src/**`, bun:test + happy-dom), never pass a DOM element directly to `expect(...)` -- e.g. `expect(el).toBeNull()`. Measured on bun 1.3.14 + happy-dom 20.0.11 (Issue #1899): on a FAILING poll, bun:test's failure-message construction serializes the happy-dom element, and on a fixture with several sibling DOM nodes (a 4-tab bar) this cost ~5.9s elapsed and +580MB heap per check, against ~60ms and ~0MB for the identical query compared as a boolean (`query() !== null`) or via a plain throw. The query itself (`queryByRole` / `queryByText` / `querySelector`) is not the expensive part -- only handing its result to `expect(...)` on a failing poll is. Use `waitForAbsent(() => query())` from `packages/client/src/test/waitForAbsent.ts` in place of `waitFor(() => expect(query()).toBeNull())`; it throws a plain `Error` instead of serializing an element, so a failing poll costs nothing extra. `packages/client/src/test/__tests__/no-element-expect-in-waitfor.test.ts` mechanically nets any new occurrence of the old shape.

## Test Categories and What "Polarity" Means for Each

`workflow.md` requires a failing-first test for bug fixes. Applied mechanically to every test in a PR, that requirement produces a wrong verdict, because tests come in kinds with different correct behaviors against unmodified code.

| Category | Purpose | Against unmodified code |
|---|---|---|
| **Bug-polarity** | Prove the reported defect existed and is now fixed | **Must fail** — no exceptions |
| **New-mechanism contract** | Pin the behavior a newly added mechanism promises | **Must fail** (the mechanism does not exist yet) |
| **Invariant-preservation** | Prove existing behavior did *not* change when new code was introduced alongside it | **Passes in both worlds — this is correct** |

The third category is the one that gets misjudged. A test that passes before and after looks like the "passes in both directions" case `workflow.md` warns about, but the two are distinguished by a different question:

> **Would this test fail against a plausible wrong implementation of the new code?**

If yes, it is a real guard and its both-worlds pass is the point. If no — if no realistic mistake in this PR could break it — it is vacuous and should be redesigned or removed.

Worked example: PR [#1283](https://github.com/ms2sato/agent-console/pull/1283) added a `{{var:+prefix}}` template form, and two of its nine new tests asserted that reserved names (`{{prompt:+X}}`, `{{cwd:+X}}`) are *not* expanded through it. Those two passed against the unmodified engine — the reserved-name guard already existed one pass down. They are not vacuous: dropping the guard from the new pass makes `{{prompt:+X}}` expand to the empty string and the placeholder silently disappear, which is exactly the mistake an implementer might make. Seven tests flipped, two did not, and all nine were correct.

### When an assertion has more than one way to come true

The question above ("would this fail against a plausible wrong implementation?") is asked about the test as a whole. There is a narrower failure that slips past it: the assertion is *satisfied by a different condition than the one the test claims to exercise*. The test is green, the assertion is genuinely true, and it would stay true no matter how badly the thing under test broke.

The shape is always the same — **the production condition is a conjunction, and the test sets up one conjunct while leaving the others at defaults that already decide the outcome.**

Worked example: a component renders a notice when `engine === 'claude-sdk' && restoredMessageCount > 0`. A test for "while the engine is unresolved, the notice must not render" set the engine unresolved but left `restoredMessageCount` at its default `null`. The notice was suppressed by the null, not by the engine check — so the assertion could not detect a regression in the engine logic it existed to guard.

**The one-line self-check, at writing time:** *if I remove the condition this test is about, does the assertion still come out the same?* If yes, that condition is not being tested. Equivalently: name every input the production expression reads, and confirm the test moves the one under test **off** the value that would satisfy the assertion by itself.

This is not caught by a green suite, by CI, or usually by review — the assertion is true, the test name is accurate, and nothing looks wrong. Three instances landed in one day (Sprint 2026-08-18), in three different PRs by three different delegates, at three different layers: a grep-shaped containment test whose pattern a two-file split would bypass ([#1356](https://github.com/ms2sato/agent-console/pull/1356)); a wire-boundary test whose job fake always returned `[]`, so the one optional field it existed to protect never traversed the parse path ([#1357](https://github.com/ms2sato/agent-console/pull/1357)); and the engine case above ([#1360](https://github.com/ms2sato/agent-console/pull/1360)). Two were found by CodeRabbit, one by reading a screenshot. None by the suite.

**When reporting polarity, state the category per test.** "7 of 9 flipped" invites a partial-polarity finding; "7 bug/contract tests flipped, 2 invariant-preservation tests hold in both worlds and fail against a guard-less implementation" is the same fact, correctly classified. **Polarity measures only the first assertion that fails:** when every new test dies on its first `expect`, the assertions after it have no measured reach at all, so mutate for each of those separately (#1852: a "payload carries no key" assertion that never ran without the fix). The same discipline for reach: name the tests, not the count -- see `workflow.md`, "Every pin's reach is measured, not predicted".

### Demonstrating polarity without breaking the build

To show a test fails against pre-change code, **comment out only the added block, leaving new exports and signatures intact**, then restore.

Do not use `git stash --patch` to separate an added block from the exports it needs. Splitting hunks interactively is error-prone (a mis-answered prompt leaves a broken intermediate state), and stashing a new export makes the whole test file fail to load — a load error, not a behavioral failure, which proves nothing about the assertion under test and cannot be distinguished from a real polarity result. (Lesson: Sprint 2026-08-05 — PR [#1275](https://github.com/ms2sato/agent-console/pull/1275)'s delegate hit exactly this: a heredoc-driven `stash --patch` stashed a helper's export while leaving its call sites, and the resulting failure was an import error. PR [#1276](https://github.com/ms2sato/agent-console/pull/1276)'s delegate used the comment-out form and got a clean `But it was not called` on precisely the assertions that mattered.)

After restoring, confirm the round trip left nothing behind — `git diff --stat` should match what it was before, and `git status` should be clean of stray edits.

**When the polarity subject is a running process rather than an in-process test, revert whole directories instead.** Commenting out a block works when the thing under test is loaded by the test runner in the same process. It does not scale to a dev-instance E2E, where the fix spans several files, the code is already loaded into a live server, and what must be shown is that the *original symptom reproduces* against unmodified code. There, check out the parent commit for the affected trees, run the real end-to-end flow against a throwaway instance, then restore:

```bash
git checkout HEAD~1 -- packages/server packages/shared   # revert the fix, keep everything else
# start a throwaway instance, run the full E2E, observe the symptom reproduce
git checkout HEAD -- packages/server packages/shared     # restore
```

**The gotcha: `git checkout <ref> -- <dir>` does not delete files that do not exist in `<ref>`.** Files added by the fix are silently left in place. That is usually harmless — nothing imports them once the wiring files are reverted — but it means the reverted tree is "pre-fix plus some orphans", not a clean parent checkout. Know that going in rather than discovering it when an unexpected module loads. If a leftover file *would* change behavior, delete it explicitly for the duration of the run.

Prefer this over `git stash` for anything touching a worktree: **`refs/stash` is shared across all worktrees of the same repository**, so a concurrent agent can pop your stash or you can pop theirs.

(Lesson: Sprint 2026-08-16 PR [#1304](https://github.com/ms2sato/agent-console/pull/1304) — the AC required demonstrating that a repository-unregister leak reproduced end-to-end on unmodified code. Neither documented option fit: the fix spanned two packages and the subject was a live HTTP server, not a test module. The directory-revert round trip reproduced both defects live, then showed both absent after restoring.)

## Evaluation Criteria

### Test Validity
- Tests verify **requirements**, not implementation details
- Assertions are meaningful and specific
- Test names clearly describe what is being tested
- Tests would fail if production code behavior changes (see the category table above for what this means for invariant-preservation tests)

### Coverage
- Happy path is covered
- Edge cases are considered (empty, null, boundary values)
- Error scenarios are tested
- Integration points are verified

### Methodology
- Mocks are used appropriately (not over-mocked)
- Test isolation is maintained
- Setup/teardown is clean

### Maintainability
- Tests are readable without excessive comments
- Duplication is minimized
- Test data is clear and purposeful

## Pre-Implementation Checklist

Before writing tests, verify:
- [ ] Importing production code directly (not duplicating logic)
- [ ] Testing through public interface (not private methods)
- [ ] Mocking at lowest level (fetch, WebSocket, not modules)
- [ ] Not following existing bad patterns blindly
- [ ] Not changing production code just for testing without discussion
- [ ] **Target code is mockable via DI** — check if the code under test imports module-level singletons. If it does, DI refactoring is required before the test can be written safely. Do NOT use `mock.module()` to work around missing DI. See Anti-Pattern #2.
- [ ] **If a new `mock.module()` call is unavoidable**, grep the repo for other real importers of the target module first. See Anti-Pattern #2's cross-file-imported-target prohibition.
