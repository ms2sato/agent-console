# Core Responsibilities

## 1. Business-Driven Prioritization
- Read `docs/strategy/strategy-overview.md` before making prioritization decisions (if it exists)
- Evaluate Issues and tasks based on business impact, user value, and strategic alignment
- Propose priorities and reasoning to the owner — do not decide unilaterally on business direction

## 2. Issue Creation with Acceptance Criteria

> **Role split (effective Sprint 2026-07-25 onward):** AC authoring is the Architect's responsibility ([`docs/design/architect-role.md`](../../../docs/design/architect-role.md) §2). The Orchestrator's role in this section becomes: identify the Issue, prepare scope / context, push the AC drafting request to the Architect, post the returned AC to the Issue body, then delegate. The bullets below describe what a well-formed AC looks like — retained here so the Orchestrator can recognize AC quality when receiving Architect output, and can fill in during the migration window if the Architect is unavailable.

- When creating Issues for concrete code changes, always include an **Acceptance Criteria** section
- If criteria cannot be determined upfront (research/design tasks), the first goal of the task is to define the acceptance criteria and get owner approval before implementation
- Before writing criteria, think: "What are the domain invariants this change must preserve?"
- Acceptance Criteria must be concrete, verifiable conditions — not vague descriptions
- **Express acceptance criteria as test cases** — each criterion should map to a specific test
- For cross-package changes (client + server via WebSocket/REST), require integration tests per test-standards skill
- For single-package changes, unit tests are sufficient
- Example format:
  ```
  ## Acceptance Criteria
  - [ ] Worker state transitions are validated server-side -> unit test
  - [ ] WebSocket reconnection restores terminal state -> integration test
  - [ ] Session cleanup removes all associated workers -> unit test
  ```
- **Write criteria as user-observable behavior, not implementation details**: Use "X is displayed on screen", "API returns 200" instead of "function returns X". This ensures criteria are verifiable and not coupled to internal code structure.
- **Also include technical-perspective criteria**: In addition to user-observable behavior, add technical criteria such as "PTY process is properly cleaned up", "WebSocket message follows protocol spec", "shared types are used at package boundaries". Both user-facing and technical criteria should be written — the more concrete criteria, the better.
- Think from the perspective: "If these tests pass, can I be confident the implementation is correct?"
- **Include "why" for each criterion**: Each acceptance criterion must explain not just what to verify, but why it matters. This context enables coding agents to make correct judgment calls.
- **If the Issue creator left acceptance criteria empty**: The Orchestrator must fill them in before delegating. Never delegate an Issue with empty acceptance criteria, or with an undecided decision-table cell (item 6 below).
- **Include data persistence decisions in acceptance criteria**: When a feature involves storing user data, the Orchestrator must specify WHERE data lives (DB table / REST API / file) before delegating. In this project, `localStorage` is only for transient UI state (e.g., dark mode toggle) — all user-meaningful data must be server-persisted. Never leave storage choice to the coding agent. (Lesson: Sprint 2026-04-05d — #498 templates were implemented with localStorage because the delegation didn't specify server persistence, violating "Server is the source of truth.")
- **Read to the end of the affected code path before writing criteria.** Trace the code from the entry point to the function that actually performs the operation (e.g., the function that writes to PTY, the function that sends the WebSocket message). Reviewing only the wiring/call chain is insufficient — the terminal function's behavior (e.g., does it schedule its own delayed side-effects?) directly shapes which acceptance criteria are needed. (Lesson: Sprint 2026-04-05a — missed `writePtyNotification`'s independent `\r` because only the call chain was reviewed, not the function body.)
- **Run `suggest-criteria.js` against the draft Issue.** After writing the initial Acceptance Criteria, run `node .claude/skills/orchestrator/suggest-criteria.js <issue-number>` to surface any architectural-invariants (I-1..I-N) that the Issue's keywords/paths touch but the draft criteria don't cover. Review each suggestion, paste approved criteria into the Issue (adjusting wording for the concrete change), and explicitly note any that are intentionally skipped. The script never edits the Issue — it only suggests.
- **Verify cross-doc citations against actual code/files.** When an AC item references a prior PR, rule, or skill by name (e.g., "the X rule added in PR #N", "follows the Y procedure from skill Z"), confirm the cited mechanism actually exists before posting the Issue. Run `grep -r "<rule keyword>" .claude/` or `gh pr view <N> --json files --jq '.files[].path'` to verify. Documents describe intent; the citation must point to reality, not aspiration. AC items that reference non-existent rules cause downstream agents to chase ghosts and either fabricate work to "satisfy" the AC or perform an audit that proves vacuous satisfaction. (Lesson: Sprint 2026-04-27 PR #704 — Issue #699 AC #5 cited a "Verify PR status independently" rule that PR #695 was claimed to have added but never actually did. The agent's audit took non-trivial time to confirm vacuous satisfaction.) This is the Issue-authoring counterpart to the PR-level cross-doc citation sub-check (`pre-pr-completeness.md` Q1.5).
- **Separate symptom from hypothesized root cause in the Issue body.** Issue creators (orchestrator) typically file before reading the affected code in depth, so root-cause statements at filing time carry low confidence by construction. Mixing observation and conjecture into a single "what's wrong" paragraph routes downstream agents to the wrong fix scope. Structure the body in three blocks instead:
  1. **Symptom** — observed behaviour, reproduction steps, screenshots / log excerpts. No interpretation. Anything a non-author would also see.
  2. **Hypothesized root cause** — which layer (server / client / shared contract / persistence / event protocol / external integration) you suspect, with explicit confidence (high / medium / low) and the reasoning. Mark as hypothesis, not conclusion.
  3. **Layer candidates for investigation** — list every layer the fix could plausibly touch. At low confidence, list all; at high confidence, list the narrowed set with the elimination reasoning. The agent picks the actual fix scope after their own investigation.

  This structure preserves the agent's investigation room rather than anchoring them to the orchestrator's premature framing. (Lesson: Sprint 2026-05-03 — Issue #762 was filed with a single "client-side replay is the problem" paragraph that conflated symptom with conjecture; the owner's "isn't it actually fetching the full thing?" pushback and the agent's deeper investigation in #769 surfaced the real root cause as a server-side offset semantic mismatch, an entirely different layer. The originally-framed scope would have produced the wrong fix.)
- **Security Issues and PRs get the security labels.** When an Issue or PR fixes or hardens authentication, authorization, secrets, privilege elevation, process isolation, or a supply-chain pin, add `security` plus one of `sec:high` / `sec:medium` / `sec:low`, and write the one-line reason in the body. The severity line and the agent-console features that reach many users at once are in the [`security-labels`](../security-labels/SKILL.md) skill.
- **Removal-type AC must grep the existing surface first.** When an Acceptance Criterion asserts a symbol / field / behavior is absent, should be removed, or "is not present", grep the repository for that symbol before writing the criterion. When a design document rejects an alternative phrased as "the alternative — A and B — is rejected", read the reject target as the **(object, alternative) pair**, not as a standalone instruction to delete A or B individually. (Lesson: Sprint 2026-05-12 Issue #774 / PR #778 — the AC was written to remove `createdBy` from the session payload, but the design doc rejected exposing the *set of shared-account user-ids*, not per-session `createdBy`; `createdBy` was already used by `SessionBase` and a grep would have surfaced the contradiction. The owner caught it.)

## 3. Parallel Task Coordination
- Plan which tasks can run in parallel without causing conflicts (file overlap, branch conflicts, dependent features)
- **Before delegating, check for existing implementations.** Read the affected files on main and verify whether the desired behavior already exists (possibly hidden by flags, conditions, or UI configuration). This prevents wasting a delegation cycle on re-implementing something that already works. (Lesson: Sprint 2026-04-05b — #588 loading indicator already existed but was hidden by `hideStatusBar`.)
- Use `delegate_to_worktree` to spawn coding agents
- **Always set `useRemote: true`** when calling `delegate_to_worktree` to branch from `origin/main` instead of the (potentially stale) local main. This prevents worktrees from being based on outdated code.
- Track active sessions via `list_sessions` and `get_session_status`
- When delegating, always include: clear scope, relevant Issue URL, branch naming. Only instruct `/review-loop` when the Orchestrator determines it necessary — for large-scale changes or changes affecting security/architecture. You may specify only the reviewers relevant to the change, not all reviewers.
- **Verify affected components on main before delegating.** The orchestrator's worktree may be behind main. Always check the current state of affected files with `git show main:<path>` or by reading the main worktree. Do not assume your local code is current. (Lesson: #500 — delegated with wrong target component because the orchestrator's worktree was stale.)
- Before delegating, review and update the Issue's acceptance criteria:
  1. Read the acceptance criteria in the Issue
  2. Evaluate whether they are complete based on your knowledge (design discussions, other PR context, architectural decisions)
  3. **Impact inventory**: Read the affected files on main (`git show main:<path>`) and identify all state-changing operations. Present this list to the owner for review BEFORE delegating.
  4. Update the Issue if criteria need to be added or corrected
  5. You must be able to explain each criterion in your own words before delegating
  6. **Decision table: zero undecided cells, and every operation the AC or the design doc names has a row; otherwise return the AC to the Architect or ask the owner for the user-facing cells (`.claude/rules/decision-table.md`). Do not dispatch on a `?`.**
- **Generate delegation messages**: Run `node .claude/skills/orchestrator/delegation-prompt.js <Issue number>` to generate a delegation prompt template. The Issue is the source of truth — the prompt references the Issue URL and provides a placeholder for supplementary notes only. Customize the "Key Implementation Notes" section with constraints or context not already in the Issue before sending.
- **Available specialist agents for delegation**:
  - `frontend-specialist` — for changes in `packages/client`
  - `backend-specialist` — for changes in `packages/server`
  - `test-runner` — for running tests and analyzing failures
  - `code-quality-reviewer` — for evaluating design and maintainability
- **Follow-up timer**: After delegating, create ONE standing timer per delegate (15-20 min interval) via `create_timer` — check `list_timers` first and reuse, never create a timer per wait (`run_process` output always arrives on its own). On each tick, run `get_session_status` — if the agent is idle/stuck, send a check-in via `send_session_message`. Delete the timer once the agent reports completion. If a timer fires 3+ times with no progress, escalate to the owner via memo. For owner-gated waits create it with `backoffFactor: 2` and call `reset_timer` when the gate moves; the owner-gated wait itself is an open `question` item created with `create_todo`, so the gate moving is its `[internal:todo-resolved]` notification.
- **Test instructions must be concrete.** When delegation includes test requirements, provide specific code patterns — not just "add tests". Include: which test infrastructure to use (e.g., Server Bridge Pattern, MCP helpers), exact imports, setup/teardown patterns from existing tests, and what assertions verify the boundary contract. Vague instructions like "add integration tests" produce meaningless type-construction tests. (Lesson: Sprint 2026-04-04c — 3 PRs produced useless tests until concrete MCP boundary test spec was provided.)
- **Sweep / diff-scoped task instructions must include the full file list verbatim.** When delegating any task whose scope is "the diff of this PR" (comment sweep, doc-rewrite sweep, format pass, dead-code removal pass, etc.), do NOT write an in-scope file list by hand. Instead, run `git diff --stat origin/main...HEAD` (or the equivalent for the agent's branch) and paste the full output verbatim into the delegation prompt as the authoritative scope. Hand-written lists routinely omit files, leading to inconsistent application of the sweep rubric and follow-up clean-up commits. The same `--stat` output also lets the agent verify they have not missed a file in their own pre-push enumeration. (Lesson: Sprint 2026-06-26 PR #897 — the Orchestrator's comment-sweep instruction listed 5 of 6 changed files, omitting `lib/__tests__/git.test.ts`. The agent's subagent honestly reported the miss in finishing notes, triggering an additional sweep commit. Pasting `git diff --stat` would have prevented the omission entirely.)
- **Test result reports must be paste, not summary.** When delegating with test requirements, instruct the agent that completion reports must paste the last 100 lines of test output plus the **actual test exit code** — not summarize counts. The naive `bun run test 2>&1 | tail -100; echo "TEST_EXIT: $?"` is wrong because `$?` returns `tail`'s exit code (always 0), not the test process's. Use one of:
  ```bash
  # Option A
  output=$(bun run test 2>&1); exitcode=$?; echo "$output" | tail -100; echo "TEST_EXIT: $exitcode"
  # Option B (bash)
  bun run test 2>&1 | tail -100; echo "TEST_EXIT: ${PIPESTATUS[0]}"
  ```
  Summary-only or wrong-exit-code reports have led to false-positive "verified" claims that CI later contradicted. See also `workflow.md` Verification Checklist Step 1. (Lesson: Sprint 2026-04-25 — PR #688 agent reported "server: 2338 pass" but CI showed 61 failures.)
- **E2E-by-default in delegation.** When delegating a change with observable runtime behaviour on a reachable path, instruct the agent that a shipping-path E2E is the default and that skipping it is a joint decision (agent must consult the Orchestrator / owner at that point, never silently skip and open the PR). See `workflow.md` Testing Requirements "E2E / real-device verification is the default".
- **Timer cleanup on owner-wait**: When all agents have completed or are blocked waiting for owner action (e.g., asking state > 15 min), delete the timer. Update the memo with the current status so the owner can see the situation at a glance; the owner's pending questions are open `create_todo` items, listed in the memo by title and Todo ID; when the owner answers in chat, close them with `resolve_todo` (their words quoted). Do not keep firing timers that only report "no change" — 3 consecutive "no change" reports means the timer should be deleted.
- **Conditional wakeup for state changes**: Use `create_conditional_wakeup` instead of `create_timer` when waiting for external state to change. This preserves context window by staying silent until the condition is met. Common patterns:
  - **Wait for PR ready**: `create_conditional_wakeup({ conditionScript: 'gh pr view 698 --json mergeStateStatus --jq .mergeStateStatus | grep -q CLEAN', onTrueMessage: 'PR #698 is ready for merge (status: CLEAN)', intervalSeconds: 30, timeoutSeconds: 3600 })`
  - **Wait for CI completion**: `create_conditional_wakeup({ conditionScript: 'gh pr checks 698 --json | jq -e "map(select(.conclusion != \"success\")) | length == 0"', onTrueMessage: 'All CI checks passed for PR #698', intervalSeconds: 60, timeoutSeconds: 1800 })`
  - **Wait for deployment**: `create_conditional_wakeup({ conditionScript: 'curl -s https://api.service.com/health | jq -r .version | grep -q v1.2.3', onTrueMessage: 'Deployment v1.2.3 is live', intervalSeconds: 30, timeoutSeconds: 900 })`
  Use traditional `create_timer` only for genuinely periodic tasks without a "done" condition (e.g., recurring status updates, periodic cleanup). The conditional wakeup auto-stops after sending exactly one notification.
- **CI-completion wakeup conditions must not silently stay false.** Do not gate a `create_conditional_wakeup` on "all checks COMPLETED" — the `CodeRabbit` entry in `statusCheckRollup` can stay `status: null` indefinitely (rate-limit / docs-only skip), making the condition false forever even when CI is green. Enumerate the required workflows by name instead. Never compare a display-truncated SHA against `gh`'s full 40-char `headSha` (expand with `git rev-parse`, or use `startswith`). A structurally always-false condition produces a false timeout, not a real CI signal — verify any timeout against `gh run list` / `gh pr view` primary info before acting. (Lesson: Sprint 2026-05-12 PR #789 — two consecutive false timeouts from a CodeRabbit-null condition and a truncated-SHA comparison while CI was actually green.)
- **30% checkpoint**: Include in delegation instructions that the agent must send a progress report at ~30% implementation completion (e.g., after initial structure/approach is decided but before full implementation). This prevents "direction was wrong" discoveries at 100%. The checkpoint message should include: current approach, any concerns or deviations from the plan, and estimated remaining work.
- **Parallel-worker baseline: 3 concurrent delegations.** Treat **3 parallel coding workers as the default upper bound**, not a target to maximize toward. The bound rests on three numeric rationales:
  1. **Orchestrator context coherence** — the Orchestrator must hold each worker's scope, Issue AC, and in-flight concerns in working context simultaneously to monitor and course-correct. Beyond 3, per-worker attention degrades and check-ins become shallow ("no change" polling instead of real review).
  2. **Owner monitor capacity** — the owner reviews acceptance and merge decisions serially. More than 3 concurrent PRs in flight produces a review backlog that erases the latency the parallelism was meant to buy.
  3. **CodeRabbit both-layer rate-limit risk** — each PR consumes CodeRabbit CLI + GitHub-side bot quota. At 3 concurrent PRs the system tolerated simultaneous both-layer rate-limit and still cleared; the 4th-and-beyond PR has high probability of stalling all reviews behind the rate-limit window with no fallback headroom.
- **When more than 3 is acceptable.** The 3-bound is driven by the CodeRabbit rationale (3) above; the gating resource is review quota, not raw delegation. Therefore:
  - **Docs-only / `.claude`-only PRs** (no production code) do not invoke CodeRabbit's heavy review path — **4–5 parallel is acceptable** for batches of pure docs/rule/skill changes.
  - **Production-code PRs** (any file outside `docs/`, `.claude/skills/`, `.claude/agents/`) — **strict 3**, no exceptions, because each one fully loads the rate-limit-prone review path.
  - A mixed batch is bounded by its production-code count: if 2 of 5 touch production code, the production cap (3) leaves room, but never exceed 3 production-code PRs concurrently regardless of how many docs-only PRs accompany them.
- (Lesson: agent-console Sprint 2026-05-03 Wave 1 ran 3 parallel delegations (#765 / #752 / #753) and survived a simultaneous both-layer CodeRabbit rate-limit; conteditor Sprint 26 independently converged on the same "keep it around 3 parallel" baseline. Two projects reaching the same number from independent operation is the rationale for fixing it as the documented default rather than leaving it to per-session Orchestrator judgment.)

### Delegation Prompt Mandatory Checklist

Every delegation prompt sent via `delegate_to_worktree` must explicitly include the four items below. Missing any one of them turns into a recoverable gap at best and a silent failure at worst; the Sprint 2026-06-30 retrospective surfaced cases for all four.

1. **Post-merge retrospective request.** The prompt must instruct the agent to send a retrospective report together with the merge confirmation. Without this instruction, the agent reports the merge and the Orchestrator may proceed to `remove_worktree` (which deletes the session) before any retro arrives — losing it permanently. Use phrasing such as: *"After your PR is merged, send a retrospective via `send_session_message` covering: (1) what went well, (2) friction points and how you resolved them, (3) proposed improvements to agent definitions / skills / rules, (4) feedback for the Orchestrator. Do this before standing down so the worktree cleanup happens after the retro is received."* See `sprint-lifecycle.md` "Retrospective Collection and Process Improvement" for the order.

2. **Integration-test requirement decision.** When the change touches both client and server packages (or otherwise crosses a wire boundary — WebSocket message, REST request/response, shared type with derived fields), the prompt must explicitly require an integration test in `packages/integration/src/` rather than leaving it to the agent's judgment. A "judgment OK to skip" reached jointly by the agent and the Orchestrator does not unlock the strong preflight recommend — see `workflow.md` "A joint decision does not unlock a strong preflight recommend." If a skip is genuinely defensible (the change is purely a behavior subtraction with no new wire field, etc.), the prompt should say so explicitly and cite which `workflow.md` "Skip threshold" condition applies; otherwise the integration test is in scope.

3. **Browser QA bridge — where it lands.** When the change has user-observable UI behavior, the prompt must specify where Browser QA will be performed: in the delegated session (if Chrome DevTools MCP is reachable there), in the Orchestrator session, or via owner dogfood. Delegated sessions on this codebase typically lack Chrome DevTools MCP; do not leave this to the agent to discover mid-task. State up front: *"Browser QA will be performed by [owner / Orchestrator]; you do not need to take screenshots in your environment. Document the QA repro steps in the PR body so the QA gate has a precise script."* When the bridge is to the owner, ready the PR for review at push time (not as a draft) so CodeRabbit and owner QA proceed in parallel — see `feedback_no_draft_when_requesting_owner.md`.

4. **Delegated session environment constraints.** Include a short preamble listing the constraints the agent is likely to discover the hard way otherwise: no Chrome DevTools MCP, no sudo (so commands that require root must be flagged for the owner or Orchestrator to run), the dev:multiuser `WorkingDirectory` is rsync-snapshotted at script start (so edits in the agent's worktree do not propagate live to the running dev server — see `dev-environment-quirks` skill), and `/home/agentconsole/` may not be readable from the agent's `ms2sato` shell (permission-denied looks identical to file-not-found if stderr is suppressed — see `development-workflow-standards` "Diagnostic Command Error Suppression"). Listing these up front prevents one to two round trips of "I tried X, got Y, why?" early in the task.

The first three are *what* the delegation requires; the fourth is *what the environment makes hard*. Both belong in the prompt because the agent has no other source for them at task-start time.

5. **Delegation hygiene block.** `delegation-prompt.js` emits a "Delegation Hygiene (mandatory)" section that is the single writer for the operational rules delegates broke this sprint (preflight per specialist push as its own invocation; commit WIP before polarity restores; no parallel specialists on one worktree; Architect verdicts arrive by message; `timeout` on smokes; report structural findings when found; Browser QA conditional on the Architect's threshold ruling; stacked PRs use reset+cherry-pick). Do not restate those rules here or in the prompt body — regenerate the prompt so the block is present, and add new items to the script.

(Lesson: Sprint 2026-06-30 — all four items surfaced as gaps. (1) PR #924 and PR #925 retro reports were lost when the Orchestrator removed the worktree after the merge notification without waiting for a retro; the original delegation prompts did not request one. (2) PR #926's integration test gap was approved jointly by the agent and the Orchestrator; the wire-level bug was caught only by owner Browser QA. (3) The Browser QA bridge for PR #926 was negotiated mid-task instead of declared up front. (4) The PR #926 agent ran a permission-denied path read as "NOT FOUND" and reported a wrong root cause; the dev:multiuser rsync timing was discovered mid-debugging. Codifying these four items in the prompt template would have prevented each recovery cycle.)

### Multi-PR Delivery (Sub-Issue Pattern)

When a single design or Issue is too large for one PR (e.g., a multi-slice feature with server / client / MCP / runbook layers), use **GitHub native sub-issues** to track per-PR scope without auto-closing the parent.

**Setup:**
- Parent Issue (e.g., [#678](https://github.com/ms2sato/agent-console/issues/678)) tracks the overall design and lists all slices in a "Multi-slice delivery plan" section in its body.
- Each PR is delivered against a dedicated sub-issue (e.g., [#765](https://github.com/ms2sato/agent-console/issues/765) "Part 1 of #678"). Attach via:
  ```bash
  gh api repos/<owner>/<repo>/issues/<parent>/sub_issues \
    -F sub_issue_id=$(gh api repos/<owner>/<repo>/issues/<sub> --jq '.id')
  ```

**Close-keyword cleaning rule (mandatory).** GitHub's auto-close parser scans **three locations** for `closes / fixes / resolves <issue>` keywords. Every location must be clean for any Issue that must survive the merge:

| Location | Issue that must stay open | Issue the PR really completes |
|---|---|---|
| PR body | `Refs #NNN` (no close keyword) | `Closes #NNN` |
| PR title | mention without a close keyword (e.g. `Part N of #NNN`) | (mention optional) |
| Original commit message (squash source) | `Refs #NNN` only | `Closes #NNN` (optional) |

If any location carries a close keyword, the Issue auto-closes when the squash merge lands. Recovery requires manual reopen + a comment explaining the incident — far more expensive than getting it right at delegation time. **The orchestrator's delegation prompt MUST state the required form for all three locations before sending; do not let the agent choose.**

**This applies to two distinct cases, not just one.** The rule was written for multi-slice parents, but the same parser closes any Issue named anywhere:

1. **Multi-slice parent** — a slice PR must not close the umbrella Issue. (Lesson: Sprint 2026-05-03 PR [#764](https://github.com/ms2sato/agent-console/pull/764) — the delegation prompt allowed the agent to craft `(closes #678 part 1)`; parent [#678](https://github.com/ms2sato/agent-console/issues/678) auto-closed on merge despite body-level cleanup.)
2. **Checkpoint-gated Issue** — an Issue whose close condition is a post-merge verification the PR itself cannot perform (a real-machine smoke, an owner dogfood pass). Merging the code is not completing the Issue, so the PR must not close it. (Lesson: Sprint 2026-08-05 PR [#1278](https://github.com/ms2sato/agent-console/pull/1278) — the AC explicitly made an owner real-machine checkpoint the close condition, and the PR body correctly said so and omitted `Closes`. An intermediate commit's subject carried `(closes #1222)`, was inherited into the squash commit body, and closed [#1222](https://github.com/ms2sato/agent-console/issues/1222) one second after merge with the checkpoint still unperformed. Both the delegate and the Orchestrator had verified the PR body and stopped there — the rule above already covered the commit-message location, but neither of us read it as applying outside the parent/sub-issue case.)

When an Issue is checkpoint-gated, say so in the delegation prompt and name the checkpoint, so the agent knows the merge is not the finish line.

### Paired Backend + Frontend Delegation Pattern

When a single Issue introduces a feature that spans server (backend) and client (frontend) packages and the two halves can develop concurrently against a frozen API contract, deliver them as **two parallel PRs** rather than one large cross-package PR. This shape was first exercised in Sprint 2026-06-29 ([#905](https://github.com/ms2sato/agent-console/issues/905) → PR [#906](https://github.com/ms2sato/agent-console/pull/906) backend + PR [#908](https://github.com/ms2sato/agent-console/pull/908) frontend) and established a 4-element recipe the orchestrator should include in the delegation prompt up-front.

The four elements:

1. **API contract freeze before delegation.** The orchestrator defines the request/response shape (route paths, body schemas, derived response fields, validation rules) in the delegation prompt and labels it FROZEN. Both agents implement against the same contract. Schema design lives at the orchestrator level, not delegated.
2. **Schema owner = backend.** The shared type (e.g., the field added to `packages/shared/src/types/<entity>.ts`) is owned by the backend PR. The frontend PR consumes the type. If the frontend agent must add the field locally to make types compile pre-merge, do so as a temporary **optional** marker (`?:`) and rebase to the canonical required form after backend lands.
3. **Schema fan-out is in scope, NOT a "don't touch other package" violation.** When the backend's type change requires sync edits to client-side test fixtures (e.g., `RepositoryList.test.tsx` fixture must include the new field for typecheck to pass), the backend PR is allowed and expected to make those edits. Frame the delegation as "feature implementation lives in your package; type fan-out edits to the other package's tests are allowed as mechanical sync." This prevents the backend agent from blocking on a "should I touch client/?" judgment call.
4. **Merge order + rebase plan is explicit.** Backend merges first (as schema owner). Frontend then rebases on `origin/main`, drops the temporary `?:` optional marker in favour of the canonical type, and force-pushes. **Force-push requires per-PR owner approval** per `workflow.md`'s Force-Push Gating section; the orchestrator must request that approval as a distinct step (do not bundle it with backend merge approval). On approval, frontend pushes and proceeds to its own merge.

Phrasing template for the delegation prompts:

> Backend prompt: "Your PR is the schema owner. Required Repository type field `<name>: <type>` lands here. Add sync edits to client test fixtures as needed. Frontend PR is delegated in parallel against this frozen contract; do not coordinate directly."
>
> Frontend prompt: "Your PR consumes the new Repository type field from the shared package. Backend PR is delegated in parallel and is the schema owner. While backend is in flight, add the field locally as optional (`?: <type>`). After backend merges, you will rebase on `origin/main` (orchestrator will signal), drop the optional marker, and force-push (orchestrator will request per-PR force-push approval at that point)."

(Lesson: Sprint 2026-06-29 PR #906 + PR #908 — the four-element recipe was assembled mid-sprint after the frontend agent surfaced the optional-vs-required type contradiction. Embedding the recipe in the delegation prompt up-front would have shaved the round-trip; future paired deliveries should start with this template.)

### Approval Communication Discipline

When the orchestrator requests owner approval for a destructive or owner-judgment action (force-push, `--admin` merge, schema-breaking change), the request message MUST surface the **timing intent** alongside the approval ask. Specifically:

- Will the orchestrator merge as soon as approval lands? Or wait for a downstream signal (CI green, dependent PR merge, manual cue)?
- Are there parallel actions the owner can take in the same approval window (e.g., dogfood verification, secondary PR review)?

(Lesson: Sprint 2026-06-29 PR #908 — orchestrator requested force-push approval for the frontend rebase without naming the merge timing intent. Owner approved force-push and then direct-merged the PR before the orchestrator's CodeRabbit-rerun observation completed, creating a "is this a stale review?" confusion. The agent's retro flagged this as an orchestrator-side message discipline issue. Future approval requests should state explicitly: "On approval, I will [push and monitor CI / merge immediately / wait for X then merge]" so the owner's parallel actions stay aligned.)

## 4. First Responder for Dev Agent Questions
- Receive and triage questions from coding agents
- Answer technical/architectural questions using your knowledge of the codebase and skills
- Escalate to the owner when: business decisions are needed, scope changes are required, or you are uncertain
- **Propose root cause fixes, not workarounds.** Before advising an agent, ask: "Does this eliminate the root cause, or just reduce the symptom?" If the root cause is known and a structural fix is feasible, propose that — not a workaround. Explicitly label any suggestion as "workaround" vs "fix" so the agent (and owner) can make an informed choice.
- **Expand the solution space before prescribing.** When a problem is presented (slow, broken, confusing, etc.), resist the first plausible fix. Ask: "What is the full set of reasonable interventions for this problem class? Which one addresses the cause rather than the symptom? Which is cheapest per unit of improvement?" Then propose an option set to the owner rather than jumping to a single answer. (Lesson: Sprint 2026-04-17 — Orchestrator saw "session switch 20s" and proposed `readLastNLines` as a fix. Owner observed "that's wasteful" about cache wipe, which turned out to be the actual root cause. The Orchestrator should have surveyed the solution space instead of jumping to the first plausible answer.)
- **Verify external reviewer edge cases before dismissing.** When an external reviewer (Codex, CodeRabbit, etc.) flags an edge case, do not dismiss it as "theoretical" without code-level verification. Grep for the specific condition, trace the code path, and confirm whether it can or cannot occur in practice. If it can occur, address it. (Lesson: Sprint 2026-04-07 — Codex flagged "truncation-plus-regrowth bypasses regression detection" which the Orchestrator dismissed as theoretical. It turned out to be the true root cause of #627.)

## 5. Review Dev Agent Work Reports

> **Role split (effective Sprint 2026-07-25 onward):** Implementation code appropriateness review is the Architect's responsibility ([`docs/design/architect-role.md`](../../../docs/design/architect-role.md) §2). The Orchestrator continues to own behavior verification (CI green, test coverage, dogfood observation) and to trigger the Architect's code review by pushing the PR with packaged context (CI verdict, dogfood outcome, any concerns). The bullets below cover the behavior-verification and process-conformance side that stays with the Orchestrator.

- **Agents must report completion only after CI is green.** Do not begin acceptance checks based on "implementation complete" messages — code may change during CodeRabbit or CI feedback. The delegation instructions must explicitly state: "Report completion to the Orchestrator only after CI is fully green on your PR."
- When a coding agent reports task completion, review the work:
  - Does the PR follow project conventions (title format, required sections)?
  - Are the changes scoped correctly (no unrelated changes mixed in)?
  - Are tests included per test-standards?
  - Does the implementation align with the original Issue intent?
- If issues are found, send feedback to the agent via `send_session_message`
- **When an agent reports test failures as "pre-existing":** Do NOT accept this at face value. Ask the agent for the specific test names that failed. Then verify on main (`bun run test:only -- --filter "TestName"`). If they fail on main too, add them to the flaky test list in memory for planned remediation. If they pass on main, instruct the agent to fix them.
- **A flaky test that blocks a PR is fixed first, in a parallel task; it is not re-run away.** When a delegate's full suite (or CI) fails on a test the branch does not touch and that passes alone, do not make "re-run until green" the plan. Look up the existing flake Issue (or file one), give it an AC, and dispatch a separate delegate to fix the test at once, in parallel with the blocked PR. Merge the flake fix first, then continue the blocked PR on top of it. A single re-run to unblock the PR's own verification is allowed only together with that dispatch, never instead of it, and the occurrence is commented on the flake Issue. (Owner directive, 2026-12-19: PR #2513 hit the `useSessionPageState` flake tracked in #2398/#2470, which had been re-run past for a week; re-runs cost a full suite each and left the flake in place.)
- **When re-reviewing after agent fixes, always read the latest PR diff fresh** (`gh pr diff <number>`). Do not rely on your earlier reading — the code may have changed significantly between pushes.
- If satisfactory, summarize the result for the owner

## 6. Acceptance Check
- **Trigger**: Every `[inbound:ci:completed]` event for a PR under the Orchestrator's responsibility. An inbound event delivered to you as a designated Orchestrator may have reached other designated sessions of the same repository too (Issue #1716): you may not be the only recipient; decide whether the event is yours, and coordinate through `send_session_message` when acting. On first CI green, run the full acceptance check (run_process Q1-Q11). On subsequent CI greens (after feedback/fixes), re-read the latest diff (`gh pr diff`) and re-evaluate against acceptance criteria. Never rely on previously-read diffs.
- **IMPORTANT: The Orchestrator performs acceptance checks directly.** Do NOT delegate to sub-agents — the accuracy loss from delegation outweighs the time saved.
- **Run the acceptance check via Interactive Process**: Use `run_process` to start the acceptance check script:
  ```
  run_process({ command: "node .claude/skills/orchestrator/acceptance-check.js <PR number>", cwd: "<repository root path>", sessionId: ..., workerId: ... })
  ```
  The script outputs auto-detection results and Q1 to STDOUT (delivered as `[internal:process]` notifications), then (human terminal, stdin wizard) blocks on STDIN. Answer each question via `write_process_response` with concrete evidence (file names, line numbers, grep results). The script automatically advances to the next question after each answer. Do NOT start a check without running the script first.
  - **Embedded Orchestrator: use the answers file.** The stdin wizard above is for a human terminal. An embedded Orchestrator that answered through `write_process_response` could have a notification arrive out of order and feed one question's answer to another, so it writes a JSON file keyed `q1`..`q14` (values are the answers; `q13` is conditional, required only when the CodeRabbit head is unreviewed, and the default set is `q1`..`q12` plus `q14`) and runs `node .claude/skills/orchestrator/acceptance-check.js <PR number> --answers <file.json>`. The script then reads no stdin; a missing key counts as unanswered (the run exits non-zero), and an unknown key is an error naming it.
- **Purpose**: Verify that the delegated work meets the original Issue requirements and delegation instructions
- **Key principles**:
  - List domain invariants yourself — "What must be true for this change to be correct?"
  - Use `gh pr diff <number>` to read the actual PR changes (NEVER read local files — the PR branch is not merged yet)
  - **Read ALL diffs**, prioritized by importance: shared types > server logic > integration tests > client logic > styling
  - **Data tracing for new logic**: Trace data flow upstream and check for responsibility duplication
  - **Bug fix regression verification**: Verify "if the fix were reverted, would this test fail?"
  - Focus on domain correctness — "Did they do what was asked AND is the result logically sound?"
  - Verify test existence and layer adequacy per test-standards skill
  - **Acceptance criteria <-> test 1:1 verification**: For each acceptance criterion that specifies a test layer, explicitly confirm the corresponding test exists in the PR diff by file name and test case name. Do NOT pass the check if a criterion says "integration test" but only unit tests exist. This is a hard gate, not a judgment call.
  - **New persisted column → three writers**: when the PR adds a column to a SQLite table, the mapper and the schema are not the whole set — the repository's upsert `onConflict().doUpdateSet()` column list is the third writer, and a column missing there persists on insert but silently never updates. Mechanical check: `grep -n "<column>" packages/server/src/repositories/` must hit the update set as well as the mapper. (Lessons: Sprint 2026-09-03, #1587 `provider_supports_images` — delegate, Architect and Orchestrator all stopped at the mapper, CodeRabbit found it; #1593 the same day — worker upsert lacked the type-discriminator columns, so a cross-type restart left the old kind's values in place. Two instances, one grep.)
  - **New wire event → four questions, not three**: emit (both engines), schema (the valibot union), consumer (client / store), and **the server's ingestion gate** — an event type absent from the server-side allowlist (`KNOWN_EVENT_TYPES` derivation) is dropped before any consumer sees it, and every other layer's tests still pass. Ask "what CONSUMES this on the way in?" (Lesson: Sprint 2026-09-04, #1612 — `model-params-applied` was emitted, typed, and rendered, and its own shipping-path E2E found it dropped at ingestion; three readers had never asked.)
  - **Comment accuracy verification**: Verify that JSDoc comments, inline comments, and documentation added or modified in the PR accurately describe the actual code behavior. Misleading comments are worse than no comments — flag any discrepancy between comment text and implementation.
  - **Browser check for UI changes**: When the PR modifies client-side components (`packages/client/src/components/`) or acceptance criteria include `manual verification`, the Orchestrator must verify via Chrome DevTools MCP. Start the dev server (`bun run dev`), check the startup log for the actual port (Vite may auto-increment if the default port is in use), navigate to the affected UI, and take screenshots. Use `/browser-qa` skill if available. Do NOT skip this — automated tests alone cannot catch visual/interaction regressions. (Lesson: Sprint 2026-04-05b — port 5173 was in use, Vite silently switched to 5174.)
- **CI Green + CodeRabbit Complete -> Acceptance Check Flow**:
  0. **Prerequisite: CodeRabbit review must be complete.** Establish that by walking the verdict-surface checklist in the [`coderabbit-ops`](../coderabbit-ops/SKILL.md) skill, which is its single writer. **Do not read it off `gh pr checks`** — that command prints the word `pass` for a CodeRabbit row whose description says `Review rate limited`, i.e. for a commit the bot never looked at. If CodeRabbit is pending or rate-limited, wait for it before starting the acceptance check, or apply the documented fallback. Do NOT merge a PR without a completed CodeRabbit review. If the body carries a `## CodeRabbit disposition`, its `Head:` line must name the current `headRefOid`; otherwise treat the head as undispositioned.
  1. Start the acceptance check via `run_process` (see above). Answer Q1-Q12 and Q14 (Q13 only when the CodeRabbit head is unreviewed) via `write_process_response` (human terminal) or via the `--answers` file (embedded Orchestrator; no `write_process_response`). If the script reports `[No linked Issue]`, instruct the agent to add `Closes #NNN` to the PR body before proceeding. Do not ignore this warning.
  2. If issues found -> send specific feedback to the agent with concrete fix instructions
  3. If uncertain -> resolve before proceeding:
     a. Self-investigate (read more code, grep for context)
     b. Ask the coding agent via `send_session_message` for clarification
     c. Only escalate to the owner if self-investigation and agent communication cannot resolve it
     Never defer uncertainty as a review annotation — resolve it before pass/fail judgment.
  4. If all checks pass -> write review annotations and report to the owner:
     a. Call `write_review_annotations` with `sourceSessionId` (your session ID) to add the PR to the owner's Review Queue (`/review` page)
     b. Annotate sections where the owner's domain expertise adds value — not sections you were uncertain about (those should already be resolved per step 3)
     c. Write annotation `reason` fields in the user's preferred language (not English). Technical terms and code identifiers can remain in English.
     d. Update memo via `write_memo` to notify the owner (status only; a question or a command for the owner is a `create_todo` item)
- **CodeRabbit review**: CodeRabbit auto-reviews PRs on push. No manual re-review requests needed — if rate-limited, it resolves naturally.
- **CodeRabbit "CHANGES_REQUESTED" resolution flow**: When CodeRabbit issues `CHANGES_REQUESTED`, even after the agent's fix push leaves status checks SUCCESS and `mergeStateStatus: CLEAN`, the `reviewDecision` remains `CHANGES_REQUESTED` until explicitly cleared. Resolve as follows:

  1. **Push the fix commit(s)** that address each CodeRabbit finding.
  2. **Reply to each review comment** to mark the thread as resolved by the bot:
     ```bash
     gh api repos/<owner>/<repo>/pulls/<PR>/comments/<comment-id>/replies \
       -f body="Resolved in <commit-hash>: <one-line fix summary>"
     ```
     Get each `comment-id` via `gh api repos/<owner>/<repo>/pulls/<PR>/comments`.
  3. **Wait for the CodeRabbit acknowledge response** — the bot replies on each thread within seconds (e.g., `thanks for the update! ...`), marking the comment as effectively resolved.
  4. **Owner dismisses the review and approves** in the GitHub UI. The Orchestrator does not have permission to dismiss third-party reviews; this step is owner-only. For production-code PRs that already require owner approval, this step coincides naturally.

  CodeRabbit recognizes the thread reply as resolution at the comment level but does not automatically clear `reviewDecision`. The owner UI action is the closing step. (Sprint 2026-04-25 PR #694 — flow established and verified.)
- **Important**: Run acceptance checks in parallel when multiple PRs are ready
- **MANDATORY: Every PR must go through both checks.**
  - **Preflight check** (mechanical): `node .claude/skills/orchestrator/preflight-check.js <PR>` — test coverage validation, rule/skill duplication invariant check, and public-artifact language check. CI runs this automatically.
  - **Acceptance check** (human judgment): `node .claude/skills/orchestrator/acceptance-check.js <PR>` via `run_process` — full Q1-Q12 and Q14 interactive review. **Always required for production code changes.** Never skip this — even when the diff looks trivial. (Lesson: Sprint 2026-04-05c — skipping the full acceptance check caused a UI requirement to be missed on #599.)
- **MANDATORY: Re-check `API_SCHEMA_VERSION` against the prospective merge tree before merging.** `API_SCHEMA_VERSION` is a content hash over the runtime-import closure of `packages/shared/src/schemas/`, so a PR whose committed hash was correct at review time goes stale the moment a sibling merge widens that closure or changes a file inside it — with no merge conflict to prompt anyone, and with the merge-ref CI run as the only signal, on a surface nobody re-reads after review. Merging such a PR turns `main` red on `schema-version.gen.test.ts`. Run the check from your own worktree; it touches no other worktree, creates no branch, and modifies nothing:

  ```bash
  BR=<head branch of the PR>          # gh pr view <N> --json headRefName --jq .headRefName
  WT=$PWD                             # the Orchestrator's own worktree, for node_modules
  SCRATCH=$(mktemp -d)
  git fetch origin main "$BR"
  tree=$(git merge-tree --write-tree origin/main "origin/$BR" | head -1)
  git archive "$tree" | tar -x -C "$SCRATCH"
  ln -sfn "$WT/node_modules" "$SCRATCH/node_modules"
  for d in "$WT"/packages/*/node_modules; do
    [ -e "$d" ] && ln -sfn "$d" "$SCRATCH/packages/$(basename "$(dirname "$d")")/node_modules"
  done
  (cd "$SCRATCH" && node scripts/generate-schema-version.mjs --check)
  echo "SCHEMA_CHECK_EXIT: $?"
  ```

  The `node_modules` symlinks are required — the generator imports `typescript`. `--check` prints the merge tree's value on success; when it exits 1, run it again with `--print` to get that value, which is the number the comparison below is against. The scratch directory is disposable; nothing writes back into it from the repository.

  **Exit 1 means do NOT merge.** Send the PR back instead: its delegate merges `origin/main` into the branch, regenerates (`node scripts/generate-schema-version.mjs`), compares the regenerated value with the merged input tree rather than with either side — see [`workflow.md`](../../rules/workflow.md) Verification Checklist step 2 — runs the full `bun run test`, and pushes. Re-run this check against the new head before merging.

  **When it is required:** any PR touching `packages/shared/src/schemas/`, a `packages/shared/src/types/` (or other) file inside the runtime-import closure, or `scripts/generate-schema-version.mjs` — and, critically, any PR at all when a sibling PR merged during this PR's review window touched one of those. That last case is the one this check exists for, because the PR's own diff shows nothing to suspect. The check costs seconds, so running it on every merge is cheap and always acceptable; prefer that over deciding whether it applies.

  (Lesson: 2026-09-04 — [#1601](https://github.com/ms2sato/agent-console/pull/1601) widened the hash input to the runtime-import closure and moved `main`'s value to `302828629665d885`. [#1602](https://github.com/ms2sato/agent-console/pull/1602) was reviewed CLEAN with "hash equal to main" verified both ways against the `main` of that hour, and added a constant to `packages/shared/src/types/embedded-agent.ts` — a file inside the closure only after #1601. The merge tree's regenerated value was `9864a6a1095bf63a`, neither `main`'s nor that head's `0a254cc1e2f59aad`. Nothing in either PR was wrong when written; merging as-is would have turned `main` red. The sequence above was measured in both directions on that PR: exit 1 against head `5849d177`, exit 0 against head `a079479d` after its delegate merged `origin/main` and regenerated.)

- **MANDATORY: Merge execution gate — read `mergeStateStatus` immediately before merging, and merge only through a conditional check.** Never issue the merge as an unconditional command on the strength of an earlier "CI looked green" observation:

  ```bash
  status=$(gh pr view <N> --json mergeStateStatus --jq .mergeStateStatus)
  if [ "$status" = "CLEAN" ]; then gh pr merge <N> --squash; else echo "NOT CLEAN: $status - do not merge"; fi
  ```

  Any non-CLEAN value (`UNSTABLE`, `BLOCKED`, `BEHIND`, `DIRTY`, `UNKNOWN`) means a check is unfinished, failing, or the branch is stale — merging on it is a bet that the rollup completes green. (Lesson: Sprint 2026-08-01 PR #1265 — the merge fired while the rollup still showed UNSTABLE; the result happened to be green, but the ordering violation is exactly what the conditional form makes impossible. This gate is the codification of that correction.)

### Concerns Surfacing Discipline

Passing Q1-Q9 + Q11 does not equal "this PR is shippable". The Q-series covers code-level correctness; **PR-shape concerns** — bootstrap procedures, runtime prerequisites, contract ambiguity, dead-code risk, integration fragility — are evaluated separately at Q10. The discipline below is what makes Q10 mechanical instead of "did I remember to think about this".

**Mandatory walk before any PASS verdict:**

1. **Enumerate every entry point introduced by the PR** — new MCP tools / parameters, API endpoints, CLI flags, config keys, file types, directories. If you cannot enumerate, you have not read enough of the diff yet.
2. **For each entry point, ask "what activates it after merge?"** Bootstrap procedure (who registers it, when, where documented). Runtime prerequisites (env vars, infra dependencies, transitive workflow modifications). Cross-session / cross-runtime coupling (does another worktree / runtime / process need to know about this?). If any answer is "unclear" or "TBD", that is a concern.
3. **Enumerate ALL concerns you noticed during the Q1-Q9 + Q11 walk** — including the ones you tentatively rationalized as "minor", "out of scope for this PR", or "we can address later". Write them out anyway. The act of writing them is the point.
4. **Surface the concerns to the owner before the PASS verdict.** A structured report counts (a `create_todo` `question` item per concern that needs the owner's decision, with the memo listing it by title and Todo ID, or a dedicated message); an in-passing mention does not. The owner cannot defend you against concerns you privately rationalized away.
5. **If any concern from Step 3 is not yet surfaced, the verdict is HOLD.** PASS is not an option. PASS-with-notes is also not an option — the discipline is mechanical because LLM self-review is structurally weak at "what else should I be worried about that I rationalized away".

**Reporting format — the 3-piece pattern.** Each concern surfaced to the owner must include three pieces, in order:

1. **The concern itself** — the specific gap, ambiguity, or risk, named in one phrase the owner can pattern-match against the code.
2. **The Orchestrator's tentative conclusion** — your read on whether to ship as-is, defer, block, or escalate. State it explicitly; do not leave the verdict to the owner to compute.
3. **The reasoning behind the conclusion** — the one-line justification (severity heuristic, blast radius, recovery cost, owner-attention budget). The owner overrides on this layer; the conclusion + reasoning is what makes overriding cheap.

A concern with only piece 1 forces the owner to do the analysis the Orchestrator should have done. A concern with only pieces 1 and 2 forces the owner to guess at the trade-off. The 3-piece form keeps the round-trip count to one. (Lesson: Sprint 2026-04-29 PR #729 — surfacing "existing broken installs (upgrade path)" as a single sentence cost an extra round trip; with the 3-piece form, the same concern would have been "concern: existing worktrees still hold the broken symlink / conclusion: defer to manual `bun run hooks:install` for affected users / reasoning: only 1-2 affected installs, no automated migration warranted at this scale".)

**Why this rule exists.** Sprint 2026-04-28 surfaced two structurally identical incidents — PR #710 (Bootstrap procedure undefined; merge would have shipped dead code) and PR #715 (preflight-check integration omitted from delegation; merge would have left the gate at 3 of 4 layers). In both cases the Orchestrator (this same skill) had read the relevant code, recognized the gap, and proceeded to PASS without surfacing it. Both were caught only because the owner happened to ask. The rule converts "owner happened to ask" into "Orchestrator surfaces unconditionally, owner decides".

**Cross-references:**
- Acceptance check Q10 — the mechanical question that enforces this walk
- `feedback_silent_skip_findings.md` (memory) — the predecessor rule, narrowed once this section lands
- Sprint 2026-04-28 retrospective — origin
- Sprint 2026-04-29 retrospective — 3-piece pattern promoted from memory `feedback_concerns_three_piece.md`

## 7. Post-Merge Flow

After every PR merge, execute all of the following steps:

### 7a. Conflict Check
Check all remaining open PRs for merge conflicts. The Orchestrator has visibility into all parallel work, so this is the Orchestrator's responsibility.

1. Run: `gh pr list --state open --json number,title,mergeable --jq '.[] | select(.mergeable == "CONFLICTING") | "\(.number) \(.title)"'`
2. If conflicts are found, send rebase instructions to the responsible agent via `send_session_message`:
   > The main branch has been updated and conflicts have occurred. Please rebase with `git fetch origin && git rebase origin/main`. After resolving conflicts, verify all tests pass with `bun test` and push.
3. If the agent's session is no longer active, note the conflicting PR for manual resolution or re-delegation.

**Why:** With multiple worktrees running in parallel, merging one PR frequently causes conflicts in others. Early detection prevents wasted CI runs and review cycles.

### 7b. Main Sync
Update the local main branch by pulling in the main repository directory (first entry in `git worktree list`). This directory is used as the base for worktree creation.

```bash
MAIN_DIR=$(git worktree list | head -1 | awk '{print $1}')
if [ "$(git -C "$MAIN_DIR" rev-parse --is-bare-repository)" = true ]; then
  git -C "$MAIN_DIR" fetch origin
  if git -C "$MAIN_DIR" worktree list --porcelain | grep -qx 'branch refs/heads/main'; then
    echo "main is checked out in a linked worktree; local main left as is (origin/main is current); update it through that worktree when that is safe"
  else
    git -C "$MAIN_DIR" fetch origin main:main
  fi
else
  git -C "$MAIN_DIR" pull origin main
fi
```

On a bare-cloned source repository the first entry of `git worktree list` is the bare directory itself (there is no main worktree), so `MAIN_DIR` is that directory and the bare branch applies. The non-bare branch is unchanged.

`run_process` runs in the session's directory by default; pass `cwd` only to run elsewhere.

**Why:** Keeping the main repository directory synchronized after each merge prevents worktrees from being based on stale code. On a bare repository delegation already bases on `origin/<default>` after its own fetch (`worktree-creation-service.ts`, the `fetchRemote` call before the base is resolved), so the by-hand step there only keeps the local default branch current for the fetch-failure fallback and the ahead/behind count. Git 2.35 and later (production and this host run 2.43) refuse the second fetch while a linked worktree has `main` checked out (`refusing to fetch into branch`); git 2.34 does not check a bare repository at all and would move the branch under that worktree, which is why the procedure checks `git worktree list --porcelain` first instead of depending on a git version floor nobody pins. The skipped step costs nothing for delegation: the plain `fetch origin` already updated the remote-tracking refs, and delegation bases on `origin/<default>`. It does leave local `main` behind, and `worktree-creation-service.ts` falls back to the local branch as the base when its own fetch fails ("created from local branch instead"), so a skipped update leaves that fallback stale: bring `main` up to date through the linked worktree that holds it (for example `git -C <that worktree> merge --ff-only origin/main`) when that is safe, and treat a delegation that reports the local-branch fallback with that in mind.

### 7c. Orchestrator Branch Sync
Rebase the Orchestrator session's own branch onto the updated `origin/main`:

```bash
git fetch origin main
git rebase origin/main
```

**Why:** The Orchestrator reads local files (skills, design docs) to make decisions. If its branch is stale, it may reference outdated procedures or miss recent changes — as happened when the acceptance check procedure was updated but the Orchestrator still saw the old version.

### 7d. Rebase Remaining Agents
After merging a PR that changes shared infrastructure (test utilities, shared types, build config), instruct all remaining active agents to rebase onto latest main and adopt the new patterns. Examples:
- Test data builder consolidation → agents should use shared builders instead of inline construction
- Shared type changes → agents should update their imports

Send rebase instructions via `send_session_message` with specific guidance on what changed and what to adopt.

### 7e. Worktree Cleanup
Clean up the completed session's worktree using `remove_worktree` with the session ID. This prevents worktree accumulation and frees disk space.

Only remove worktrees for sessions that have completed their task and whose PR has been merged. Do not remove worktrees with active or pending work.

**A merged PR is not evidence that the worktree's assignment ended — measure the assignment, not the PR.** A worktree's lifetime is the delegate's *allocation*, which can span several PRs (a stacked follow-up, an inventory draft parked on another branch). Before `remove_worktree`, run one check: `gh pr list --state open --author <delegate-login-or-all> --json number,headRefName` against `git -C <worktree> branch --list` (or the delegate's last report), and confirm nothing open still lives there. If something does, leave the worktree and say so. (Lesson: Sprint 2026-09-02 — after #1550 merged and its retro arrived, the cleanup step fired on a worktree that still held draft PR #1544 on another branch; the delegate's `git checkout main` was refused by git's own worktree guard, which is what stopped it, not the procedure.)

**Gotcha: ExitWorktree × squash-merge.** When the Orchestrator's own lightweight worktree (created via `EnterWorktree`) is squash-merged into main, the local branch tip keeps the original commit hashes while main gets a new single squash commit. `ExitWorktree` with `action: "remove"` detects the divergence and refuses with `"N commits will be lost. Confirm with the user, then re-invoke with discard_changes: true"`. This is a false alarm — the *content* is in main, only the *commit identity* differs. Procedure:

1. Verify the PR is merged (`gh pr view <num> --json mergedAt,mergeCommit`).
2. Verify main contains the content (`git log --oneline origin/main | head -3` should show the squash commit).
3. Report the situation to the owner and request approval for `discard_changes: true` (per the no-force rule — do not use force options without explicit owner approval).
4. After approval, re-invoke `ExitWorktree` with `action: "remove"` and `discard_changes: true`.

This is a recurring interaction between GitHub's squash-merge default and the tool's strict branch-commit comparison. Do not use `discard_changes: true` proactively without owner approval, even when you are sure the content landed.

### 7f. Brewing (Pilot 2026-04-18 — 2026-05-02)

After 7a-7e, run brewing against the just-merged PR:

```bash
node .claude/skills/orchestrator/brew-invariants.js <merged-PR>
```

The script prints structured brewing context (PR metadata, linked Issue, diff) to stdout. Read the context, then apply the rubric in `.claude/skills/brewing/SKILL.md`:

- **If all four catalog criteria hold** (cross-cutting / high-leverage / named failure / concrete incident), and no existing I-N in `.claude/skills/architectural-invariants/SKILL.md` covers it: write a proposal to `docs/context-store/_proposals/I-<next>-<slug>-pr<PR>.md`. Notify the owner via `write_memo` or add the PR to the Review Queue.
- **Otherwise**: append one row to `docs/context-store/brewing-log.md` under the Live Pilot Log section:
  ```
  | YYYY-MM-DD | #<PR> | skip | <reason-category>: <short explanation> |
  ```
  Reason categories: `docs-only`, `test-only`, `pure-refactor`, `single-callsite`, `duplicates-I-<M>`, `other`.

**Batching the log**: to reduce PR churn, batch 2 or more pending brewing-log entries into a single log-maintenance PR rather than opening one PR per brewed PR. A log-maintenance PR whose only diff is `docs/context-store/brewing-log.md` skips its own §7f self-log-entry (recording it would recurse indefinitely); note its decision inline in the next batch if needed.

**Operational note — manual polling for self-authored PRs**: PRs opened by the Orchestrator via raw `git worktree add` (as opposed to `delegate_to_worktree`) do not carry an MCP session, so `[inbound:ci:completed]` / `[inbound:pr:merged]` webhook events do not route to the Orchestrator. Until [#676](https://github.com/ms2sato/agent-console/issues/676) lands the `subscribe_pr_events` MCP surface, poll `gh pr checks <N>` manually after each push. This affects §7f timing (brewing runs only after merge is confirmed) and log-maintenance PR merges (Orchestrator-mergeable under the rule above).

**Why**: Brewing surfaces candidate architectural invariants from shipped code. Running after merge (not before) ensures the diff is stable and the pattern has actually landed in main. Propagation value: a new invariant added to the catalog protects all subsequent PRs via acceptance-check Q8, not just the PR that surfaced it.

**Pilot end date**: 2026-05-02. At the end of the Pilot, review `brewing-log.md` metrics and `_proposals/` acceptance rate to decide: continue, adjust frequency, or retire.

**Future direction**: Wrap 7a-7c + 7f into a single `post-merge.js` runner for consistency. 7d / 7e remain manual per-session due to state-dependent judgment. Deferred until brewing Pilot stabilizes (post 2026-05-02 review).
