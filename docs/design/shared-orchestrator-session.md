# Shared-Account Sessions — Design

> **Scope.** This document specifies a multi-user affordance: running a session under a dedicated OS shared account so that all authenticated users can see and interact with the same PTY through the normal session UI. The **Orchestrator** (invoked via the `/orchestrator` skill) is the primary motivating use-case, but nothing in this design treats the Orchestrator as a product-level concept. The filename retains "orchestrator" for cross-reference stability; the mechanism is general.
>
> **Background on the reframe.** An earlier version of this document positioned the "shared Orchestrator session" as a first-class entity. The April 2026 design conversation captured in [`docs/narratives/2026-04-21-orchestrator-as-skill.md`](../narratives/2026-04-21-orchestrator-as-skill.md) concluded that no first-class designation is needed — the PTY UI already supports multi-human interaction with any session, and the Orchestrator remains a skill. What remains as a design artifact is the shared-account mechanism itself, described below.

## Context

Agent Console supports multi-user operation via `AUTH_MODE=multi-user` (see [`multi-user-shared-setup.md`](./multi-user-shared-setup.md)). In that mode, each authenticated OS user has their own personal sessions, and PTY processes are spawned as that user via `sudo -u`. Session records live in a single server-side SQLite at `$AGENT_CONSOLE_HOME/data.db`, with `sessions.created_by` identifying the session owner.

What is not yet supported: a session whose PTY process runs under a **dedicated shared account** rather than any individual user. The motivating use-case is team coordination: a single Orchestrator session that all team members submit requests to through the normal session UI. But the mechanism is general — any workflow that needs a shared compute identity separate from any individual user (shared bots, team dashboards, coordination surfaces) fits here.

This document specifies how to add shared-account sessions on top of the existing multi-user foundation.

## Terminology

- **Shared account** — a dedicated OS account on the server, distinct from the server's service user (`agentconsole`) and from any individual end-user. Operators choose the account name freely. The examples in this document use `agent-console-shared`; that specific name is not a product-level identifier.
- **Shared session** — a session whose `created_by` references the shared account's `users.id`. Visible and writable by all authenticated users by default; this is the basis on which multiple humans interact with the same PTY through the UI.
- **Personal session** — the existing per-user session (`created_by` references the authenticated user's `users.id`).

## Orchestrator is a Skill, Not a Session Type

The `/orchestrator` skill (`.claude/skills/orchestrator/`) loads a set of behaviours — leadership cadence, delegation pattern, sprint lifecycle procedures. Any session can invoke it. There is no `sessions.type = 'orchestrator'`. Since #1643 there IS per-repository routing state — since #1716 the `repository_orchestrator_sessions` set (the v40 `repositories.orchestrator_session_id` column was dropped in v42, Issue #1725) — to which a session adds and from which it removes ITSELF through `POST`/`DELETE /api/sessions/:id/orchestrator-designation` and the `set_orchestrator_session` / `clear_orchestrator_session` MCP tools. It names which sessions receive labeled-Issue webhooks and serve as the fallback targets for other inbound events — every live designated session, each deciding for itself whether the event is its responsibility and coordinating with the others through `send_session_message` when it acts. It is routing state on the Repository row, not a session class — any session, shared or personal, can hold it, and holding it changes nothing about the session's identity, class, or permissions. Human discovery of "the Orchestrator" is still by title; routing from humans to the Orchestrator is by clicking the session in the session list and typing into its PTY terminal. See [Designation in multi-user](#designation-in-multi-user) for the model.

Consequently:

- A team may run a single shared session with `/orchestrator` invoked and call it "the team Orchestrator".
- A larger organisation may run multiple shared sessions each with `/orchestrator` invoked, each scoped to a different surface (user-facing UI, admin console, infrastructure) and titled accordingly.
- The same shared-account mechanism also supports non-Orchestrator shared sessions (team terminal for a shared tool, a coordination channel, etc.).

The **session class** here is "shared" (distinguished from "personal" by whose OS account spawns the PTY). This is orthogonal to the existing `Session.type` field (`worktree` / `quick`), which classifies *where the session runs*; "class" classifies *whose identity it runs as*. The **role** played by a session is determined by which skill was invoked and what the users ask of it. These three axes — type, class, role — are independent.

## Design Goals

1. **Multi-human access through the PTY UI.** Any authenticated user can open a shared session's worker and type into its PTY. No additional inbound-routing machinery is introduced; the session list and PTY terminal already in Agent Console are the interaction surface.
2. **No change to existing storage model.** The single server-side `data.db` and the `sessions.created_by` column already support the distinction.
3. **Clean OS account separation.** The shared account is distinct from the server's service user (`agentconsole`) — no privilege conflation, no credential sharing between the server process and the spawned CLI processes.
4. **Vendor authentication stays outside the system.** A shared account authenticates to its LLM vendor using whatever its own home is configured with, exactly as a personal session does from the user's home. Agent Console neither supplies nor inspects those credentials — see [Authentication model](#authentication-model) for why this is a deliberate boundary rather than an unfinished one.
5. **No user-side impersonation burden.** End users click a button; the server handles OS-level impersonation via the existing `agentconsole` sudo privilege. No `sudo` or account switching from end-user terminals.

## Non-Goals

- **A product-level Orchestrator SESSION TYPE.** The designation set (`repository_orchestrator_sessions`), its UI flag, and its API exist (#1643, set semantics since #1716) but are per-repository routing state, not a session class; the Orchestrator remains a skill.
- **Per-participant access control on shared sessions.** Initial permission model is open to all authenticated users.
- **Internal billing / usage dashboard inside Agent Console.** External Anthropic console dashboards cover usage visibility.
- **Automatic credential rotation.** Rotation is a manual operational procedure (see below).
- **Enforcing a one-shared-session-per-repository constraint.** Multiple shared sessions per repository are explicitly permitted and, at team scale, expected.

## Architecture Overview

### Storage layer — reuse existing

```text
$AGENT_CONSOLE_HOME/data.db        ← single DB (unchanged)
    users                          ← includes shared account record(s)
    sessions                       ← created_by associates with users.id
                                     (application-level linkage; the shared
                                      shared account record is the one
                                      referenced for shared sessions)
```

The shared-account mechanism reuses the existing `users` and `sessions` shape; the minimum required schema additions are listed in Schema Notes below (a `sessions.initiated_by` column, and a `repositories.remote_url` column when a repository is registered from a URL rather than an existing local path).

Note on `sessions.created_by`: the column includes a database-level foreign key constraint `REFERENCES users(id) ON DELETE SET NULL` (see `packages/server/src/database/connection.ts` migration v19). Migration v14 originally added the column without constraint; v19 recreated the table with the FK constraint using SQLite's table-recreation pattern (resolved Issue [#680](https://github.com/ms2sato/agent-console/issues/680)).

### Identity layer — one or more additional OS accounts

```text
agentconsole          (service user)             runs the server process,
                                                 NOPASSWD sudo to any user

userA, userB, ...     (authenticated users)      personal sessions spawn
                                                 as these users

<shared-account-1>   (shared account)   shared sessions spawn
<shared-account-2>                              as these users
...                                              (examples: agent-console-shared,
                                                  team-frontend-shared, etc.)
```

A shared account is a normal OS user with its own `$HOME`, its own credential storage, and an entry in the `users` table. Exactly like any authenticated user in structure — the only distinction is that its PTY is reachable by all authenticated users (by policy). Its vendor credentials live in its own home and are configured by the operator, structurally the same as a personal account's; the difference is who configures them, not what form they take.

### Authentication model

**Agent Console does not participate in, constrain, or observe how an agent CLI authenticates to its vendor.** This is a deliberate scope boundary, not an omission. The server never holds, injects, or reads vendor credentials for terminal agents: it spawns the CLI as an OS identity, and whatever that identity's own home is configured with is what the CLI uses.

| Session type | PTY runs as | Where credentials live |
|---|---|---|
| Personal session | Authenticated OS user | That user's own home — configured by that user |
| Shared session | Shared account | The shared account's own home — configured by the operator |

The distinction between the two rows is **whose home the CLI reads**, not which authentication method is used. Both rows are identical in mechanism.

#### Why the system takes no position

Agent Console hosts arbitrary agent CLIs, not one vendor's. Encoding any particular vendor's licensing terms as a system-enforced constraint would impose that vendor's rules on every agent the host runs, including agents those rules do not govern — a general-purpose host paying an ongoing cost for a specific vendor's policy. Compliance with a given CLI's terms is therefore resolved where that CLI is configured: locally, by whoever configures it.

`scripts/setup-shared-account.sh` reflects this — it provisions the account and prints operator next steps, but **deliberately writes no secrets** ("they are the operator's to place"), and its worked example is AWS Bedrock rather than any single vendor's key.

#### Operator guidance (not a system constraint)

For operators choosing what to place in a shared account's home, the licensing consideration is real and worth stating: a shared account serves multiple people, which fits organisation-level (Commercial Terms) access rather than individual subscription terms. An organisation-owned API key also rotates cleanly and does not break when any one individual's subscription lapses.

**This is guidance for the operator's own compliance decision, and the system does not check or enforce it.** Any credential form the CLI accepts will work, because Agent Console is not in that path.

## Session Creation Flow

End user `userA` clicks "Create shared session" in the UI. If the server is configured with multiple shared accounts, the UI presents a picker for which account to create under.

1. Client sends a standard session-create request with a `shared` indicator (concrete API schema deferred to implementation). When multiple shared accounts are configured, the chosen account's identifier accompanies the request; its form (username, id, or another key) is resolved together with the multi-account config form — see Open Questions.
2. Server validates `userA`'s JWT via normal auth middleware and checks the shared-session-creation permission (default: all authenticated users may create).
3. Server resolves the selected shared account's `users.id` from its configuration (see Configuration below).
4. Server creates the session with:
   - `sessions.created_by` = shared account's `users.id`
   - `sessions.initiated_by` = `userA.id` (records the authenticated user who clicked "Create shared session"; persisted for audit — see Schema Notes)
5. When the session's PTY is spawned, the server uses `sudo -u <shared-account-name> -i sh -c '...'`. The existing `agentconsole ALL=(ALL) NOPASSWD: /bin/sh, /bin/bash, /bin/zsh` sudoers rule covers this — no additional sudoers configuration.
6. The PTY runs with the shared account's environment: `$HOME` points to the shared account's home, which contains whatever vendor credentials the operator placed there. The `claude` CLI (or any LLM CLI) authenticates using those credentials — the server neither supplies nor inspects them.

End-user perspective: a shared session appears in the session list. Any authenticated user can click it, open its worker's PTY, and type into it — exactly like a personal session, except the PTY process is running as the shared account and the participants include the whole team.

### Worktree-creation entry point

Shared sessions have two REST entry points, not one. The flow above describes the session-create request (`POST /api/sessions`, where the `shared` indicator is the optional `shared: boolean` request field); the worktree-creation endpoint `POST /api/repositories/:id/worktrees` accepts the same optional field, defined once in `CreateWorktreeBaseSchema` so all three creation modes — prompt, custom, existing — carry it. Ownership resolution is identical to the sessions endpoint: `sessions.created_by` = the shared account's `users.id`, `sessions.initiated_by` = the authenticated user who submitted the form, and the request fails with 400 (`Shared sessions are not enabled on this server.`) when the shared account registry is disabled. The UI mirrors the quick-session form: both worktree-creation forms gain a "Create as shared session" checkbox, visible only when `sharedAccountsAvailable` is true.

**The whole creation pipeline runs as the shared account.** For a shared worktree session, `requestUsername` is resolved to the shared account's OS username before any work begins, so `git worktree add`, the `useRemote` fetch, the repository's setup command, and the prompt mode's headless branch-name suggestion all execute under the shared account via the elevation helpers. Three reasons:

1. **Ownership consistency.** The session's PTY runs as the shared account, so the worktree files it operates on should be owned by the same identity. This is the "Identity × filesystem boundary" invariant below — no process writes into a user's `$HOME` unless it is running as that user — applied to the shared account's own filesystem scope.
2. **Consistency with the MCP path.** `delegate_to_worktree` already resolves `requestUsername` from the parent session's `created_by`, so a worktree delegated from a shared session is already created as the shared account. The REST entry point behaves the same way rather than introducing a second ownership rule.
3. **Billing / auth consistency.** The prompt mode's headless branch-name suggestion invokes the LLM CLI; running it as the shared account draws on the shared account's own credentials (per the Authentication model above) rather than the initiating human's. Which credentials those are is the operator's configuration, not the system's concern — what matters here is only that the identity is consistent.

**Operational prerequisite — remote access for the shared account.** Because the `useRemote` fetch runs as the shared account, the shared account needs its own git access to the repository remote (an SSH key or credential helper in its own home), in addition to the LLM credentials from Operational Setup step 2. Without it, worktree creation still succeeds — the existing `fetchFailed` fallback creates the branch from the local ref and surfaces the failed fetch to the user — but subsequent pulls from inside the session will fail until access is provisioned.

**Out of scope.** MCP `delegate_to_worktree` gains no `shared` parameter: shared parent sessions already produce shared worktree sessions via `created_by` inheritance (reason 2 above). Per-user permission modeling and multiple shared accounts remain governed by the Permission Model and Open Questions sections.

## Per-user Worktree Dispatch

The shared session is only half the multi-user story. The other half is what happens when the Orchestrator inside the shared session delegates work to an individual team member: the resulting worktree must live under the **assignee's** own home directory, and all commits made there must bear the assignee's git identity.

### Identity × filesystem boundary

A hard invariant: **no process writes into a user's `$HOME` unless it is running as that user.**

- The server process (running as `agentconsole`) never writes files into `alice`'s home directory.
- The shared account (e.g. `agent-console-shared`) never writes files into `alice`'s home directory.
- All filesystem operations that land under `alice`'s home — initial clone, `git worktree add`, template file copy, any post-setup hook — are executed via `sudo -u alice -H <command>`.

This preserves two properties at once: filesystem permissions stay sound (alice owns her own files), and git attribution stays honest (alice's `.gitconfig`, SSH key, and GPG key are in scope for every commit that originates there).

### Path convention (derived, not stored)

Per-user clone and worktree locations follow a fixed convention:

```text
${user.homeDir}/.agent-console/repositories/<org>/<repo>/                        ← per-user clone
${user.homeDir}/.agent-console/repositories/<org>/<repo>/worktrees/wt-NNN-xxxx/  ← per-user worktree
```

The server derives these paths from `users.home_dir` and the repository's `<org>/<repo>` slug. They are **not** stored in the `repositories` or `worktrees` tables — the filesystem is the source of truth; the DB caches only intent (which user was asked to work on which repo, at which session).

Rationale: in a multi-user deployment, users come and go, home directories move, deployments migrate. Storing literal paths ties the DB to a particular filesystem snapshot. Derivation keeps path-resolution in one place and lets the server self-heal by re-bootstrapping a clone when the derived path is missing.

`sessions.location_path` continues to store the literal worktree path for each session (current behaviour) — acceptable because a session is tied to a physical working directory at creation time. If that path disappears, the session is marked broken through the existing missing-path skip logic in `RepositoryManager.initialize()`.

### Repository registration via URL

Today's `RepositoryManager.registerRepository(path)` accepts an existing local directory (`packages/server/src/services/repository-manager.ts:106`). This is insufficient for multi-user dispatch — the server cannot clone into a user's home on behalf of a user whose home it cannot write to.

The extension:

```typescript
RepositoryManager.registerRepositoryFromUrl({
  url: string,           // e.g. git@github.com:ms2sato/agent-console.git
  description?: string,
})
```

The server stores the URL in a new nullable column `repositories.remote_url`; the canonical `<org>/<repo>` slug is derived from the URL by the existing `parseOrgRepo()` helper. The pre-existing `repositories.path` column remains the cache for the post-clone working location; for URL-only registrations its value is populated when a clone first lands locally, otherwise null. Per-user clones are created **lazily on first dispatch**, not eagerly. Each user's access to the remote is their own concern (their SSH key, their HTTPS credentials); if alice lacks access, her first dispatch fails with an actionable error and the operator resolves access separately — the design does not conceal or retry auth failures.

### `delegate_to_worktree` assignee parameter

The existing MCP tool has no concept of "who will own this work" beyond the caller's identity. For shared-session dispatch we add an explicit `assignee`:

```typescript
delegate_to_worktree({
  repositoryId: string,
  assignee?: string,     // users.username of the target user; defaults to caller
  branch: string,
  prompt: string,
  // ...existing parameters
})
```

The `assignee` is a username, not a UUID — this is the identifier a human-in-the-loop Orchestrator skill naturally uses when a team member is mentioned. The server resolves it to a stable `users.id` at dispatch time. A username change between dispatch and PTY spawn (an operationally rare event) surfaces as a clear error, not a silent redirection to a different user.

Resolution and authorisation:

1. **Resolve** — `assignee` is looked up in the `users` table. If it does not resolve, the tool returns an error; the Orchestrator sees it and can ask the operator to verify the user.
2. **Authorise** — only sessions running under a shared account may set `assignee` to someone other than the caller. The server determines whether the calling session is a shared-session by looking up the session's `created_by`, then checking whether that `users.id` is in the set of registered shared account identities (`isSharedUserId`, backed since Release 2 by the DB-backed `shared_accounts` table rather than a single env var — see [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed)). Rejected cases: a personal session attempting to dispatch to another user; **a shared session attempting to dispatch to a shared account (including its own caller account)** — this prevents recursive self-delegation, the Orchestrator delegating work back to its own OS identity. This is the minimum permission boundary; richer role models can be added later.
3. **Dispatch** — the server computes the target user's clone and worktree paths by convention. If the clone is absent, the server first creates the parent directory (`sudo -u <assignee> -H mkdir -p <clone-parent>`) — `git clone` creates only the leaf, not intermediate path segments — then bootstraps the clone (`sudo -u <assignee> -H git clone <url> <clone-path>`). Next it creates the worktree (`sudo -u <assignee> -H git -C <clone> worktree add ...`), copies template files (see Template file handling below), creates a session row with `created_by = <assignee>.id`, and spawns the session's PTY via the existing `MultiUserMode.spawnPty` with `username = <assignee>`.

The Dispatch step for a single (assignee, repository) pair is serialised by an in-memory lock keyed on `{assignee.users.id, repository.id}`. Two concurrent `delegate_to_worktree` calls targeting the same pair do not race on the lazy clone bootstrap — the second waits on the first (preferred) or receives an "already in progress" error the Orchestrator can retry. The lock is held throughout bootstrap-plus-worktree so the dispatch appears atomic from the Orchestrator's perspective. Per-worktree creation after the clone exists does not need global serialisation — `git worktree add` is atomic against a single clone — but the lock spans the whole sequence for simplicity.

In `AUTH_MODE=none`, `assignee` is either absent or equals the server process user; the existing direct-spawn and direct-git paths are taken. Single-user behaviour is unchanged.

**Contract change worth calling out.** Today's `delegate_to_worktree` inherits the parent session's `created_by` for the child worktree session (`packages/server/src/mcp/mcp-server.ts:624`). The proposed flow above sets `created_by = <assignee>.id` instead — the child belongs to whoever was dispatched to, not to whoever dispatched. This is intentional: it lets the assignee see the dispatched session in their personal view, makes per-user filtering coherent, and is required for git attribution to be honest. It is a behavioural change for any caller that today expects `delegate_to_worktree` to keep the dispatched session under the parent's identity. The compatibility note for callers: in `AUTH_MODE=none` and in personal sessions (where `assignee` is restricted to self), the resulting `created_by` is the same as today; the divergence is observable only in shared-session cross-user dispatch.

### Template file handling

`copyTemplateFiles` in `packages/server/src/services/worktree-service.ts` currently uses `fsPromises.writeFile`, which writes as the server process user. This is incompatible with the identity-filesystem boundary above.

The replacement pattern keeps the recursive directory walk that the current `copyTemplateFiles` already does, **adds** binary safety and mode-bit preservation that the current implementation lacks (today it reads UTF-8 and writes plain files via `fsPromises.writeFile`), and runs every step as the target user:

1. For each sub-directory in the template tree, run `sudo -u <user> -H mkdir -p <dest-dir>` before writing files into it. `git worktree add` does not pre-create template sub-directories.
2. For each file, pipe its bytes to `sudo -u <user> -H sh -c 'cat > <dest-path>'` with the content supplied on stdin. This is binary-safe — text and non-text template files are handled uniformly.
3. Preserve the source file's mode bits: after writing, run `sudo -u <user> -H chmod <mode> <dest-path>` so that executable templates (e.g., `.sh` hooks) stay executable.

Ownership and group are correct from the moment of creation because every step runs under the target user's identity.

Alternatives considered and rejected:

- **Staging directory + `sudo -u <user> mv`** — the staged file is briefly owned by the server process user; partial failure leaves orphaned files the user cannot clean up. Violates the boundary rule during the staging window.
- **Ship templates inside the repo and let `git worktree add` populate them** — requires templates to live in the repository, which is not the current model (`.agent-console/` templates live outside or alongside the repo). Would require a separate large migration.

### Single-user compatibility

In `AUTH_MODE=none`:

- Exactly one user (the server process user) exists in the `users` table.
- `delegate_to_worktree` with no `assignee` resolves to that user; `assignee` set to the same user is a no-op special case.
- The per-user path convention collapses to `${serverProcessUser.homeDir}/.agent-console/repositories/<org>/<repo>/...` — the path `getConfigDir()` already yields today.
- All `sudo -u <user>` invocations detect `username === serverProcessUsername` and fall back to direct `Bun.spawn(['git', ...])` — extending the existing sudo-skip optimisation already used for PTY spawn in `MultiUserMode.spawnPty` (`packages/server/src/services/user-mode.ts:328`) to git operations as well.

Single-user behaviour is preserved exactly. The multi-user dispatch path is a superset; the single-user path is its degenerate case.

### Failure modes

| Condition | Behaviour |
|---|---|
| No shared accounts registered in the DB | Shared-session feature disabled (`sharedAccountsAvailable: false`); personal sessions only (specified in Configuration → Startup behaviour). |
| A registered shared account's OS user no longer resolves | Does NOT fail boot since Release 2 — the account stays in the set (marked unresolvable, one WARN) and creating a new shared session against it returns `400` (specified in Configuration → Startup behaviour). |
| `delegate_to_worktree` called with unknown `assignee` | Tool returns error; Orchestrator receives it and can ask the operator. |
| `assignee` exists in DB but the OS account is gone | Dispatch fails at the first `sudo -u` step; returned as a clone or spawn error. |
| Assignee lacks `git clone` access to the repository URL | Lazy bootstrap fails during `git clone`; error returned to the Orchestrator (no silent retry). |
| Assignee's home directory is missing or unwritable | `sudo -u` succeeds but subsequent `git` operations fail; returned as a clone error. |
| Personal session attempts to dispatch with a non-self `assignee` | Rejected at authorisation step; returns error. |

### Implementation dependencies

Landing this design requires the following server-side extensions, none of which exist today (verified against the codebase on 2026-04-21):

1. **`packages/server/src/lib/git.ts` — `runAs` support.** `git(args, cwd, { runAs?: { osUser: string, homeDir: string } })`. When `runAs` is set and `osUser` is not the server process user, the command is wrapped in `sudo -u <osUser> -H git ...`.
2. **`packages/server/src/services/worktree-service.ts` — target-user-aware creation.** `createWorktree` accepts an `ownerUser: AuthUser` parameter. Path resolution, git invocation, and template file copy all use that user's identity.
3. **`packages/server/src/services/repository-manager.ts` — URL registration.** A new `registerRepositoryFromUrl` method; the lazy-per-user-clone bootstrap lives in the worktree creation path, not in registration.
4. **MCP `delegate_to_worktree` — `assignee` parameter.** Plus the authorisation check that restricts cross-user dispatch to shared-session callers.
5. **Sudoers policy extension.** The server runs as `agentconsole`, which already has `NOPASSWD` sudo to `/bin/sh`, `/bin/bash`, `/bin/zsh` for PTY spawn. Per-user filesystem operations introduced here (`mkdir -p`, `git clone`, `git -C ... worktree add`, `cat > <file>`, `chmod`) are issued as `sudo -u <target-user> -H <cmd>` from the server process — i.e., the **`agentconsole`** identity is the sudo invoker, not the shared account. Either (a) extend `agentconsole`'s sudoers fragment to add `NOPASSWD` access to the additional commands (`/usr/bin/git`, `/bin/mkdir`, `/bin/chmod`), or (b) keep sudoers unchanged and wrap each command in `sudo -u <user> -H sh -c '<cmd>'` so the existing shell allow-list is sufficient. The choice is operational; (b) is simpler operationally but adds a shell layer per call. Documented alongside the existing sudoers fragment in [`multi-user-shared-setup.md`](./multi-user-shared-setup.md).

These land together as a single multi-user-dispatch iteration; partial adoption leaves the system in an inconsistent state.

## Orchestrator-facing Interface

The server-side extensions above are invisible to the Orchestrator's skill. What the Orchestrator actually sees — and what must therefore be captured as a short, non-overlookable convention — is a small surface.

### Tool surface

Only **one new MCP tool** and **one existing-tool parameter** are introduced on top of today's surface:

- **`delegate_to_worktree({ ..., assignee?: string })`** — existing tool, new parameter. When `assignee` is set, the resulting worktree is created under that user's home and the session is spawned under that user's identity; when omitted, the caller's own identity is used. Shared-session callers may name any user; personal-session callers may only name themselves (see the Permission Model section below, which governs authorisation).
- **`list_users()`** — new tool. Returns `{ id: string, username: string, hasActiveSession: boolean }[]` for users that are valid `assignee` candidates — that is, **excluding configured shared accounts**. Shared accounts are present in the `users` table (upserted at startup so that `sessions.created_by` can reference them), but they are not valid dispatch targets: the authorisation rule above rejects dispatch to any shared account. Filtering them out here keeps the list aligned with what the Orchestrator may legitimately do. `hasActiveSession` is `true` when the user currently has at least one session with a live PTY worker (stopped or closed sessions do not count). A user appears in this list only after their first login — the `users` row is upserted at that point. Invited-but-not-yet-logged-in team members are therefore not visible until they first log in; this is a point worth surfacing to operators onboarding a new team member.

All other information the Orchestrator needs — ongoing sessions, delegated-work callbacks, PR/CI events — is served by existing tools (`list_sessions`, `get_session_status`, `send_session_message`, `write_memo`) and existing inbound routing (the parent-bubble behaviour referenced earlier via `send_session_message` and the webhook pipeline). Nothing else needs to be added.

### Orchestrator in a personal session

`/orchestrator` can be invoked in a personal session (any non-shared session), not only in shared sessions. In that case the Orchestrator can still call `delegate_to_worktree` and `list_users`, but `assignee` is restricted to the session's own user (rejected at the authorisation step described above). Cross-user dispatch requires a shared session. Single-human workflows — one individual using the Orchestrator as a personal coordination aid — work unchanged.

### Request attribution convention (server-side stdin prefix)

In a shared session, multiple users write into the same PTY via the web UI. The raw stdin stream carries no attribution by default. To make multi-human dispatch reliable without relying on the Orchestrator to ask "who is this?" on every turn, the **server** attaches a short prefix to every **LF-terminated line** of stdin that enters a shared session's worker:

```text
[@<username>] <user's typed content>
```

- **Where** — the WebSocket ingress handler that forwards browser stdin to a worker's PTY (today resident in `packages/server/src/websocket/`; the specific file and symbol are confirmed at implementation time). Not the browser client: client-side tagging would be forgeable by a malicious client; server-side tagging is authoritative.
- **Who** — the `<username>` is `users.username` resolved from the authenticated WebSocket's identity, not free text.
- **When** — only for **agent workers** (workers whose `type` is `agent`) in sessions whose `created_by` resolves to a shared account. Terminal / shell workers pass stdin through unchanged, even when the containing session is shared: prefix injection is a communication-context affordance for conversational agents, and `[@alice] ls` is not a valid shell command. Personal sessions receive no prefix regardless of worker type — they are single-user by construction and would noisily tag a single-person dialogue.
- **Granularity** — the prefix is inserted only when a complete line arrives (LF received). Partial lines mid-typing, keystroke streams from terminal control sequences, and tab-completion echo traffic pass through unprefixed. Only user-visible "submitted lines" carry attribution.
- **Buffering and edge cases** — buffering is **per-WebSocket connection** (not global per worker), so concurrent users do not interleave bytes within a single line. Line termination is normalised before injection: `\r\n` is treated as `\n`, and bare `\r` (carriage return without line feed) does not trigger prefix insertion. A pasted multi-line block produces one prefixed line per `\n` in the paste. If a WebSocket closes with an unterminated buffer, the residual bytes are flushed without a prefix (incomplete fragment, not a "submitted line"); this matches today's behaviour where the underlying PTY would receive whatever the user had typed at disconnect.
- **Format lock** — the exact prefix form is part of the server's contract with the Orchestrator skill convention below. Changing the format is a breaking change for that convention.

This is a format, not a procedure. The prefix is present as literal bytes in the Orchestrator's input stream; even if the skill convention is skim-read, the prefix remains parseable.

### Orchestrator skill convention

The `/orchestrator` skill adds three short lines, stated as contract rather than walk-through so that skim-reading still yields correct behaviour:

```
- delegate_to_worktree(assignee) creates the worktree under that user's
  home and spawns the session as that user. Use when work should attach
  to a specific team member. In a personal (non-shared) session,
  assignee is restricted to the session's own user.
- list_users() enumerates valid assignees; call it when an `assignee`
  name is not already known to be valid.
- In a shared session, every LF-terminated stdin line is prefixed by
  [@<username>] by the server. The <username> is authoritative — use
  it to attribute requests and pick assignees.
- Inbound messages from other sessions via send_session_message arrive
  as file-based notifications with a `from: <sessionId>` field, not as
  prefixed stdin. Team requests can arrive via either path; check both
  when identifying the originator.
```

Anything more elaborate — when to delegate vs handle directly, how to phrase callback responses — is general Orchestrator judgment, not mechanics of this feature, and does not belong in the convention.

### Designation in multi-user

Owner ruling 2026-09-17 (Issue [#1716](https://github.com/ms2sato/agent-console/issues/1716)), superseding #1643's "per-repository flag on exactly one session; raising it elsewhere moves it" for multi-user. That earlier rule was written for intuitive handover in single-user; under it, any user could silently take another session's flag (the authorization checked the target session, not the holder). The model that replaces it:

> A Repository row has a SET of designated sessions. Any session that may hold the designation (worktree session on that row; caller owns it or it is shared) may ADD itself and REMOVE itself; nobody's flag is changed by anyone else's add, so the displacement question is void. Inbound delivery goes to EVERY live designated session of every matched row (`issue:labeled` directly; other events through the #1661 fallback), deduplicated by session id; each receiving session decides whether the event is its responsibility, and recipients coordinate through `send_session_message` when they act. Zero designations on a row = no `issue:labeled` delivery and no fallback for that row (today's behaviour). Multi-delivery is the owner's explicit acceptance, not a residue.

Mechanics, in one place:

- **Storage** — `repository_orchestrator_sessions (repository_id, session_id, created_at)`, `PRIMARY KEY (repository_id, session_id)`, `ON DELETE CASCADE` on both foreign keys (a deleted session's designation disappears; a deleted repository's designations disappear). The v40 column `repositories.orchestrator_session_id` was backfilled into the table then set to NULL by v41, and dropped in v42 (Issue #1725) — it carried a `REFERENCES` constraint, which SQLite's `DROP COLUMN` refuses, so the drop required a table rebuild. On the wire, `Repository.orchestratorSessionIds: string[]` (sorted by designation time, then id).
- **Restart survival** — a designation survives a server restart, because the boot path (`SessionInitializationService.initialize()`) upserts the session set rather than deleting and re-inserting it (Issue [#1762](https://github.com/ms2sato/agent-console/issues/1762)); a `-c` resumed PTY Orchestrator therefore does not need to re-run its First Action for routing to continue.
- **API / MCP** — `POST /api/sessions/:id/orchestrator-designation` adds THIS session; `DELETE` removes THIS session; both idempotent; `set_orchestrator_session` / `clear_orchestrator_session` are the same two operations under their historical names. There is no operation that changes another session's designation. **Authorization is the existing rule on the TARGET session** (owner, or shared, in multi-user; single-user skips it) and there is no current-holder check, because no one else's flag moves. A shared session's flag may therefore be lowered by anyone who can type into it — that is the open shared-session model of the [Permission Model](#permission-model-initial-open), not an oversight.
- **Broadcast** — `orchestrator-designation-changed { repositoryId, orchestratorSessionIds, changedSessionId, action: 'added' | 'removed' }` carries the re-read full set, so clients patch their cache from the broadcast and never derive the set themselves.
- **Routing** — see [integration-inbound.md § Designated Orchestrator sessions](./integration-inbound.md#designated-orchestrator-sessions): per matched row, every designated session is evaluated separately (not found / not running / no agent worker each skip that one session, logged with its own reason), and targets are deduplicated by session id across rows. A hibernated designated session is skipped, never auto-removed.
- **Lifecycle** — the only removal the system performs is the CASCADE on session deletion. An Orchestrator retiring an incarnation calls `clear_orchestrator_session` for its own session first; a stale flag on a paused incarnation stays lit in the sidebar and is the owner's or that Orchestrator's to lower. The sidebar's confirmation dialog appears only when lowering the LAST designation on a row (the row then has no designated Orchestrator); lowering one of several is dialog-free.
- **Non-goals (Boundaries of #1716)** — no precedence rule among designated sessions, no per-user dimension, no admin role, no change to `issueTriggerLabels` semantics.

## Permission Model (Initial: Open)

- **Create** — any authenticated user may create a shared session.
- **Read** — any authenticated user may view any shared session's state and worker output.
- **Write (stdin)** — any authenticated user may send input to any shared session's worker PTY.
- **Delete** — any authenticated user may delete any shared session they can see. **This is an intentional consequence of the open model and a real operational risk worth naming.** Today's session-delete handler (`packages/server/src/routes/sessions.ts:88`) has no ownership guard, so the policy described here is what already happens — the design does not introduce the risk, it acknowledges it. Mitigating it (e.g., restricting deletion to the original `initiated_by` user, or to operators) is a follow-up that fits naturally with the deferred `participants` table; it is not in scope for the initial implementation.

### Artifacts and bookmarks owned by a shared account

Artifacts and bookmarks created by a shared session belong to the shared account (`user_id` = the shared account's `users.id`). The same open rule applies to them: a row owned by a **registered** shared account is visible in the list of, and deletable by, every authenticated user. A row owned by any other person stays out of the lists and keeps returning 403 (REST) / the not-owner error (MCP) on delete. Membership is read from the live shared-account registry on every request (a registered account whose OS user no longer resolves still counts), and the scope is applied in the SQL query, never as a post-fetch filter. With no registered shared account (including `AUTH_MODE=none`) behaviour is identical to the personal-only rule. The single writer of the rule is `packages/server/src/lib/shared-account-item-access.ts`.

| Operation | UI | REST | MCP |
|---|---|---|---|
| List artifacts / bookmarks | do: existing pages and session panels, unchanged components, more rows | do: `GET /api/artifacts`, `GET /api/bookmarks`, with and without `?sessionId=` | not here: no list tool exists for either |
| Delete artifact / bookmark | do: existing delete controls | do: `DELETE /api/artifacts/:id`, `DELETE /api/bookmarks/:id` | do: `delete_html_artifact`, `delete_bookmark` |
| Create artifact | not here: agents create artifacts | not here: no REST create exists | do: `create_html_artifact`, unchanged |
| Update artifact | not here: agents update artifacts | not here: no REST update exists | do: `update_html_artifact`, unchanged; an agent in the shared session already matches the owner |
| Create bookmark | do: unchanged, attributed to the logged-in user | do: `POST /api/bookmarks`, unchanged | do: `create_bookmark`, unchanged |
| Notification feed entry for a shared artifact | not here: the feed is personal by an owner decision of 2026-08-18 (`docs/design/notification-center.md` section 8) | not here: same reason | not here: no notification tool exists |

No user-facing component is added or moved. See [`html-artifacts.md`](html-artifacts.md) §7a.

This open model matches the "small-team coordination hub" usage described in `docs/strategy/strategy-overview.md` §5 (small-team orchestration). Participant restrictions, role-based access, and admin-only creation can be layered on later via a `sessions.visibility` / `participants` table extension — out of scope for the initial design.

## Converting a Personal Session to a Shared Session

A personal session cannot otherwise be handed to the team: starting a new shared session on the same branch loses the link to the session's TODOs, memo, timers and artifacts. `POST /api/sessions/:id/convert-to-shared` keeps the session id and changes the owner to the shared account bound to the session's repository (`repositories.shared_account_user_id`). "Shared account" below always means that bound account. The browser entry point is the session settings menu item "Convert to shared session..." with a confirmation dialog (Issue [#2385](https://github.com/ms2sato/agent-console/issues/2385)); for a session with an agent worker the dialog starts a [prepare step](#preparing), and the conversion is started from its banner. It relies on the team-wide visibility rule of [Artifacts and bookmarks owned by a shared account](#artifacts-and-bookmarks-owned-by-a-shared-account): without it, moved artifacts would vanish from every team member's list.

Owner decisions (2026-12-11): output already stored on the server stays visible; past artifacts move; there is no shared-to-personal conversion in this version. Owner decision (2026-12-12), which replaces the earlier "start a new conversation from the session memo": the point of a conversion is that only the account changes and the work goes on, so **the agent's conversation itself is carried over**, and it is acceptable that the team can read it. The session memo is only a backup.

### Who may convert

Checked in this order, and the first failure wins:

1. `AUTH_MODE` is `multi-user`, otherwise 400.
2. The caller is exactly `session.createdBy`, otherwise 403. This is stricter than `canOperateSession`.
3. `session.createdBy` is not already a registered shared account, otherwise an explicit "already shared" error.
4. The session is a worktree session, otherwise 400. Quick sessions cannot be shared.
5. The repository has a bound shared account and its registry entry is resolvable, otherwise 400. The binding captured here is checked again inside the commit transaction (see the Sequence), because the repository can be rebound while the conversion pauses and copies.

On success `initiated_by` becomes the converting user.

### Refused before anything is paused

Each leaves the session running and nothing changed. A refusal is a 400 with its reason: the session as it is cannot be converted. A look-up that could not be run (the previous owner's account, their transcripts) is not the caller's mistake: it is a 409 with its reason, like every [failure that leaves the ownership unchanged](#failures-that-leave-the-ownership-unchanged).

- The session has a conditional wakeup.
- The session has a `run_process` process that is running or being started. A pause does not stop these, so one would keep running as the previous owner in a worktree the whole team can write. A process an agent backgrounds inside its own terminal is invisible to the server.
- A terminal agent has no recorded conversation id, or its continue command does not take `{{conversationId}}`: it cannot be resumed by id.
- A terminal agent's conversation cannot be told, from the running CLI's record or from the transcripts (see [Which conversation](#which-conversation)).
- A Claude config directory cannot be told or cannot be copied between (see [Claude config directories](#claude-config-directories)). These are a 409.

### Preparing

Before a session with an agent worker is converted from the browser, its agent is asked to stop, reversibly, what the conversion cannot take over (background processes, conditional wakeups), keeping enough in the session memo to restart it. Nothing about the conversion is final at this point: it can be cancelled.

**State.** The server keeps one entry per session, in memory only: when it started, the worker it is addressed to (the same recipient as the conversion's [messages](#messages-to-the-agent)) and whether that worker has replied to the request. A session with no agent worker never has an entry, and its dialog converts directly. `ready` is true when the worker has replied and the session has no conditional wakeup and no `run_process` process that is running or being started. The counts are read on every read and never stored.

**An entry lives with its worker.** It is kept only while the worker it is addressed to keeps its id, type and agent (or embedded-agent definition). Deleting that worker, restarting it as an embedded agent, restarting an embedded one as a terminal agent or with another definition, and restarting it with another agent end the entry at once, also when the restart fails after the worker was replaced. No not-completed message is sent. A restart of the same agent keeps it, and so does a pause.

**When the worker counts as having replied.** The rule depends on the worker's kind. Once true it stays true until the entry is removed, and there is no timeout.

- **Terminal agent worker.** After the request's Enter has been written to the PTY, the worker has replied once PTY output has been seen after that Enter, then there has been no output for the quiet time, and the activity detector is not at `asking` (waiting for an answer) at that moment. Output from before the Enter never counts, and neither does the absence of any output. If the detector says `asking`, the rule is applied again after the next output and quiet time. A reminder resets nothing: its Enter is one more point to start from. The server listens to the worker's output only while the entry exists and the rule has not been met; it stops on reply, cancel, a conversion past the pause, session deletion and worker exit. The detector's `active` state is not used, because it needs a rate of output (20 chunks in 2 seconds) that a short or fast reply does not reach.
  - The quiet time is 3 seconds (`TERMINAL_REPLY_QUIET_MS`). Measured on the real Claude Code CLI, the longest gap between output chunks was 458 ms while it waited for the model and about 970 ms while it streamed. A real response that starts and then pauses for 3 seconds or more was not measured; that is the case in which the worker is marked ready early.
- **Embedded agent worker.** Only state-change events count; the worker's current state is never read. It reports `active` and `idle`. The first `active` received after the entry exists and the prepare message has been handed to delivery records that the worker was active, and an `idle` counts only after that. An earlier `idle` is ignored, which covers the end of a turn that was running when the message was queued. The engine's `idle` is exact per turn, not per process: the `idle` reported while its process is being stopped (pause, restart, idle eviction; a stopped loop cancels its turn and still reports that turn's `idle`) or as it goes away (exit) is not a reply. The server knows it by a stop being in progress or the process being gone when it is reported, drops what it had counted, and counts again only from the next hand-off of a message about the prepare (the reminder).

**Removal.** The entry is removed when the prepare is cancelled, when a conversion of the session gets past the pause (whatever its outcome, including a 5xx), when the session is deleted, when its worker changes (above), and when the server restarts. It is kept when a conversion is refused before the pause, so that the cause can be fixed and the conversion tried again. Every conversion that resumes the session, completed or not, stops showing the entry before that resume: the resume publishes none and no automatic reminder is sent. The entry itself is removed when the request ends.

**REST.** All three routes are authorized like the conversion (the session's owner only).

- `POST /api/sessions/:id/convert-to-shared/prepare` answers the conversion's static refusals (quick session, unbound account, `AUTH_MODE`, already shared, no resumable conversation id) with the same status and reason. It does not refuse for wakeups or `run_process` processes, which are what preparing resolves. A paused session is refused with 400 "resume the session first". A session with no agent worker answers 200 with `prepareForConversion: null`, creates no entry and sends nothing. Otherwise it creates the entry and sends the prepare message; a second call while the entry exists changes nothing and sends nothing (200, same state), and concurrent calls share one run. When that worker is [held or being restarted](#holding-the-completion-message), so that the message would be stored instead of typed, the request is a 409 `conversion_prepare_failed` "the agent is not ready: answer the prompt in the terminal first": nothing is stored or withdrawn and no entry is created.
- `POST .../prepare/remind` sends the reminder to the entry's worker through the same delivery as the prepare message. It does not reset the entry or what it has recorded, so an event after the original hand-off still counts. A reminder that cannot be delivered hands nothing over: when no hand-off stood before it, none stands after it. There is no limit on how often. Without an entry it is a 409 `conversion_prepare_failed` "no prepare is in progress". While the entry's worker is held or being restarted it is a 409 `conversion_prepare_failed` "the agent is not ready: answer the prompt in the terminal first": nothing is stored or withdrawn and the entry is unchanged.
- `DELETE .../prepare` removes the entry and sends the cancel message; without an entry it answers 200 and sends nothing.

**When the prepared worker comes back.** After a session resume, a restart with the same agent or definition, or a bulk restart, the server sends the reminder once when the prepared worker comes back; never on a timer. It is sent only if the entry is shown, has no reply yet and is still addressed to the worker that came back. A terminal agent is sent it once it is ready: at a resume, after the digest of what arrived while paused and a short pause, so that the two Enters cannot merge. A worker replaced or given another terminal meanwhile is not sent it (its own return sends its own). This send takes no lifecycle lock, since it can fall inside a resume or a conversion that holds it; a send that a pause overtakes or that fails is logged and changes nothing. The reply watch is never restarted without a message: a new terminal's startup output is not a reply. It is not sent to a worker that is held (see the limits), and no error is returned to anyone.

**The Enter of a live notification** is written only to the terminal that took its text. When the worker was restarted in between, no Enter is written and no reply watch starts.

Each takes the session's lifecycle lock for its run: while a resume, a conversion, a deletion or another of these is in progress, it is a 409 `session_conversion_conflict`. `POST .../convert-to-shared` does not require a prepare: only the browser waits for `ready`.

**A message that could not be delivered.** Delivery has the same time bound as the conversion's own messages. When the prepare message fails or runs out of time, the request is a 409 `conversion_prepare_failed` with the reason, no entry remains, nothing was broadcast, and no later message is owed. The entry is not shown to any client until the message is delivered. A reminder that cannot be delivered is the same 409, and the entry is kept. A cancel message that cannot be delivered is logged as an error; the entry is removed and the answer is 200.

The server never reads the agent's reply: `ready` is decided only as above.

**Wire.** The session carries `prepareForConversion: { startedAt, workerId, wakeupCount, runProcessCount, ready } | null`, and is broadcast on every change of the entry, of `ready` or of a count.

**Banner.** The session page shows a non-modal banner to every viewer while the entry exists, and the terminal stays usable: the request was sent, the worker's activity state (the server's `active`, `idle` or `asking` as it is; the line is hidden while the state is unknown), both counts, and whether it is ready. Convert, Cancel and "Ask the agent again" are shown under the same rule as the menu item, and Convert is enabled only when ready. While it is not ready the banner also says "Waiting for the agent to finish preparing." and offers the button "Ask the agent again", which sends the reminder; the button is disabled while that request is pending and when ready, and a failure shows its reason in the banner. While the conversion request is pending the banner shows one in-progress state and no Cancel; there is no step-level progress. The outcome is shown with the same texts as before (see [Response and status codes](#response-and-status-codes)). After a refusal before the pause the banner stays, with the reason. "Close" dismisses an outcome the banner shows once the entry is gone; the outcome is client state only and is not restored after a reload. A reload restores the banner from the session's wire field.

**Dialog.** For a session with an agent worker the confirmation dialog says "The agent is first asked to stop background processes and delete conditional wakeups. You can cancel before converting." in place of its line about cancelled conditional wakeups, and confirming calls prepare and closes it. When prepare answers `prepareForConversion: null`, the dialog stays open in its no-agent form and converts on a second confirmation.

**Known limits.**

- A server restart loses the entry and the banner; preparing again sends the request again, and no not-completed message is sent for the lost one.
- A terminal agent that is silent for the quiet time while still working (a long tool run that prints nothing, or a wait that the detector does not classify as `asking`) is marked ready early. The wakeup and process counts still gate `ready`, and the conversion refuses while either exists.
- Text the user types in the terminal counts as output; harmless as long as the agent starts printing at once.
- When the prepared worker comes back held (a folder prompt is waiting in its terminal), the reminder is not sent; after answering the prompt, press "Ask the agent again".
- A prepare pressed while the prepared worker is being switched to another agent is ended when the switch finishes; the user presses it again.
- An embedded worker that has not replied and whose process is stopped or ends (idle eviction included) is not ready until a message about the prepare is handed to it again: after idle eviction, press "Ask the agent again".
- When the cancel message cannot be delivered, the agent is not told that the conversion was cancelled.
- Prepare and the reminder check for a held or restarting worker before the message is written. A restart that marks the worker while the message file is being written still ends in storing and then withdrawing the message (409 "the session is not running").
- The cancel message and the not-completed message to a held worker are, on purpose, still stored and typed on release.
- A delivery that ran out of time cannot be withdrawn from the worker: the agent may still receive the message.
- A reminder that ran out of time counts as not handed over: an embedded agent that still receives it and replies is not ready until "Ask the agent again" is pressed, when no earlier hand-off stood.
- An embedded agent with other messages queued ahead of the request is marked ready by the turn on one of them, before the request is handled.
- The completion message of a successful conversion goes to the recipient chosen at conversion time. An embedded agent worker added between preparing and converting receives it, not the worker that was asked to prepare.
- In every case the wakeup and process counts still gate `ready`, and the conversion still refuses while either exists.
- A terminal agent that answers a question during preparing and then prints less than the detector's window (about 500 characters) is still read as `asking`, so the session stays not ready until there is more output; "Ask the agent again" gets it going, because the reminder and the reply to it add output.

### Sequence

The conversion verifies first and commits second: nothing about the session changes until the shared account is shown to hold the conversation.

1. Read which conversation each running terminal CLI is in (only possible while it runs), refuse if any terminal agent's conversation cannot be told, [read the records again](#which-conversation), then pause the session if it is running.
2. Snapshot the exact previous values: session `createdBy`, `initiatedBy`, `initialPrompt`, `initialPromptDelivered`; per agent or embedded worker `sdkSessionId` and `deliverInitialPromptOnActivation`; and the ids of the artifacts and bookmarks to move.
3. **Carry the conversation over** for every agent and embedded worker: clear what an earlier attempt left, resolve the conversation again now that nothing writes to it, copy it to the shared account and verify it there (see [Carrying the conversation over](#carrying-the-conversation-over)). One failure fails the whole conversion.
4. Establish the shared account's `safe.directory` entry for the worktree, strictly (a failure fails the conversion), then **copy** (not move) each artifact file to the shared account's directory. Only rows with this `source_session_id` and a `user_id` equal to the previous owner are eligible. A copy whose destination exists is skipped.
5. One DB transaction: update the session with a compare-and-set (`WHERE id = ? AND created_by = ?`), reassign the artifact and bookmark rows, and write each worker's `sdkSessionId` (the id of the conversation that was carried). In the same transaction, before any write, the repository's `shared_account_user_id` is read and must still equal the account captured at authorization, otherwise the request fails with the same conflict error as a lost race and the transaction rolls back. The `run_process` processes of the session are also counted again: the pause stops the session's own agents, but another session's caller can have started one since, and that fails the conversion too. Initial-prompt fields are written only for a terminal recipient with no conversation yet.
6. After commit: delete the old artifact files, cancel the session's conditional wakeups (queried at this point; the response reports the set actually cancelled), and queue the [completion message](#messages-to-the-agent) while the session is still paused.
7. Resume as the shared account, which delivers what was queued. Once the conversion stands, the copy's staging directories and its manifest are removed.

**A failure before the commit** changes no row, with one exception. Once the session is paused, each worker whose carried conversation id, or else the id read from its running CLI, differs from its stored one gets that id, before the session is resumed, so that the previous owner resumes the conversation they were in when the session was paused (the invariant under **Resume failure** below holds here too). Only that column is written, and a worker's row only while the previous owner still owns the session and the row still holds the id that was read before the pause, so an id written since is not overwritten. The workers are written in one transaction: all of them or none. A worker nothing was carried or read for keeps its stored id, and what was only read never replaces the mark to start a new conversation. A failed write is logged as a warning and changes neither the resume nor what the request answers; one that outlasts its bound may still commit afterwards, under the same conditions. A failure before the pause writes nothing: see [Known limits](#which-conversation). What this conversion wrote is removed: the copied conversation files, the artifact copies it made, and the `safe.directory` entry if it added it (an entry that was already there stays; the command that adds it reports whether it did). The session is resumed as the previous owner and the request fails with the reason. There is no outcome value: `rolled-back` means that ownership was changed and reverted.

#### Failures that leave the ownership unchanged

A failure after which the server knows the ownership did not change is a 409 with its reason (`ConversionNotCompletedError`, or the conflict error for a race), including when the session could not be resumed afterwards, which the reason then says. The server logs it at error with the underlying cause. The response carries the code `conversion_not_completed` for this error, the reason as `error`, and `runningAsPreviousOwner`: whether the session is running under the previous owner as the failure is reported (`false` means it is paused). Of the steps before and including the commit, a 5xx without an `outcome` is left for the case where the server does not know whether the commit happened: the commit threw and the session's row no longer names the previous owner, or cannot be read. The steps after the commit are not covered by this: one that throws there can still answer 500 although the commit happened.

**Lost race.** When the compare-and-set updates zero rows, the request returns a conflict error. When the session is by then owned by the same shared account, the winner copied to the same paths, so nothing is removed.

**Resume failure.** The snapshot is written back for exactly the recorded ids, never from a new query, with one exception: a worker whose conversation was carried keeps the conversation id the commit wrote for it, so that the previous owner resumes the conversation they were in when the session was paused, also after a `/clear` or `/resume` that the stored id had not followed. A worker the commit marked to start a new conversation, and one for which nothing was carried, gets the snapshot's id back; for the first that equals an ordinary pause and resume. This rests on an invariant: the carry-over never deletes or rewrites a transcript under the previous owner, and what it removes is only what it wrote under the shared account. Artifact files are copied back before their rows are reassigned; then the queued completion message, the conversation files and artifact copies this conversion wrote in the shared account are removed (an artifact copy that was already there stays), and the session resumes as the previous owner. The completion message is stored before the resume under the shared account starts, and withdrawn before the resume as the previous owner starts. Cancelled wakeups are not restored, and the response says so. If that second resume also fails, the response reports that ownership was reverted and the session is paused. If the revert itself fails, the copies and the queued message are kept, because the session still belongs to the shared account. A resume that succeeds while the CLI inside a worker fails its own `--resume` is not visible to the server: ownership stays with the shared account and the CLI's own error is what the terminal shows.

**Server stops midway.** Before the commit, files already copied stay in the shared account, and the next conversion of that session clears them (see [Leftover copies](#leftover-copies)). After the commit, an ordinary resume resumes the carried conversation, because the workers' ids were committed with the ownership, and delivers the completion message if it was queued, because queued messages are persisted.

### Carrying the conversation over

No step runs as root and nothing is `chown`ed. The previous owner's files are read with `tar` as the previous owner and streamed into the shared account (one elevated process's stdout into the other's stdin, never held in server memory). Each side's paths are under its own [Claude config directory](#claude-config-directories), called the Claude home below. The archive is unpacked into a staging directory first: an entry that is a symlink, a hard link, absolute, contains `..` or lies outside the conversation's files is refused, and an existing destination is never overwritten: each file is put in place by hard-linking it from the staging directory with `link`, which fails when the name is taken, including by a directory. Nothing is installed or removed through a symbolic link: when a directory above a destination, below the Claude home itself, is one, the copy is refused, naming the linked path, before anything is installed, and a later removal leaves what lies behind it, keeping the manifest and the staging directory. An entry with a setuid or sticky bit, or a file with the setgid bit, is refused, naming it: `tar -p` keeps those bits even for an unprivileged extractor. A directory's setgid bit is accepted, because a directory gets it from a setgid parent, which production data directories are. Group and other write bits are dropped rather than refused, because a umask of `002` gives ordinary files a group write bit. The other mode bits are preserved; directories created on the way to a destination are `0700`. The previous owner's originals stay.

| Worker | What is carried | Verification, as the shared account |
|---|---|---|
| Claude Code (terminal) | the conversation's files | the copied transcript is readable, its last line is complete JSON, and it carries the expected session id |
| Embedded, claude-sdk engine | the conversation's files | the SDK's own lookup answers that it found the session (run by the embedded-agent entry, the same build the server spawns) |
| Embedded, openai-api engine | nothing; it is rebuilt from the server transcript | none |

**Files of one conversation.** The transcript `projects/<dir>/<id>.jsonl` and, when present, `projects/<dir>/<id>/`, `file-history/<id>/`, `tasks/<id>/`, the `todos/` entries of that id, and only those `shell-snapshots/` files the transcript names. `<dir>` is the directory name found under the previous owner, mirrored under the same name. The project directory is never copied or removed as a whole, because it holds other conversations and the auto-memory. Removal takes away only what this run installed.

#### Claude config directories

Every path the conversion reads or writes (transcripts, file history, the running CLI's record, what is installed and removed) is under a directory resolved per account and per kind of worker before the pause: `CLAUDE_CONFIG_DIR` as that account's worker of this session would get it, else `<home>/.claude`. No script decides it for itself.

- **Terminal agent.** A PTY is spawned through the same path as the agent worker's, with the environment variables the worker gets (the repository's, under those of the agent's command template; the template expansion yields none today), and its shell is asked. What the login profile, the shell's startup file and the repository variables do to each other is therefore whatever it is for the worker; none of those rules is restated in the conversion.
- **Embedded, claude-sdk engine.** Asked in the account's login environment. Repository variables are not given to embedded subprocesses, so they play no part.
- **Refused before the pause**, with the reason: the value cannot be read in time or the shell fails; it is not an absolute path; both accounts resolve to the same directory (compared as physical paths); the shared account's directory does not exist or is not owned by it; a running CLI's record is found in another directory than the one resolved for its owner. For that last one the directories named by the environments of the PTY's processes, and `~/.claude`, are searched as well, so that such a CLI is not taken for no CLI.
- A command of a custom agent definition that sets `CLAUDE_CONFIG_DIR` itself is not seen by the resolution. While its CLI runs, the last refusal catches it; a paused session of such an agent is not detected.
- The manifest of [leftover copies](#leftover-copies) records the directory of each destination.

#### Leftover copies

A server that stops between the first copy and the commit must not leave a session unconvertible until someone deletes files by hand as another account.

- **Write-ahead manifest.** Before any destination is created, the server appends it to a manifest in its own data directory (`conversion-manifests/<sessionId>.jsonl`: session id, attempt id, the receiving account, the staging directory and the destination). It is the server's own record; where the data directory is group-writable and setgid, as in production, that is not a guarantee that no member of the group can change it, which is why a line that is not exactly an entry is skipped. No marker is put inside the copies, where an agent could forge or copy one.
- **The next conversion of that session**, once no copy of an earlier attempt may still be running (below), removes what its manifest lists, as the shared account, then removes the manifest and continues. If that removal cannot be run, the conversion fails and the manifest stays.
- **Never after the commit.** Destinations are removed only while the session's row still names the previous owner, read right before each removal. Once it names the shared account, what was installed is that account's live conversation: only the staging directory and the manifest go.
- **Listed is not the same as installed.** The manifest is written before the copy, so a listed destination may never have been created by it, for example when something else took the name and the copy then stopped. A destination is removed only when it is the same file as its counterpart in that attempt's staging directory. The staging directory therefore stays until the conversion stands (or until the cleanup removes it together with what it installed). Anything else at a listed path, and any destination no manifest lists, stays and makes the conversion refuse.
- **A copy is live until its process group is gone.** A copy has two processes, one archiving and one extracting. The server holds only the elevation wrapper of each, whose exit says nothing about what it started, so each command runs as the leader of its own process group (`setsid -w`, which also waits when it has to fork) and names that group on a line of its stderr marked for that one copy (`ac-copy-pgid:<marker>:<n>`), written before it does anything else; the server makes a new random marker for each process. The line is looked for among the first 64 KiB of stderr for 5 s, as a login profile or the elevation tool may write before it; other lines, lines of another marker and lines longer than 4 KiB are passed over. The manifest records `copy-spawning` before a side is started, `copy-started` with the group before any data is passed to the receiving side, and `copy-ended` only once a check of the group, run as that side's account, answers that there is no such process. Nothing else counts as ended: not the wrapper's exit, and not a kill that returned. A group that outlives its wrapper is killed and checked again. A side whose line is not found within those bounds is given no data and ends the conversion, and since no group is known, its processes are looked for instead. The wrapper of each side is spawned as the leader of a session of its own, so after the wrapper is killed the server lists the processes, as that side's account, and kills every live one that is in the wrapper's session, has the marker in its command line, or is in a session led by one that has it, until a listing shows none. A listing that shows none makes this an ordinary failure of the attempt, with nothing left to clean; if that is not reached within 5 s (the processes cannot be listed, or one survives the kill), it is a stop that was not confirmed. The check cannot see a process that a login profile put into a session of its own, nor a command of the copy left in the copy's session if the copy's shell had already ended before the first listing; it also relies on the elevation tool not moving the command to another session when it runs without a terminal. A copy that transferred everything but left a group unconfirmed fails the conversion too. The next attempt cleans only when every recorded copy has a recorded end or its group is gone, so a server stopped during a copy recovers by itself. While a group is alive, or cannot be checked, the conversion is refused (retry later) and nothing is removed. A copy that an earlier attempt left recorded without a group needs an administrator, since its wrapper's session is no longer known: the server creates the marker file below and records that copy as handed over, so that the same one step recovers it.
- **A stop that was not confirmed needs an administrator.** That attempt removes nothing, the server creates a marker file beside the manifest (`conversion-manifests/<sessionId>.stop-unconfirmed`) and logs an error with the session id, both paths, the process groups and why each was not confirmed. While that file exists, every conversion of the session is refused, before the pause, with its own reason (an administrator must confirm that no copy is still running and remove only that file), whether or not a manifest is there, and the session keeps running under its owner. After the administrator removes it, the next attempt cleans what the manifest lists and continues. If writing the marker fails, only the error log says so; the next attempt judges a copy with a recorded group by that group, and marks one without a group then.
- The manifest is removed when the conversion stands, and after a cleanup that removed everything it lists. Empty directories left behind do not count as an existing destination.

#### Which conversation

For a terminal agent the stored id is not necessarily the current one. A missing link between two transcripts does not show that there is no successor: `/clear` does not record one under every condition. The id is therefore resolved in this order, and nothing is ever chosen because it is the newest.

1. **The running CLI's own record**, `<claude home>/sessions/<pid>.json`, read before the pause (the file is removed when the process exits). It is accepted when its `pid` is alive and in the worker's process tree, `procStart` equals field 22 of `/proc/<pid>/stat`, and `cwd` is the worker's cwd. Its `sessionId` is then carried, whether or not it equals the stored id. A record with `status: "waiting"` and `waitingFor: "dialog open"` (the `/resume` picker, for example) refuses the conversion: close the dialog and retry. Any other status is accepted. When more than one unrelated Claude process runs in the worker's terminal, the conversion is refused. A process below one that has a record file, whether or not that record is accepted, is a `claude` that CLI started and is never taken as the worker's (a file whose `procStart` is another process's is a leftover and does not count).
2. **A `/clear` link.** Without an accepted record, a `derived-from` line with `via: "clear"` in a sibling transcript is followed from the stored id to the end of the chain. `via: "subprocess"` and self-references are not successors. Anything that leaves the end uncertain (another link type, two successors, a cycle, an unreadable or malformed sibling, more than one transcript with the id) ends the conversion.
3. **No unexplained newer conversation.** The stored id (or the end of its chain) is carried only if no top-level transcript in the project directory has a later last entry than it (or, when it has no file, than the worker's creation), other than another worker's stored id and `subprocess` children. An entry's time is its top-level `timestamp`; times nested inside an entry are not looked at. A transcript with no timed entry counts as newer, and one that cannot be read ends the conversion. The id another worker's running CLI records counts as that worker's too. The worker's creation is the `created_at` of its row, which is earlier than the start of the current process for a worker that has been restarted or resumed: this widens what counts as unexplained, so it refuses more, never less. Otherwise the conversion ends: the conversation may have moved and cannot be identified. A CLI records the physical path of its working directory, so where the session's path goes through a symbolic link, the search for entries, here and for conversations started since, takes both the stored path and the physical one, resolved under the previous owner's account. When it cannot be resolved, the conversion is refused before the pause; it never starts a new conversation for that reason.

When steps 2 and 3 run again after the pause was requested, a transcript whose first entry is later than that request is ignored: it is neither a successor nor an unexplained one. It comes from the shutdown itself (a session-end hook that runs `claude` writes one, with no `subprocess` record).

**The same record outside a conversion.** A pause and a continuing restart read it too, through the same module (`services/agents/current-conversation.ts`), for the built-in Claude Code agent only and with their own 5 s bound:

| Trigger | Asked | Stored id |
|---|---|---|
| Ownership conversion, before the pause | each running terminal CLI, any agent resumed by id | carried, as above |
| Pause (MCP, UI) | before the stop, each agent worker with a terminal | the current one if known |
| Pause inside an ownership conversion | not asked, the conversion reads by itself | if the conversion fails after it, the one carried or read |
| Restart that continues the conversation | before the stop | the current one if known |
| Restart to a new conversation or another agent | no | as that restart sets it |
| Server shutdown, start, resume | no | the stored one |

Known limit: when the CLI ends by itself between the question and the answer, nothing is written.

A custom agent keeps the stored id outside a conversion. Server shutdown asks nothing: a service restart stops the CLI at the same moment, and the shutdown must not wait.

**Read again right before the pause.** The records of all running CLIs are read a second time as the last step before the pause is requested: all of them first, then the pause, with nothing else in between. The conversion is refused, with nothing paused, when a conversation was switched, a record is gone or no longer matches its process (its id, its start time or its cwd), a dialog is open, a record cannot be read, or a worker that had no record has one now. The server logs how long this read took.

**Started while the conversion was starting.** After the pause and before anything is copied, the previous owner's project directory is listed once. A top-level transcript whose first entry is later than the moment the running CLIs' records were about to be read (also the moment used when no record is accepted), and not later than the moment the pause was requested, ends the conversion with a request to retry, unless it is a conversation being carried or a `subprocess` child. The first entry is used rather than the modification time, so a conversation that already existed and is still being written does not count. A conversation started after the pause was requested comes from the shutdown itself (a `/clear` needs a running CLI) and is ignored here. All these times come from the host's system clock, which the CLI and the server share.

**No conversation yet.** A terminal agent has never been spoken to when the resolved id has no transcript and step 3 finds no unexplained one: it starts fresh (see the sentinel below) and, if it is the recipient, the completion message is its first prompt, followed by the session's original prompt if that is still undelivered. An embedded claude-sdk worker without an id has no conversation either; with an id whose transcript is missing, the conversion ends. An embedded worker's id follows the SDK's own session events, so steps 1 to 3 do not apply to it.

**Fresh-start sentinel.** A `null` id on a terminal agent is not safe to start fresh with: with the `continue` intent it renders `-c`, which could attach to an unrelated conversation of the shared account. A worker with no conversation therefore gets a reserved sentinel string in the existing `sdk_session_id` column. No DDL is involved.

- **One shared check** turns the sentinel into a fresh start. Every terminal-agent activation path ends in `WorkerManager.activateAgentWorkerPty`, so the check lives there and no call site is patched.
- The sentinel must never reach a rendered command, as `--resume`, `--session-id` or otherwise. It is replaced by a real id on activation.
- Resume-style callers resolve `continue` and pass no `initialPrompt`. The check therefore re-resolves the startup intent as a fresh start from the session's own prompt state. **Only `resolveStartupIntent` decides whether anything is delivered; the sentinel check in `activateAgentWorkerPty` merely corrects the intent and the `initialPrompt` it was handed.** The effective prompt after the correction is the session's own prompt only when that resolution is `deliver-initial-prompt`, and `undefined` otherwise. The whole correction sits inside the branch that has found the sentinel; "no `initialPrompt` was handed" means `undefined` or `null` only, never an empty string. A restart carries the sentinel into the new worker object (`restartAgentWorker`) and the activation that follows resolves it.
- Workers with a `null` id that were never converted behave as before.

**Known limits.**

- The per-project auto-memory is not carried.
- A conversation that someone else starts in the same directory while the conversion is starting (a manually launched `claude`) refuses the conversion once; the retry succeeds.
- A `/clear` or `/resume` typed after the second read of the running CLI's record and before the process stops is not seen.
- Known limit: a conversion can be refused ("may have moved and cannot be identified") when one agent worker of the session left a conversation with `/clear` and another agent worker in the same folder has no readable record of its own (its CLI has ended, or it has not taken a turn since its start or its own `/clear`) and has been silent since before the left conversation's last entry. Nothing is lost. If that other worker's CLI is running, send it one message; if it has ended, restart it and send it one message. Then convert again.
- The CLI's record is an undocumented file and reading it needs `/proc`. Without it (another shape, no `/proc`) steps 2 and 3 decide, and a conversation switched with `/resume` to an earlier one then carries the recorded conversation.
- An embedded claude-sdk worker converted between a `/clear` and its next turn carries the conversation from before the `/clear`, because the new id is reported with the next turn.
- A queued message whose delivery fails or takes too long is withdrawn, logged as an error and not retried: the agent may continue without being told that its account changed. The outcome of the conversion stays what it was.
- Storing and withdrawing a queued message are each bounded. When a bound expires, the write may still finish after the session has resumed, so a completion message may still arrive after a conversion was rolled back.
- The shared account's `safe.directory` entry stays after a rollback that follows the commit (a resume failure); only a failure before the commit removes it.
- Writes to an account's global git config take turns within one server process only. Where two server processes use the same shared account for the same worktree path, a conversion that fails in one removes the `safe.directory` entry it added, which the other may be relying on.
- A conversion that fails before the pause (a look-up failure or a refusal) leaves the stored conversation id as it was. A failure after the pause stores, before the resume, the id that was carried, else the one read from the running CLI, so after a `/clear` or `/resume` the resume as the previous owner opens that conversation. A worker nothing was read or carried for keeps its stored id, and what was only read never replaces the fresh-start marker.
- A conflict met after the pause, when the previous owner no longer owns the session, carries no `runningAsPreviousOwner`, so the dialog says "Nothing was changed by this request. Check the session and try again." This is reachable only when the ownership changes outside the session's lifecycle lock.
- After a crash between the commit and the end of the conversion, the staging directory and the manifest remain indefinitely and are harmless: no live file is removed because of them. Removing them with a sweep at startup is left to a later change.
- The trust dialog is the person's to answer: the completion message is held until the CLI has started the conversation (see [Holding the completion message](#holding-the-completion-message)). The server never records trust on anyone's behalf.

**The trust dialog, measured** (the basis of [Holding the completion message](#holding-the-completion-message)) with Claude Code 2.1.358 on Linux by `scripts/smoke/probe-claude-folder-trust.ts` (stub model, isolated config directory, the server's own spawn path and activity detector). Every row is measured.

The CLI has two dialogs, both with "No, exit" preselected:

- "Trust this folder?", answered yes with "Yes, I trust this folder". It names the folder.
- "Trust this repository?", answered yes with "Yes, I trust this repository". It names the main repository, then the worktree it was "Opened from".

Which one appears (measured with 2.1.358):

| Started in | Trust recorded | Dialog |
|---|---|---|
| a new folder | none | folder |
| a git repository that is not a worktree | none | folder |
| a git worktree | none, or only on the worktree's parent or grandparent, or on the main repository's parent | repository |
| a git worktree | on the worktree, or on its main repository | no dialog |

The repository dialog therefore appears for any untrusted worktree, not only for one with trust on its parent.

| # | Question | Measured |
|---|---|---|
| M1 | `--resume` in an untrusted folder, dialog shown: is there a `sessions/<pid>.json`? | No (polled for 10 s), so there is no `status` or `waitingFor`. Only a `<pid>.<hash>.key` file is there. The conversion's record reader answers `none`. In the trusted folder the same `--resume` writes a record with `status: "idle"` |
| M2 | After answering yes | The record appears after the Enter without a `status` and then has `status: "idle"` (timings observed, not asserted, with 2.1.358: about 30 to 75 ms for the record, 85 to 220 ms for the status). The activity detector reports `asking` while the dialog is shown and `idle` from the Enter that answers it (`check-startup-question.ts`, 2.1.358, both dialogs); that `idle` says only that a key was pressed, not that the CLI has started. The CLI then shows the carried conversation |
| M3 | Trust on an ancestor, plain directory | Trust on the parent or the grandparent covers the child: no dialog |
| M3 | Trust on an ancestor, git worktree | An ancestor of the worktree does not count (parent and grandparent: dialog), nor does the parent of the main repository. Trust on the worktree path or on the **main repository** counts. Answering yes in a worktree records the main repository, not the worktree |
| M4 | Detector state while the dialog is shown | `asking`, 250 to 276 ms after the option text is received, for the folder and the repository dialog (`check-startup-question.ts`, 2.1.358, five runs; see [Start-up question](session-pause-resume.md#start-up-question)). A notice sent then was not typed for 15 s and the CLI was still asking. `waitForWorkerReady` does resolve, long before its cap, with the dialog still shown: the dialog is 1273 bytes of output (measured 2026-12-27), over the 1024-byte floor. Readiness therefore says nothing about the dialog; the record does |
| M5 | Trust recorded for a symlinked path | Recorded for the link path: the dialog is shown, started through the link or through the physical path. Recorded for the physical path: no dialog either way |
| M6 | Answering no (Enter on "No, exit", or Esc) | The CLI exits and the terminal ends with it (the shell exits after the agent's command), no record and no trust are written. A notice that waited is not typed anywhere: it stays stored and is delivered after the next activation (`check-startup-question.ts`) |

Not measured: a plain directory inside a git repository, a bare repository, macOS, and text typed into the dialog. The probe waits 1.5 s before answering: in one run without the wait, the answer produced no record (the cause was not confirmed).

### Holding the completion message

When the shared account has not trusted the repository, the CLI shows a trust dialog on `--resume` (in a worktree, the repository one) with "No, exit" preselected. A message typed with Enter would exit the CLI. The server therefore types the completion message only once the CLI has started the conversation, and never records trust itself (Issue [#2447](https://github.com/ms2sato/agent-console/issues/2447); owner decision 2026-12-13).

**Where the gate applies.** It sits in the flush of deferred notifications (`SessionManager.flushDeferredNotifications`), per worker, for terminal workers of the builtin Claude Code agent, when either:

- the session's stored rows include a conversion message (sender `session-conversion`) and the session's owner is a registered shared account (so a rolled-back notice, delivered to the previous owner, is not gated), or
- the worker already has a hold, or had one that ended without delivery.

Every other flush behaves as before. After `waitForWorkerReady` resolves, the running CLI's record is read as the session's OS user (`readLiveConversation`, with the config directory the worker gets):

| Record | Action |
|---|---|
| `live`, no dialog open | deliver |
| `none`, a dialog open, more than one Claude process, or a record found in another directory | hold; nothing is typed |
| a read failed on a host that supports the check: the config-directory read times out or errors, or the record read errors or returns something unreadable | hold; nothing is typed; the read is tried again |
| the host has no `/proc`, so it cannot support the check at all (decided once, before any read) | deliver, and log a warning; no hold and no todo |

A failed read is never cached. Within one hold a warning is logged for the first failed read and again when the kind changes (`timeout`, `error` or `unreadable`), with the session, the worker and the kind, never a path or a record's contents; the record reader's own warning (the account and the script's error text) follows the same rule. A successful config-directory read may be kept for the life of the hold; the record is read every time.

In a gated flush a row is deleted only after its text was written to the PTY. The held rows of a worker are typed as one digest, the conversion message first and never omitted, then the rest as they arrived. Its text and read-more file say the entries arrived while the agent was waiting for an answer in the terminal, and carry no `pausedAt` / `resumedAt`; the notification kind and the `internal:paused-digest` tag are those of a pause's digest.

**While a worker is held.** Nothing the server would type reaches its PTY. There are three branches, and a hold does not use pause's discard rule:

- **Server notifications** (timers, wakeups, inter-session and inbound messages, todo resolutions, process output, review comments) are stored with the held rows, whatever their kind, and delivered on release. Conversion rows are never evicted by the per-session row cap.
- **A message from the composer** is refused; nothing is typed or stored.
- **A `run_process` response** (`write_process_response`) goes to the process's STDIN only, held or not: there is no echo of it to the worker's PTY.

Keystrokes typed in the terminal are never held.

**While a held-kind worker is being restarted.** When the worker being restarted is a terminal worker of the builtin Claude Code agent and the gate may apply to its session (`mightGate`), the worker is marked from immediately before its old PTY is killed. The mark has two parts, which end at different times:

| Part | What happens to what arrives | Ends |
|---|---|---|
| Refuse | a composer send is refused, as for a held worker | when the restart path has decided: a new hold exists, or no gate applies |
| Store | server notifications are stored, as for a held worker | when the new hold takes over, or, with no gate, when the last stored row has been typed and no store is in flight |

When a new hold is opened, stores still in flight are handed to it. When no gate applies (nothing made the worker held, and the session is not one a shared account owns with a conversion message stored; the host has no `/proc`; or the worker was restarted as another agent), the flush waits for the new CLI to be ready and types each stored row as the notification it was: the conversion message first, then in the order received, with the usual pause after each, deleting each row after it was written. From that decision on, a composer send is typed as for any other worker, also while rows are still being typed. A hold's todo is resolved once they have been typed. The trust hold exists for the builtin Claude Code CLI's folder prompt; another agent receives the message as any notification, as it would have before this feature.

A restart that does not complete after the kill, a failed write, a pause, or the new PTY going away ends the mark and keeps the rows; the worker is then gated again at its next flush or restart. Deleting the worker or the session, and a server shutdown, drop the mark. A second restart of the same worker that stops before its kill leaves that mark alone. One that reaches its kill while the mark is still set takes it over, also when the worker by then runs another agent: the new mark waits for the stores still in flight, and while that mark is set the earlier restart's flush does nothing. When the later restart is over while the earlier flush is still deciding, and it installed its own worker (its mark handed to a hold or replayed to the end), the earlier flush does nothing more: the worker it was started for is no longer the session's worker, and its mark is gone. When the later restart failed after its kill and installed none, the session still holds the earlier worker without a terminal: a hold the earlier flush opens for it ends at once, the rows stay, and the next restart gates again. A later restart cannot mark before the earlier flush has begun, because nothing waits on I/O between the end of a restart and the start of its flush; the entry check in the flush guards that premise.

Ruling log. The folder prompt appears on each builtin Claude Code terminal of
the session at the first resume after a conversion, so `open()` and the restart
path gate with one rule: a shared account owns the session and a conversion
message is stored for any of its workers. A worker added after that flush, with
no hold of its own, is therefore gated too while a sibling's message is stored.
In a session no shared account owns, a stored conversion message gates nothing;
there only a worker that has a hold, or had one that ended without delivery, is
gated again.

**Release.** While a hold exists, the server listens on the worker's post-injection output hook (the set `waitForWorkerReady` counts bytes on). After output followed by 1 s of silence it reads the record again, with at most one read in flight and one queued; this and a worker restart are also when a failed read is tried again. `live` with no dialog delivers the held rows in order and ends the hold. The hold ends without delivery, rows kept, when the PTY goes away (pause, restart, exit) or the server stops. A restart of a worker that was held (including by a hold that ended without delivery), or of any builtin Claude Code worker of a session that a shared account owns while a conversion message is stored for it, flushes that worker again, gated. Deleting a held worker, or restarting it as an embedded agent, ends its hold and withdraws its open todo; restarting it as another terminal agent delivers what is stored instead (above). A deleted session removes its rows and todo, and the record of its holds that ended without delivery. No timer or listener outlives the hold.

**Telling the user.** A held worker with something stored for it has one todo (kind `action`, scope `session`, unassigned), written by the server: "Answer the prompt in the terminal". A held worker with nothing stored has none; a later look creates it if something arrived meanwhile. While the hold's latest read failed, the body ends with one more line: "The server could not check the terminal (<kind>). It checks again when the terminal shows new output." (the wording awaits owner confirmation). The line is removed when a later read succeeds and the hold goes on. Delivery resolves the todo. The conversion's outcome and response are unchanged, and there is no wire or schema change.

| Operation | UI | REST | MCP |
|---|---|---|---|
| Be told the completion message is held | do: the todo (session panel, `/todos`, badge) | not here: the todo routes carry it | not here: the agent has not received the message |
| Send a message from the composer to a held worker | do: refused with "The agent is not ready: answer the prompt in the terminal first. Your message was not sent."; the composer keeps the message | do: `POST /sessions/:id/messages` answers the refusal | n/a |
| A server notification reaches a held worker | not here: it has no control of its own; the todo tells the user the terminal is waiting | do: a review comment is stored and delivered on release | do: `send_session_message` and the other server senders are stored and delivered on release |
| Release the held message | not here: answering the prompt in the terminal releases it; no button | not here: same | not here: same |
| Trust the folder for the shared account | not here: only the person answers, in the terminal | not here: same | not here: same |

**Limits.**

- Without `/proc` nothing is held.
- A restart that switches another agent's worker to the builtin Claude Code agent is not marked while it restarts, unless an earlier restart's mark is still set; when a conversion message is stored, the flush after the restart is still gated.
- A restart of a terminal worker as an embedded agent is not marked. Rows stored for the worker stay stored until the session's next resume delivers them.
- A restart in a session the gate cannot apply to is not marked.
- In a shared session every builtin Claude Code restart is marked: notifications wait for the CLI to be ready, and a composer send is refused until the gate decision.
- If the read fails every time (for example, a broken elevation setup), the hold does not end by itself: the rows stay stored, the todo stays open with the line above, and composer sends stay refused. The user can still type in the terminal. Nothing is delivered automatically after a number of failures, which would type into a dialog the server could not see.
- After a server restart, held rows wait for the next resume or worker restart.
- A held worker with nothing stored has no todo, but a composer send to it is still refused; the refusal text is the only notice.
- If deleting the typed rows fails, no retry is scheduled: the hold, its todo and the composer refusal stay until the next PTY output or a worker restart. Typed rows are not typed again by the same hold (follow-up [#2461](https://github.com/ms2sato/agent-console/issues/2461)).
- A conversion message addressed to an embedded agent is consumed by that agent, and its row is deleted. The terminal workers' gate is told by that row, and the record of holds that ended without delivery is in memory, so after a server restart a later flush or restart does not gate them.

**Time bounds.** The conversion holds the session's lifecycle lock, so a hang would block every resume until a server restart. Every wait it adds is bounded, and exceeding a bound is a failed step.

| Wait | Bound | On expiry |
|---|---|---|
| Looking up the previous owner's account | 10 s | conversion ends, nothing changed |
| Reading the running CLIs' records (before the pause) | 30 s | the record is treated as unreadable |
| Each locate, scan, transcript-time, listing, existing-file and terminal verification script | 30 s | conversion ends; the process tree is killed |
| The line in which a copy process names its process group | 5 s, 64 KiB of stderr | conversion ends; the side's processes are killed, and an administrator is needed only if none being left is not confirmed |
| One archive-and-extract pair, with the recording of its two processes | 120 s | conversion ends; both process groups are killed and their stdin closed |
| Confirming that a killed copy has ended (a group counts as gone only when the check ran and found no such process) | 5 s | nothing the attempt copied is removed, and it is logged; the manifest records it (see [Leftover copies](#leftover-copies)) |
| The embedded probe process | 30 s | conversion ends; the process tree is killed |
| Each cleanup script | 30 s | logged; the copies may remain in the shared account until the next attempt clears them |
| Adding and removing the `safe.directory` entry | 10 s per run | adding: conversion ends; removing: logged |
| The owner check before cleanup | 10 s | the copies are kept |
| Writing the carried conversation ids after a failure before the commit | 10 s | logged as a warning; the session is resumed |
| Queueing a message | 60 s | logged as an error; the message is withdrawn, so that it is not published later |

Adding or removing a `safe.directory` entry writes an account's global git config, which two writers cannot do at once. Every such write the server makes (the conversion's, its rollback's, worktree creation's, and repository registration's for the server's own account) takes turns per OS account, and is tried again up to three times when git reports the config file locked (a writer outside the server). A write that timed out is not tried again. Three smokes also write an account's global git config, outside these turns: `scripts/smoke/check-asrt-docker-socket-and-git-protection.ts` adds `safe.directory` entries, and `scripts/smoke/check-conversion-conversation-carry-over.ts` and `scripts/smoke/check-conversion-trust-hold.ts` remove those their runs added. A write can therefore wait for the ones ahead of it. Only the conversion's addition treats a failure as fatal; worktree creation and registration log it and go on, as before.

The resume calls themselves and the artifact file copies have no bound of their own.

### Messages to the agent

Each goes to exactly one worker: the first-created agent worker, with an embedded agent preferred if both kinds exist. It is never part of a spawn command or a continue template. The prepare, reminder and cancel messages are sent to the running worker, the same way as a message sent with `send_session_message`. The completion and not-completed messages are queued as an `internal:message` notification for the paused session, the same seam a message sent to a paused session uses: the text is a message file, and the resume delivers a digest pointing at it once the worker is ready (an embedded agent is started by that delivery). It survives a server restart. The one exception is a terminal recipient with no conversation yet, which gets the completion message as its first prompt; if that worker does not start, the outcome is `converted-handoff-pending`.

- **Prepare**, when a [prepare step](#preparing) starts: "A conversion to a shared session may happen, but it can still be cancelled or rolled back at any point — nothing is final yet. Please prepare reversibly:
  1. For each background process you plan to stop (dev servers, long-running commands, subagents), first note in the memo how to restart it, then stop it. Only stop processes — do not delete files, data, branches, or uncommitted work, and do not run anything destructive or irreversible.
  2. For each conditional wakeup you plan to delete, first note its full parameters in the memo, then delete it using your own tool calls.
  3. If something cannot be stopped reversibly, leave it running and say so — in your reply and in the memo.

  You do not need to write a full summary — your conversation continues either way, whether this proceeds, is cancelled, or has to roll back. Just keep enough of a record in the memo to restart or recreate exactly what you stopped or deleted.

  When you are done, always reply in full, even if there was nothing to do:
  1. What you stopped or deleted, one line each, or 'Nothing was stopped or deleted.'
  2. What you left running and why, or 'Nothing was left running.' Put these records in the memo under the heading 'Stopped and deleted (for restart)'.
  End your reply with this line on its own: Ready for the conversion." The record goes under the memo heading `### Stopped and deleted (for restart)`.
- **Reminder**, each time a person asks the agent again: "Please reply now to the prepare request in the form it asked for, in full, ending with the line: Ready for the conversion."
- **Cancelled**, when a prepare is cancelled: "The conversion was cancelled. Restart what you stopped before preparing to convert, and recreate any conditional wakeups that were deleted for it."
- **Completion**, after a successful conversion: "The conversion is complete. You now run as the repository's shared account <name>. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach)."
- **Not completed**: "The move of this session to the shared account was not completed. You are still running as <previous owner>. Restart what you stopped while preparing for it, and recreate any conditional wakeups you deleted for it (see 'Stopped and deleted (for restart)' in the memo), then continue the work." It is sent once, when the prepare message was sent, the conversion got past the pause and the session ends under the previous owner: a failure before the commit, `rolled-back`, or `rolled-back-paused` (delivered at the next resume). It is not sent for a refusal before the pause, for `rollback-failed`, or for a 5xx after which the ownership is not known. It goes to the worker the prepare message went to, even when the rule for choosing a recipient would now name another; if that worker has been removed, nothing reaches any agent. It names no cause and says nothing about the conversation; the cause is in the server log and in the browser.

### Identity and files

- Conditional wakeups exist only in memory and keep the username from creation time. They are cancelled, because otherwise a script in a worktree the whole team can write to would keep running as the previous owner.
- The shared account needs a git `safe.directory` entry for the session's worktree path, in addition to the existing one for the source repository (`bootstrapSafeDirectoryForUser`, idempotent). That this is enough for git's ownership check is unverified until the real smoke runs.
- Files the previous owner created with mode `0600` or `0700` in the worktree are not changed. This is a known limit; the completion message asks the agent to report what it cannot reach.
- TODOs, the memo, timers, uploads and worker output need no change.
- The existing app broadcasts carry the change: the pause and the resume each send the whole session (`session-paused`, `session-resumed`), and the resumed payload already shows the new owner. There is no new message type; the session's `prepareForConversion` field ([Preparing](#preparing)) is the one schema addition.

### Response and status codes

- `200` with `outcome: 'converted'`, the resumed session, the moved artifact and bookmark ids, the cancelled wakeups (`cancelledWakeupsRestored: false`) and the id of the worker the completion message is addressed to (`handoffWorkerId`).
- `200` with `outcome: 'converted-handoff-pending'` and a `message` when ownership changed and the session resumed, but the terminal worker that had no conversation yet, and receives the completion message as its first prompt, did not start. Nothing is rolled back: the prompt is delivered when that worker next activates.
- `400` for the quick-session, unbound-account and wrong-`AUTH_MODE` checks and for a refusal [before anything is paused](#refused-before-anything-is-paused) that says the session as it is cannot be converted, `403` for a caller who is not `createdBy`, `404` for an unknown session.
- `409` with code `session_already_shared` when the owner is already a shared account, and `409` with code `session_conversion_conflict` for a lost race or a conversion already running in this process (the ownership is not changed by this request; one raised after the pause, while the previous owner still owns the session, also carries `runningAsPreviousOwner`; one raised before the pause, or once the session has another owner, has no such field).
- `409` with code `conversion_prepare_failed`, from the prepare and reminder routes only, when the agent could not be sent the message (or a reminder is asked with no prepare in progress); `error` says why. The dialog shows the reason under the heading "The agent could not be asked to prepare" and says nothing about the session's owner or whether it runs.
- `409` with code `conversion_not_completed` when the conversion failed and the ownership is unchanged (a look-up, a Claude config directory that cannot be told or copied between, a conversation switched while the conversion was starting, the copy, its verification, a time bound, a `run_process` process started during the conversion). The body is `{ error, code, runningAsPreviousOwner }`: `error` says why, and `runningAsPreviousOwner` says whether the session is running again under the previous owner. The field is left out when the session's row cannot be read or no longer names the previous owner. For this code the dialog shows `error` as sent and says that the session is still a personal session; when `runningAsPreviousOwner` is `false` it also says the session is paused and must be resumed by hand, and when the value is missing or not a boolean it asks to check whether the session is running. It does not use the conflict heading and does not say that nothing was changed. A `session_conversion_conflict` raised after the pause carries `runningAsPreviousOwner` too: the dialog keeps the conflict heading and reason, drops the statement that nothing was changed, and when the value is `false` says the session is paused and must be resumed by hand. Without the value (a conflict raised before the pause), and for any other 409, the conflict text is unchanged (`session_already_shared` has its own).
- `500` without an `outcome` when it is not known whether the commit happened, or when a step after the commit throws. The dialog reads any 5xx without an outcome as "not known whether the session was converted" and then reads the session.
- `500` with `outcome` `rolled-back`, `rolled-back-paused` or `rollback-failed` when the resume under the shared account failed: the conversion did not happen, the `message` says why, and the body says what state the session was left in. `rollback-failed` means the revert itself failed and the session is paused under the shared account; it is reported, never silent, and the existing `session-paused` event is broadcast for the session as persisted then, so clients stop showing the previous owner.

### Decision table

| Operation | UI | REST | MCP |
|---|---|---|---|
| Convert a personal session to shared | do: session settings menu item "Convert to shared session..." (between Pause and End) plus a confirmation dialog; owner-confirmed 2026-12-12 | do: `POST /api/sessions/:id/convert-to-shared` | not here: changing which account a session runs as is a person's decision, and no MCP tool creates shared sessions either |
| Show cancelled wakeups | do: result message after the conversion (the dialog lists them, or says none were cancelled) | do: the convert response (`cancelledWakeups`) | not here: the completion message asks the agent to recreate deleted wakeups; the list is shown to the person |
| Convert shared to personal | not here: owner decision, not in this version | not here: same reason | not here: same reason |
| Roll back after a failed resume | not here: internal | not here: internal; the result is reported in the convert response | not here: internal |
| Start preparing | do: confirming the dialog, for a session with an agent worker; owner-confirmed 2026-12-13 | do: `POST /api/sessions/:id/convert-to-shared/prepare` | not here: a person's decision, like the conversion |
| Cancel preparing | do: the banner's Cancel; owner-confirmed 2026-12-13 | do: `DELETE /api/sessions/:id/convert-to-shared/prepare` | not here: same reason |
| Remind the agent during a prepare | do: the banner button "Ask the agent again", shown under the same rule as Convert and Cancel | do: `POST /api/sessions/:id/convert-to-shared/prepare/remind` | not here: a person's decision, like the conversion |
| Dismiss the outcome shown in the banner | do: "Close" button; the outcome is client state only | not here: nothing is stored | not here: same reason |
| See a past outcome after a reload | not here: not restored; the session's own state shows the result | not here: same reason | not here: same reason |
| Prepare answers "no agent worker" | do: the dialog stays open in its no-agent form and converts on a second confirmation | do: 200 with `prepareForConversion: null` | not here: a person's decision, like the conversion |
| Show the prepare state | do: the banner on the session page; owner-confirmed 2026-12-13 | do: `prepareForConversion` on the session | not here: same reason |
| Convert without preparing | not here: never offered when the session has an agent worker; owner-confirmed 2026-12-13 | do: the convert route is unchanged and does not require a prepare | not here: same reason as converting |
| Show step-level progress | not here: one in-progress state; owner-confirmed 2026-12-13 | not here: no wire field for it | not here: same reason |

## Data Storage (Unchanged)

- All session rows live in the server-side `data.db`.
- All worker output files live under `$AGENT_CONSOLE_HOME/...` as specified by [`session-data-path.md`](./session-data-path.md), owned by the `agentconsole` service user (same as personal sessions).
- The shared account's `$HOME` is used only for CLI credentials and any user-facing state the CLI itself writes (shell history, `.claude/` config, etc.). It is not used for session persistence.

## Configuration

Shared-account sessions are **opt-in**. Since Release 2 they are configured in the database, not through environment variables: a deployment that wants them registers one or more shared accounts and binds each repository to one of them (see [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed)). A deployment that registers none has the feature off.

| Variable | Default | Semantics |
|---|---|---|
| `AGENT_CONSOLE_SHARED_USERNAME` | (unset) | **Ignored since Release 2.** Before Release 2 it named the single shared account; it now only triggers the startup warnings below (and the settings page's banner) telling the operator to remove it. |

Multiple shared accounts are a natural extension for larger organisations; the chosen runtime form is the DB-backed set described in [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed) below, not a comma-separated env var or a config file. The single `AGENT_CONSOLE_SHARED_USERNAME` variable above was the Release 1 runtime source; it is **ignored since Release 2** (see that section's rollout table), and removal of the variable from the unit file is a separate, owner-gated deploy change — this resolves the "Multiple shared accounts" item that previously appeared under Open Questions.

### Startup behaviour

Release 1 and Release 2 differ here; see the rollout table in [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed) for the full picture. The rules below describe Release 2's actual behaviour (the DB-backed set, built at boot):

- `AGENT_CONSOLE_SHARED_USERNAME` is **ignored since Release 2** for building the registry — it is read only to decide whether to log a warning.
- **Set** — server logs `logger.warn` ("AGENT_CONSOLE_SHARED_USERNAME is set but ignored since Release 2; remove it from the unit file"). If, in addition, the DB-backed set is empty, a second distinct warning fires ("no shared accounts are registered in the DB while AGENT_CONSOLE_SHARED_USERNAME is set -- shared sessions are disabled until one is registered").
- **The DB-backed set is built regardless of the env var**: for every `shared_accounts` row, the server resolves the OS account; a resolved account becomes usable, an unresolved one stays in the set (so its existing sessions remain operable and labelled) but is marked unresolvable with one warning naming it, and creating against it returns `400`.
- Server **never fails boot** over an unresolvable or empty set — a refusal would turn a stale unit file or a since-removed OS account into a full outage with no UI path to recover.

### Relationship to `AUTH_MODE`

- In `AUTH_MODE=multi-user`, the DB-backed set and per-repository binding described below are live; `AGENT_CONSOLE_SHARED_USERNAME` is honoured only for the startup warnings above, never to pick an account.
- In `AUTH_MODE=none`, shared accounts are unavailable entirely — the DB-backed set and binding are unavailable (every `/api/shared-accounts/*` endpoint and the `sharedAccountUsername` field on `PATCH /api/repositories/:id` reject with 400), and `AGENT_CONSOLE_SHARED_USERNAME` is ignored outright (no warnings either, since shared sessions are not meaningful under this auth mode).

## Shared-Account Set and Per-Repository Binding (DB-backed)

Two concepts, deliberately separate:

- **The shared-account SET** — which OS accounts are shared execution identities at all. This is what [Session Creation Flow](#session-creation-flow) and the [Permission Model](#permission-model-initial-open) actually consult: `isSharedUserId(created_by)` (`SharedAccountRegistry`, and from Release 2 onward also `SqliteSharedAccountRepository`) asks only "is this `users.id` in the set", never which repository a session came from.
- **The repository → account BINDING** — which *one* member of the set a given repository's shared sessions should run as. Consulted only at session-creation time (from Release 2 onward); never by anything that judges an *existing* session. Consequence: unbinding or rebinding a repository never changes who may operate, or how the UI labels, a session already created — its `created_by` still names a member of the set, independent of the repository's current binding.

### Storage

- **SET** — table `shared_accounts(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, created_by TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL DEFAULT ...)`. A row is created only through the same two calls `SharedAccountRegistry.create` already makes today — a server-side `lookupOsUser` followed by `upsertByOsUid` — so a registered account's identity stays keyed on `users.id` (stable across OS account renames, see [Shared account rename and identity stability](#shared-account-rename-and-identity-stability)). `created_by` records who registered the account.
- **BINDING** — one nullable column `repositories.shared_account_user_id TEXT REFERENCES shared_accounts(user_id) ON DELETE RESTRICT`. One account per repository (no picker — a repository either has no shared account or exactly one); many repositories may share the same account. `ON DELETE RESTRICT` makes "unbind every repository before unregistering an account" a DB-enforced fact, not an operator convention.

### Wire and API surface

`Repository` gains `sharedAccountUsername: string | null` (derived from the bound account's `users` row, never the raw id — consistent with the "no leaking internal identity layout" rule in [UI/UX](#ui--ux)). `PATCH /api/repositories/:id` accepts `sharedAccountUsername: string | null` (`null` unbinds; a non-null value must name an already-REGISTERED shared account, else `400`).

- `GET /api/shared-accounts` → the registered set, each entry with its bound-repository count and session count (for the settings UI and for deciding whether an unregister is safe).
- `POST /api/shared-accounts { username }` → registers an OS account into the set (server-side `lookupOsUser`, `400` on no such OS account, `409` if already registered).
- `DELETE /api/shared-accounts/:username` → `409` while any repository is bound to it or any session's `created_by` names it (never silently orphans a session or a binding); otherwise removes it from the set.
- `POST /api/shared-accounts/import-env` — Release 1 only, **removed in Release 2** (see the rollout table below): registered the account currently configured via `AGENT_CONSOLE_SHARED_USERNAME` as a one-time bridge from the env-var world to the DB-backed one.

All three endpoints above, and the `sharedAccountUsername` field on `PATCH /api/repositories/:id`, are `400` under `AUTH_MODE=none` — shared accounts remain a multi-user-only mechanism end to end.

### Quick sessions and `delegate_to_worktree`

Quick sessions cannot be shared once bindings govern session creation (Release 2 onward) — a binding is a *repository* property, and a quick session has no repository to bind against. The MCP `delegate_to_worktree` tool keeps its existing `created_by` inheritance (see [Worktree-creation entry point](#worktree-creation-entry-point), reason 2): a worktree delegated from a shared parent session runs as the PARENT's account even when the target repository is bound to a *different* account — inheritance wins over binding. This is also why the Release 1 guard on registering an account (see the Architect's safety note — not reproduced here, see the implementing Issue) must not mistake an env-var shared account's own MCP-delegated child sessions (which never set `initiated_by`) for a human's personal sessions.

### Rollout: Release 1 (storage only) → Release 2 (consumed by session creation)

| | Release 1 | Release 2 |
|---|---|---|
| Storage (`shared_accounts` table, `repositories.shared_account_user_id`) | ✅ present, writable via the API/UI above | unchanged |
| `SharedAccountRegistry` (what session creation actually reads) | built from `AGENT_CONSOLE_SHARED_USERNAME`, exactly as before this design landed | built from the `shared_accounts` table |
| `POST /api/sessions` / `POST /api/repositories/:id/worktrees` with `shared: true` | uses `getDefaultUserId()` (env var) — **a DB binding on the target repository has no effect** | reads the repository's binding |
| `AGENT_CONSOLE_SHARED_USERNAME` set at boot | honoured as the (only) runtime source | ignored for session creation; triggers one boot WARN, and a second WARN if the DB-backed set is empty (a refusal-to-boot was considered and rejected — see below) |
| A registered account whose OS user no longer resolves | not checked (Release 1 never resolves bindings at runtime) | does NOT fail boot — the account stays in the set (so its existing sessions stay operable and labelled), is marked unresolvable with one WARN, the settings UI surfaces the state, and creating against it returns `400` |
| `POST /api/shared-accounts/import-env` | present — the bridge that lets an operator pull today's env-var account into the DB-backed set without retyping it | **removed**. Once the registry no longer treats the env var as an account source, an "import from env" mechanism would be the one remaining code path that still reads the variable to pick an account — exactly what this release retires. Registration is UI/API-only (`POST /api/shared-accounts`) from Release 2 onward. |

Release 2 boot deliberately WARNs rather than refuses when the env var is set but ignored, or when a registered account has gone stale: refusing to boot would turn a stale unit file or a since-removed OS account into a full outage with no UI path to recover, which is worse than a visible warning plus a `400` at the point of use.

### Why Release 1 ships storage before Release 2 consumes it

This is a deliberate two-stage rollout (owner decision), not an accidental half-feature: it lets operators register accounts and bind repositories ahead of time — Release 1 included an `import-env` bridge for pulling today's env-var account into the DB-backed set without retyping it, removed in Release 2 once the registry stops treating the variable as an account source at all (see the rollout table above) — so that the Release 2 cutover changes *which account answers*, never *whether the feature works at all*. It also means Release 1's registration surface is live before anything consults it; the allowlist-of-who-may-bind-which-account question (a human registering another human's personal account would make that human's sessions team-operable once Release 2 ships) is deferred to a follow-up and tracked separately from this design.

## Operational Setup

One-time setup on the server (only in `AUTH_MODE=multi-user`):

### 1. Create the shared OS account

Operators choose the name; the example below uses `agent-console-shared`.

```bash
# macOS
sudo dscl . -create /Users/agent-console-shared
sudo dscl . -create /Users/agent-console-shared UserShell /bin/zsh
sudo dscl . -create /Users/agent-console-shared NFSHomeDirectory /Users/agent-console-shared
sudo dscl . -create /Users/agent-console-shared UniqueID <unique-uid>
sudo dscl . -create /Users/agent-console-shared PrimaryGroupID 20
sudo createhomedir -c -u agent-console-shared

# Linux
sudo useradd -m -s /bin/bash agent-console-shared
```

### 2. Configure the LLM CLI's credentials

The server operator becomes the shared account and sets up credentials once, **in whatever form that CLI accepts**. Agent Console is not in this path and does not care which form is used; see [Authentication model](#authentication-model).

```bash
sudo -u agent-console-shared -i
  # Configure the CLI however it expects. Exact command depends on the CLI.
  # For Claude Code, either the interactive login or an env-var export works:
  #   (interactive) claude login
  #   echo 'export ANTHROPIC_API_KEY=<your-api-key>' >> ~/.profile
  # For other vendors, their own mechanism (e.g. ~/.aws/credentials for Bedrock).
  exit
```

**Use `~/.profile`, not `~/.zshrc` or `~/.bashrc`.** The PTY is spawned via an elevated, non-interactive login shell (`sudo -u <shared-account-name> -i sh -c '...'`); on Ubuntu that inner shell is dash, which does not source `.bashrc`/`.zshrc` (see [`multi-user-setup-guide.md`](./multi-user-setup-guide.md)'s "Configure LLM vendor credentials in the account's own home" section for the same rule applied to per-user accounts).

Which of these is appropriate for a *shared* account is a licensing question for the operator, not a system requirement — see the guidance under [Authentication model](#authentication-model).

### 3. Register and bind the account

Since Release 2, registration and binding are DB-backed, not an env var: register the account via **Settings → Shared Accounts** (or `POST /api/shared-accounts`), then bind it to each repository that should use it via that repository's edit page (or `PATCH /api/repositories/:id`). See [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed) above and [`multi-user-setup-guide.md`](./multi-user-setup-guide.md)'s "Shared Account Setup" section for the full operator walkthrough. `AGENT_CONSOLE_SHARED_USERNAME` is no longer read to pick an account; if still set on the unit from a pre-Release-2 deployment, removing it is a separate, owner-gated deploy step (the server only warns until then).

### 4. Verify

Log in as any user, open a repository bound to the shared account (step 3), create a worktree session with **Create as shared session** checked, and verify:

- The session appears in the UI with a visible "shared" indicator.
- The session's worker terminal runs as the shared account (`whoami` inside the terminal returns the account's username).
- Credentials are in place — the check depends on the setup chosen in step 2. For the env-var path, `echo $ANTHROPIC_API_KEY` shows a value. For the login-based path, an authenticated CLI probe (e.g., `claude --help` returning without a login prompt, or the equivalent for the chosen CLI) succeeds. Either path is acceptable.
- Other authenticated users can see and write to the same session.

## Credential Rotation

Rotation is manual, triggered when a key is compromised or reaching expiry:

```bash
sudo -u <shared-account-name> -i
  # Update the CLI's stored credential with the new API key.
  # Env-var based setup: edit ~/.profile (not ~/.zshrc/~/.bashrc -- see the
  # "Use ~/.profile" note in "Configure the LLM CLI's credentials" above).
  # Login-based setup: re-run the login command with the new key.
  exit

# Optional: restart active shared-session PTYs so they pick up the new key.
# (If the CLI re-authenticates on each spawn, no restart is needed.)
```

Rotation frequency is an operator decision; typical: every 6–12 months, or immediately on suspected compromise.

## UI / UX

Minimum viable changes:

1. **"Create shared session" affordance** — a distinct button or menu item, visible when at least one shared account is configured. The client learns this through the existing `/api/config` endpoint (the same surface that already exposes `authMode`); a new field — provisional shape `sharedAccountsAvailable: boolean` (with room to evolve to a list of `{ id, displayName }` once multi-account configuration lands) — flips the UI on.
2. **Visual distinction for shared sessions** — badge, colour, or label so users know they are typing into a shared space (reduces accidental secret leakage into a visible-to-all terminal). The client learns whether a session is shared via a new boolean on the session payload (provisional name `isShared`), derived server-side from `sessions.created_by` resolving to a configured shared account. Storing it as a derived field rather than a stored column keeps the source of truth in `users` / configuration; the alternative — exposing `created_by` and the shared-account user-id list to the client — is rejected to avoid leaking internal identity layout. The same derivation pattern is reused for `Session.createdByUsername` (the human-readable session owner / worktree owner shown in the active-sessions sidebar in multi-user mode, Issue [#914](https://github.com/ms2sato/agent-console/issues/914)): resolved server-side via `UserRepository.findById(created_by)?.username`, populated on the wire as `string | null`, never persisted.
3. **List / filter** — shared sessions appear in all users' session lists by default. The existing per-user filter can be extended with a "shared only" or "personal only" toggle.
4. **Indicator of other active participants** (optional) — "3 users currently viewing" — useful for coordination but out of scope for the minimum viable implementation.

The Orchestrator-role session, when a team runs one, is discovered the same way as any other shared session: by title in the session list.

## Security Considerations

### Why shared accounts are separate from the server service user

The server's service user (`agentconsole`) runs the Hono process and has `NOPASSWD` sudo to any OS user. Running a shared session as the service user would introduce these risks:

1. **JWT secret exposure** — the server stores `${AGENT_CONSOLE_HOME}/jwt-secret`. A PTY running as the service user can read it and exfiltrate via stdin interactions, enabling session forgery.
2. **Direct DB write capability** — `data.db` is owned by the service user. A PTY running as the service user bypasses the server's validation layer.
3. **Sudo privilege amplification** — the service user can `sudo -u` to any account. A PTY with that identity can be coerced into elevating privileges.

Keeping the shared account distinct from the service user preserves defense-in-depth: the service process only spawns PTYs; the LLM process only runs the LLM.

### Why an operator would choose an API key for a shared account

**Not a system requirement** — Agent Console enforces nothing here (see [Authentication model](#authentication-model)). These are the considerations an operator weighs when deciding what to put in the shared account's home:

- **Commercial compliance** — personal subscription terms typically preclude multi-user business use. An organisation-owned API key (Commercial Terms) is the appropriate authentication form for shared infrastructure.
- **Operational independence** — the shared account does not break when any individual's subscription lapses.
- **Credential rotation** — API keys rotate cleanly; subscription login flows are awkward to rotate without human interaction.
- **Billing attribution** — API-key usage is attributed to the organisation via the vendor's billing dashboard.

Each of these is a reason the *operator* may find persuasive. None of them is checked, and a deployment that chooses otherwise works identically as far as the server is concerned.

### Stdin to a shared session

Any authenticated user can type into a shared session. This is an intentional property of the "single entry point for team coordination" use case, not a bug. Practical considerations:

- **Visible to all** — operators should remind the team that content typed into a shared session is visible to every team member. The UI affordance reinforces this.
- **No content moderation in the first version** — the session is trusted within the team's trust boundary.
- **Audit** — `sessions.initiated_by` records the session creator. A future `participant_events` table could log per-stdin-message authorship if needed.

### Shared account rename and identity stability

`sessions.created_by` references `users.id` (a UUID), stable across OS account renames. The sudo target uses `users.username`, which is re-read from the `users` table on each PTY spawn. The `users` row is upserted at server startup for configured shared accounts (see Configuration), and re-upserted on each user's login.

Operator workflow for renaming a shared account (rare):

1. Rename the OS account (`usermod -l ...` on Linux, equivalent on macOS).
2. Restart the server. `SharedAccountRegistry.createFromDb`'s per-row OS lookup re-resolves the username at startup, reconciling the `users` row by `os_uid` and writing the new username. No env var to update since Release 2 — the registered account is keyed by `users.id` in the `shared_accounts` table, never by username. Existing `sessions.created_by` references and repository bindings remain valid.

Per-user accounts (alice, bob) follow the same pattern: their `users` row is keyed by `os_uid`, so a rename plus a subsequent login writes the updated username without orphaning any session record.

## Schema Notes

Required schema additions for this design:

1. **`sessions.initiated_by`** (nullable text, application-level linkage to `users.id`). For personal sessions it equals `created_by`; for shared sessions it records the authenticated user who clicked "Create shared session" — distinct from `created_by`, which represents the PTY spawn identity. The Session Creation Flow above (step 4) persists this value, so it must exist from day one.
2. **`repositories.remote_url`** (nullable text). Stores the source URL when a repository is registered via `registerRepositoryFromUrl` (per-user lazy clone bootstrap reads it). Existing path-based registrations leave this null — `getRemoteUrl(path)` continues to derive the URL on demand from the cloned repo's `origin` remote, as today.
3. **`shared_accounts`** table (`user_id` PK referencing `users.id`, `created_by`, `created_at`) and **`repositories.shared_account_user_id`** (nullable, referencing `shared_accounts.user_id`, `ON DELETE RESTRICT`) — see [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed) above for the full design. Storage only in Release 1; consulted by session creation from Release 2 onward (see that section's rollout table).

Aside from these columns and the `shared_accounts` table, the existing `users`, `sessions`, and `repositories` tables already cover the shared-account mechanism via the `created_by` linkage; no further schema changes are required for the minimum viable version.

Optional additions considered but deferred:

- `sessions.visibility` enum (`personal`, `shared`, `team-private`) — generalises beyond "all-or-nothing" for future permission extensions.
- `participants` table — for invite-only shared sessions.

Decisions about `sessions.created_by` gaining a DB-level `REFERENCES users(id)` are tracked separately in Issue [#680](https://github.com/ms2sato/agent-console/issues/680).

## Open Questions

- ~~**Multiple shared accounts.**~~ Resolved — see [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed): the DB-backed set plus per-repository binding is the chosen runtime form, rolled out across two releases.
- **Who may bind which account to a repository / who may register which OS account into the set.** Deferred to a follow-up (see that section's "Why Release 1 ships storage before Release 2 consumes it").
- **Shared session audit depth.** Current design records creator. Per-stdin-message authorship would require an additional table — revisit if team operators report need.
- **API-key storage form inside the shared account's home.** Two equivalent options: env-var export in shell profile, or CLI-native credential file. Operator choice; does not affect the server.
- **Rate limiting and abuse control.** The initial design does not rate-limit shared-session creation or stdin throughput. Runaway consumption by a compromised or misbehaving internal actor is an operator concern, handled externally (reverse proxy limits, vendor-side billing caps). Revisit if self-service shared sessions become available to a larger audience.

## Migration / Rollout

This section describes the original, single-release rollout of the shared-accounts feature when it was env-var-only. It has since been superseded by the two-stage Release 1 → Release 2 rollout described in [Shared-Account Set and Per-Repository Binding](#shared-account-set-and-per-repository-binding-db-backed)'s rollout table; kept here for history.

This is additive. Pre-existing personal sessions and the single-user `AUTH_MODE=none` flow are unchanged.

1. Merge the server code supporting `AGENT_CONSOLE_SHARED_USERNAME` + shared-session UI.
2. Existing deployments: no mandatory action. Shared-session creation is disabled when the env var is unset.
3. Operators who want shared sessions: perform the Operational Setup above, set the env var, restart the server.

Rollback (as originally designed, pre-Release-2): unset `AGENT_CONSOLE_SHARED_USERNAME` and restart. Existing shared-session rows remain in the DB (harmless) but cannot be spawned until the env var is restored. **Since Release 2** the env var no longer gates anything — rollback instead means unregistering or unbinding the DB-backed accounts (or, as a last resort, rolling the deployed code itself back to a pre-Release-2 build).

## References

- [`multi-user-shared-setup.md`](./multi-user-shared-setup.md) — base multi-user authentication, sudoers, per-user PTY spawn model
- [`session-data-path.md`](./session-data-path.md) — session data storage and path-resolution contract
- [`session-worker-design.md`](./session-worker-design.md) — session / worker architecture
- `docs/strategy/strategy-overview.md` §5 "Small-team orchestration" — the strategic target this design serves
- [`docs/narratives/2026-04-21-orchestrator-as-skill.md`](../narratives/2026-04-21-orchestrator-as-skill.md) — the design conversation that produced the current frame (Orchestrator as skill, not as a product concept)
- [`docs/narratives/2026-04-18-strategic-position.md`](../narratives/2026-04-18-strategic-position.md) — phenomenological background for the small-team direction
