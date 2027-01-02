# Bootstrap Config: declare what must exist at server start

Status: PR 1 merged (repositories and inbound webhook endpoints); PR 2 merged (sessions, children, the Orchestrator mark, timers; single-user only); PR 3 (restart prompts) and its follow-ups (paused-digest fix, inline delivery); PR 4 (multi-user) follows. Issue [#2520](https://github.com/ms2sato/agent-console/issues/2520). Owner-approved 2026-12-19: the v59 DDL, the two env var names, behaviours B1-B3. The restart prompt rules (section 4) and its README sentence were owner-approved 2026-12-22. The inline delivery, its fixed summary, the 4000 character limit and the `API_SCHEMA_VERSION` move it needs were owner-approved 2026-12-26. The exception to R2 for a child's parent link, and its one message to the child, were owner-confirmed 2027-01-01. The refusals for a declared session, the `managedByConfig` field and the `API_SCHEMA_VERSION` move it needs were owner-confirmed 2027-01-01.

## 1. Problem

An operator who runs AgentConsole as a long-lived service wants the server to make sure a set of repositories, inbound webhook endpoints, sessions and timers exists at every start, declared in a file, without touching what humans created by hand.

## 2. Terminology

- **Bootstrap config**: the YAML file named by `AGENT_CONSOLE_BOOTSTRAP_FILE`.
- **Bootstrap binding**: a row of `bootstrap_bindings` that ties a config key (`kind` + `key`) to the id of the resource the server created or adopted for it.

## 3. Surfaces (decision table)

Every cell is a decision. There is no undecided cell. The operator-facing cells (the env var names, the README sentence) are owner-approved as noted in the header.

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Ensure a repository is registered | do: `repositories[]` | not here: `list_repositories` only reads | not here: the Repositories page registers by hand, unchanged | not here: unchanged |
| Clone a repository | not here: an outside tool clones before start, with its own credentials | not here | not here: existing clone dialog, unchanged | not here: unchanged |
| Ensure an inbound webhook endpoint | do: `inboundWebhooks[]` | not here: no tool | not here: settings page, unchanged | not here: unchanged |
| Rotate an endpoint secret | not here: R2; rotation stays on the settings page | not here | do: existing settings page | do: existing route |
| Ensure a session (and children) | do: `sessions[]` | not here: `delegate_to_worktree` unchanged | not here | not here |
| Mark a session as designated Orchestrator | do: `orchestrator: true`, at creation only | do: existing `set_orchestrator_session` | not here | not here |
| Ensure a timer | do: `sessions[].timers[]` | do: existing `create_timer` (unmanaged timers) | not here: timers have no UI | not here |
| Send a prompt after a server restart | do: `prompts.onRestart`, delivered inline (newlines become spaces, at most 4000 characters) | not here | not here | not here |
| See or remove a binding | not here: the start report in the log lists every key and decision; removal is R5 | not here | not here | not here |
| Update an existing resource from the config | not here: R2 | not here: R2 | not here: R2 | not here: R2 |
| Start a managed session's terminal agent again after it ended unexpectedly (`owner-confirmed 2027-01-01`) | do: every session and child entry, no field | not here: nothing to call; always on for a managed session | not here: no control; a person keeps an agent down by pausing the session | not here: same as UI |
| Create a managed session's deleted agent worker again | do: every session and child entry, no field | not here: automatic, nothing to call | not here: no control; deleting a worker gives no warning yet | not here: same as UI |
| Create a deleted config timer again | do: every `timers[]` entry, no field | not here: automatic; `delete_timer` answers as before and the timer returns | not here: no control | not here: same as UI |
| Start an ended agent whose worker exists, from the periodic check | not here: the exit signal is the only trigger, so a deliberate quit by a person stays | not here | not here | not here |
| Point a child at its parent's new session | do: automatic, for `sessions[].children[]` | not here: a server rule, no tool | not here: no control | not here: no route |
| Create a deleted managed session again (`owner-confirmed 2027-01-01`) | do: every session and child entry, no field | not here: automatic, nothing to call | not here: no control; the places where a person deletes the session say that it comes back (next table) | not here: same as UI |

Every "do" cell is built.

Declared sessions against delete, pause and resume (`owner-confirmed 2027-01-01`, Issue [#2571](https://github.com/ms2sato/agent-console/issues/2571); the rules are in section 4):

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Delete a managed session | not here: remove the entry and restart the server so that it is not created again; the running session goes on until someone pauses or deletes it | not here: `close_session` and `remove_worktree` refuse | do: the delete itself is unchanged; the delete dialogs and the two inline delete buttons show the notice below (section 4, "Notice where a person deletes"). Not here: the Maintenance page and the forced worktree deletion (section 10) | do: existing routes, unchanged (a REST caller is not told apart from a person) |
| Pause a managed session | not here: no field | not here: `pause_session` refuses | do: existing, unchanged | do: existing route, unchanged |
| Resume a managed session | not here: no field | not here: `resume_session` refuses | do: existing, unchanged | do: existing route, unchanged |
| See that a session is managed | not here: the file itself is the declaration | do: `managedByConfig` in `get_session_status` / `list_sessions` | not here: no badge; only the notice where a person deletes | do: `managedByConfig` on the session |

Telling a person when a declared session cannot be kept complete (`owner-confirmed 2027-01-01`, Issue [#2571](https://github.com/ms2sato/agent-console/issues/2571); the rules are in section 8):

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Be told that a declared session could not be kept complete | not here: always on, no field | do: one `[internal:message]` to the parent (or an Orchestrator) session | do: one TODO in the existing list | do: the existing TODO routes |
| Turn the telling off, or choose its channel | not here: no setting | not here | not here | not here |
| Mark the problem as handled | not here | do: the existing TODO tools | do: close the TODO by hand; the server never closes it | do: existing routes |

## 4. Rules

- **R1** Match by key, never by name or title.
- **R2** Exists: not touched (no field is updated, a paused session is not resumed). One exception (`owner-confirmed 2027-01-01`): the parent link of a managed child follows its parent's binding (see "A child's parent link"). While the server runs, once the start-up session pass has returned, the MCP tools `close_session`, `remove_worktree`, `pause_session` and `resume_session` refuse a declared session (see "Refusals for declared sessions").
- **R3** Missing: created.
- **R4** A binding exists but its resource is gone: created again and the binding repointed, one warn line. When that resource is a parent session, its existing children are linked to the new session and told (see "A child's parent link"). (When a session of the repository already uses the branch, it is adopted instead: reported `adopt`, binding repointed, info line.) A session whose old worktree is still there is recreated on it, else on its old branch if that is still there (see section 9).
- **R5** In the database but no longer in the config: one info line, nothing deleted, the binding kept.
- **R6** A resource with no binding and no key match is never touched.
- **R7** A failed entry is logged and skipped together with what depends on it; the other entries proceed.
- **R8** Dry run: the same decisions, logged as `would create` / `exists` / `would recreate` / `would adopt` (adopting an already registered repository by its path writes a binding row, so it has its own word), with no write of any kind (no database row, no file, no worktree).
- **R9** Logs carry keys, ids, kinds and counts only: never the file's content, a prompt, an instruction or a secret.

Keys match `^[a-z0-9][a-z0-9._-]{0,63}$` and are unique per kind. Empty lists and an absent section are valid and do nothing. The env var unset means the feature is off, with no log line.

Behaviours (owner-approved):

- **B1** A managed session or timer that someone deleted is created again while it is still in the config: by the session keeper while the server runs (section 8; a session a few seconds after its deletion is over, at most twice in 24 hours; a timer or agent worker of a running session within about a minute), and otherwise at the next start. To keep a session stopped for a while, pause it; to remove it for good, remove it from the config and restart the server, which reads the file only at start-up. For a session, the MCP tools `close_session`, `remove_worktree` and `pause_session` refuse once the start-up session pass has returned; the REST routes are unchanged and do not tell an agent from a person (see "Refusals for declared sessions", and section 10 for where the refusal does not hold). A recreated session continues in its old worktree if that is still there, otherwise on its old branch if that is still there, from the old branch tip, not from `baseBranch`; it starts from `baseBranch` only when both are gone.
- **B2** A broken config file does not stop the server: nothing is applied and one error line is logged (`Bootstrap: config rejected`), so an alarm can match it.
- **B3** Until PR 4, a config with `sessions` is refused when `AUTH_MODE=multi-user` (repositories and endpoints still apply).

### A child's parent link

A child session stores its parent's session and worker ids (`parent_session_id`, `parent_worker_id`). When the parent is created again, or another session is adopted in its place, those ids name a session that is gone.

**The rule.** For every bound child whose entry is `exists` or `adopt`, the server writes the link when all of these hold, and otherwise writes and sends nothing:

1. the child's stored `parent_session_id` is set;
2. it is not the parent entry's current session;
3. the session it names no longer exists. This is asked of the session store, so a paused parent that is not in memory exists. A read that fails means "unknown", never "gone".

So a child with no parent link, or linked to a session that is still there, is never touched. The rule looks at what is stored and not at what happened in this start: a server that stopped between the parent's new binding and the child's link finishes the work at the next start.

- The new link is the parent's session and its first worker that can receive messages. A parent with no such worker leaves the link as it is.
- The stored link is written first. Then the child gets one message, sent as the new parent session through the path `send_session_message` uses (so its reply instructions name the new parent), with this fixed text: "Sent by the server: your parent session was created again. Report to the session named in the reply instructions of this message from now on." A paused child gets it when it is resumed.
- The message is sent only when the link was really written.
- It happens inside the child's entry, before the child's restart prompt: link, message, restart prompt.
- A child created or created again in this start already gets the new link and no message. A session with no binding (made by hand, R6) is not touched.
- The entry says `parentLinkUpdated` with the old and new ids. A link that could not be checked or written is `parentLinkFailed`; a message that could not be sent is `parentMessageFailed`; each writes one warn line with keys and ids. A dry run writes and sends nothing and says `parentLinkWouldChange` (the new id is unknown when the parent would be created).
- The function is `relinkChild` (`packages/server/src/services/bootstrap/relink-child.ts`), which holds the rule and depends on nothing of the start-up pass. The session keeper calls the same function while the server runs, after it has created a parent again, looping over the parent's children itself (section 8, "A deleted session").

### Refusals for declared sessions

A **managed session** is a session, parent or child, that the config declares. One function, `isManagedSession(sessionId)`, answers that from the records of the session keeper (section "Keeping managed sessions running"); `createAppContext` makes it and hands it to its two users, the MCP tools and the session converter. It answers `false` for every id while there is no keeper: until the start-up session pass has returned, when the keeper could not be started, on a dry run, in multi-user mode, without a config file and with a rejected one. It answers `false` for a deleted session too: the record is kept, marked gone, and holds no session until another one takes its place. Once the keeper is made, the server sends each recorded session to the connected clients once (`session-updated` for a running one, `session-paused` for a paused one), so they get `managedByConfig`.

- The MCP tools `close_session`, `remove_worktree`, `pause_session` and `resume_session` refuse a managed session after the authorization check and before any side effect, whoever the caller is, the session itself included. `pause_session` and `close_session` refuse an already paused one too, and `resume_session` refuses a running one too; nothing is started. `remove_worktree` deletes every session at the worktree path, live or paused, so it refuses when any of them is managed, not only the target.
- The refusal text is fixed: "This session is declared in the server's bootstrap config and is kept running by the server. An agent cannot close, remove, pause or resume it. Ask a person to pause it (to stop it) or resume it in the UI; the server itself resumes one that it paused. To remove it for good, remove it from the config file, restart the server, then delete it in the UI."
- The check is in the MCP handlers, not in `SessionManager` or the worktree deletion service, which the REST routes share. A REST caller is treated as a person.
- Not refused: the REST routes, the conversion's own pause, server shutdown, `restart_all_agents`.
- No clean-up deletes or pauses a session without a person today: start-up only marks sessions orphaned and kills stray processes, data clean-up removes directories that belong to no session, unregistering a repository is refused while it has sessions, and idle eviction only stops a worker. A future clean-up that deletes or pauses a session on its own must ask `isManagedSession` first.

The public session carries `managedByConfig: true` for a managed session, live or paused, and no such field otherwise (never `false`). `get_session_status` and `list_sessions` return it.

### Notice where a person deletes

For a session with `managedByConfig`, every place where a person deletes it shows one paragraph, the same string everywhere (`MANAGED_SESSION_DELETE_NOTICE` in `packages/client/src/components/sessions/ManagedSessionNotice.tsx`): "This session is declared in the server's config file, so the server creates it again shortly after it is deleted, with a new conversation (at most twice in 24 hours). To stop it for now, pause it. To remove it for good, remove it from the config file, restart the server, then delete it."

- Above the buttons of a dialog: End Session (session settings, quick settings, sidebar paused row, Dashboard paused and running rows), the Dashboard quick session card's Stop confirmation, and the two Delete Worktree dialogs. A worktree dialog shows it when any session at the worktree path has the field.
- Inline next to a delete button that has no confirmation: the unrecoverable-session view's "Delete Session" and the terminal recovery view's "Delete Session". The buttons behave as before.
- For a session without the field nothing changes. There is no badge.

### Restart prompt (`prompts.onRestart`)

Owner-approved 2026-12-22:

1. Sent only to a session that already existed at this start (the entry's decision is `exists`) and is live. A session created or recreated at this start gets `onCreate` only; an adopted one gets neither.
2. A paused (or orphaned) session is not resumed and gets no restart prompt: nothing is written, the entry carries `restartPromptSkipped: true` and one info line is logged.
3. Delivery goes through the notification outbox, so an agent that is not ready yet gets the prompt when it is, and an embedded agent is started by the delivery itself. Readiness is judged from terminal output and has a time cap, so it does not cover an agent that waits at a dialog (see Known limits, section 10).
4. The prompt text is delivered inline, as operator text, under a fixed summary (owner-approved 2026-12-26, replacing the earlier file reference): "Operator instruction from the bootstrap config (prompts.onRestart), sent because the server restarted. Carry out the instruction in prompt."
5. `prompts.onRestart` is sent to a managed session after each server restart.

How it is carried: a notification of kind `internal-restart-prompt` (tag `internal:restart-prompt`, fields `source: bootstrap`, `summary`, `prompt`, `intent: inform`, the same intent as `internal-timer`), with no reply instructions, delivered to the session's first worker that can receive messages. No message file is written and no migration is needed; the new kind moves `API_SCHEMA_VERSION` (owner-approved). Like every notification field, the prompt is typed on one line: newlines and other runs of whitespace become single spaces, control characters are dropped, and quotes and backslashes are escaped. A file reference was tried first and terminal agents treated the file as data and did not act on it, which is why the text travels inline.

- Valid on parents and children. Empty or whitespace-only text is the same as absent: no notice, no flag. Text longer than 4000 characters is a config validation error (B2).
- A prompt still waiting from an earlier start is replaced by this start's one (the notice carries `sourceId` `bootstrap:onRestart:<session key>` and replaces waiting notices with that id), not sent twice.
- At most one per session per server start; the bootstrap never retries it.
- Order inside an entry: after the R2 check, the Orchestrator mark note and a child's parent link and message, before the entry's timers and children. The mark and the embedded activation are not touched for an `exists` entry.
- The report says what happened to the notice. A notice the worker took is `restartPromptSent: true`. A notice that is recorded but not delivered yet is `restartPromptQueued: true`. When the live worker has not taken it (the result carries `queued`, for example because the session is still resuming at server start), the outbox delivers it later as its own `internal-restart-prompt`, not inside the paused-session digest. When it was stored for a pausing or paused session (the result carries `deferred`), it arrives in that session's paused-session digest. No worker that can receive messages, a refused notice or a thrown error leaves the decision `exists` with `restartPromptFailed: true` and one warn line (the error name or reason only); the timers and children are still processed.
- A dry run sends no notice; its report is unchanged.
- The prompt text never reaches a log (R9): logs carry the kind, ids and flags only.

Known and accepted: delivery is at least once across restarts. A restart prompt still waiting in the outbox when the server stops is normally replaced by the next start's one. If the resume digest reads the stored rows before the bootstrap has sent the new prompt (possible for a worker that needs no readiness wait, such as an embedded agent), the old one also arrives in that digest.

## 5. Config shape

YAML parsed with `Bun.YAML`; strict: an unknown field is an error.

```yaml
version: 1
repositories:
  - key: app
    path: /srv/repos/app            # must already exist; cloning is done by an outside tool before start
inboundWebhooks:
  - id: 7c1f0d1e-2a3b-4c5d-8e9f-001122334455   # the receive URL is /webhooks/in/<id>; the id is the key
    repository: app
    label: alerts
    instruction: |
      ...
    secretFile: /run/secrets/alerts-webhook      # absolute path; an outside tool writes it before start
    replyUrl: https://example.invalid/reply      # optional
sessions:
  - key: watch
    repository: app                 # a key from repositories
    branch: ops/watch               # used as is: the server never asks a model for a name
    baseBranch: main                # optional; default = the repository's default branch
    title: Watch                    # optional
    agent: claude-code-builtin      # optional agent id; default = the repository's default agent
    model: opus                     # optional
    orchestrator: true              # optional; applied at creation only
    prompts:
      onCreate: |                   # the session's first prompt, delivered once
        ...
      onRestart: |                  # sent after each server restart to the running session; at most 4000 characters, newlines become spaces
        ...
    timers:
      - key: hourly
        intervalSeconds: 3600
        action: check the queue
    children:                       # same shape, without `orchestrator` and `children`
      - key: watch-helper
        branch: ops/watch-helper    # `repository` is optional here and defaults to the parent's
        prompts: { onCreate: "...", onRestart: "..." }
```

Identity:

- Repository: its binding, else an already registered repository with the same canonical path is adopted (bound, not changed).
- Endpoint: its `id`. There is no binding row for endpoints.
- Session (a parent or a child): its binding, else a session of that repository whose `worktree_id` equals `branch` is adopted (bound, not changed).
- Timer: its binding, key `<sessionKey>/<timerKey>`. A timer cannot be adopted: nothing on a timer names the config entry.

Keys are unique per kind across the whole file: sessions and children share the `session` kind, and a timer key is unique within its session. The `repository` of a session (and of a child, when given) must name a key in `repositories`, or the whole file is rejected (B2), as for endpoints.

## 6. Data model

Migration v59 (owner-approved text):

```sql
CREATE TABLE bootstrap_bindings (
  kind TEXT NOT NULL CHECK (kind IN ('repository', 'session', 'timer')),
  key TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE UNIQUE INDEX idx_bootstrap_bindings_resource ON bootstrap_bindings(kind, resource_id);
```

There is no foreign key: `resource_id` points at three tables. A binding whose resource is gone is handled by R4. PR 1 wrote `kind = 'repository'` rows; PR 2 adds `session` and `timer` rows. The kinds were in the CHECK constraint from the start, so PR 2 has no DDL.

`API_SCHEMA_VERSION` does not move in PR 1, PR 2 or PR 3: no shared schema or type is touched, and the config schema lives in `packages/server`. The inline delivery of the restart prompt moves it once, by the new notification kind (section 4). The `managedByConfig` field of the public session moves it once more.

## 7. Where it runs

Two passes, one config read:

1. **Repositories and endpoints** run at the end of `createAppContext`, after the inbound integration is initialised, awaited and wrapped so it never throws. This pass loads the file (a rejected file logs the one `Bootstrap: config rejected` line here and ends the bootstrap) and returns what the second pass needs: the config and, per repository key, the decision and the repository id. Nothing is re-read and no binding is re-resolved by the second pass, so a dry run (which writes no binding) hands over the same facts a real run does.
2. **Sessions, children and timers** run from `index.ts` right after `Bun.serve`, not awaited (`void`): a new agent calls the MCP server, which must be listening. The entry point never throws. A dry run runs at the same place; it does not need the server, it only reads.

The first pass runs before sessions are resumed or restored by anything else, and the second pass runs after the timers have been restored from the database (`restoreTimers` runs in `createAppContext`), so "is this timer present" reads the same state a running server would.

**I-11 (session lifecycle participation):** the two passes are one-shot and hold nothing per session. The keeper (section "Keeping managed sessions running") holds a pending delay per worker, and its periodic check one interval and one pending second look: a pause leaves a session alone at the next look, a delete marks its record "session gone", shutdown stops both. Creating a deleted session holds one pending wait per entry, which shutdown stops. For the delay: **pause** sets it aside (a pause participant named `managed-session-keeper`), **delete** cancels it and marks the record "session gone", **resume**, or a pause that fails, judges the set-aside exit again (after a resume the worker has a terminal, so nothing is started), **server restart** loses it (a known limit).

## 8. Keeping managed sessions running

A managed session is a session of a `sessions[]` or `children[]` entry. While the server runs, it is kept complete, not only created at start. This is one service, `ManagedSessionKeeper` (`packages/server/src/services/bootstrap/managed-session-keeper.ts`). It does six repairs: **a terminal agent that ended unexpectedly is started again**, **a deleted agent worker is created again**, **a deleted config timer is created again**, **a deleted session is created again**, **a session the server paused is resumed** and **a lost folder is created again**. An embedded agent that ended is not covered: it stays down until something starts it, such as opening it or a message delivered to it.

### What it holds, when it starts and stops

- One record per session and child entry of the config, in memory, kept under the entry's key: the key, the session id, the session's folder, the `onRestart` text and a state, `ok` | `restoring` | `gave-up` with a fixed reason. An entry that the pass did not end with a session (a read that failed, a deferred or failed entry) has a record with no session id, which the periodic check completes (see "A deleted session"). The count of a series is kept per worker. The record outlives its session. A session made by hand has a record only when it was adopted for an entry, on this start or an earlier one (an earlier adoption is found through its binding); any other has none and is never touched. An entry that is no longer in the config has no record and is never created.
- It is created only when the session pass ran for real, and it acts only after the pass has finished. No config, a rejected config, multi-user mode (B3) or a dry run create none, and nothing changes then.
- The start-up is when an agent is most likely to end, and the pass can take minutes. So unexpected exits are remembered from before the automatic resume until the pass is done, at most the latest per worker with its facts. Then the keeper handles those of its records by the normal rules. When no keeper is created they are dropped, and nothing is remembered where none can be.
- It stops first at shutdown: no pending delay fires and no start begins afterwards. No worker terminal and no embedded agent process is spawned once shutdown has begun, including for a start that was already under way. Such a refusal is not a failure: a resume answers it as its own error and leaves the session paused, and an opened worker's connection is closed so that the client connects again.
- Work runs in one queue. A trigger for a worker that is already waiting or being started is merged into it.
- A record whose session is deleted is marked "session gone" and kept. The deleted id is no longer a managed session.

### The periodic check

A deleted worker or timer sends no signal, and a deletion can be missed, so the keeper looks at every record every 60 s (a constructor option). The check is its own module; the records and the queue stay the keeper's.

- A look only reads. A read that fails is "unknown", never "missing": nothing is repaired and nothing is counted.
- It starts after the start-up pass and stops first at shutdown. A look still running when the next is due is not run twice.
- Missing is confirmed: what is seen missing is looked at again 5 s later (an option) and repaired only when it is still missing and may still be touched.
- Every repair goes through the keeper's queue and the session half of "May touch". A session that is paused, being paused or deleted, or held by a lifecycle operation is left alone and not counted. A record that is marked gone, or whose session row no longer exists, goes to the repair of a deleted session.
- The check never starts an agent whose worker exists.
- In one look a session's worker is repaired before its timers, so both are back in the same look.

### A deleted worker

A worker is missing when the live session of an entry has no worker that can receive notifications. A worker of another kind or another agent than the entry's is not missing.

- One agent worker of the entry's agent and `model` is created in the same session, resolved as the pass resolves them and through the function the UI uses to add a worker. It starts a new conversation and gets no `onCreate`. It is started as the pass leaves a new one: a terminal agent at creation, an embedded agent by `activateEmbeddedAgentWorker` right after it; a failed activation keeps the worker.
- An agent that no longer resolves: `gave-up`, one error line.
- A creation that a pause, a delete or the server's shutdown refuses is not counted, and is not logged. Nothing is created or counted while the entry's repository is not registered.
- At most 3 creations in a row per entry. A fourth is not tried (`gave-up`). The count and that `gave-up` are reset only when a periodic look sees an agent worker of the session that is 10 minutes old or older, whoever added it; a worker that is deleted before such a look resets nothing, even if it had reached 10 minutes. A server restart also clears both. It is its own state, apart from the series of ended terminals; the series of a worker that no longer exists is dropped.
- `prompts.onRestart` goes to the new worker with the fixed summary "Operator instruction from the bootstrap config (prompts.onRestart), sent because the session's agent worker was deleted and created again. Carry out the instruction in prompt." Nothing is sent when the text is empty or the creation attached the initial prompt. A failed notice does not undo the worker and is not counted.

### A deleted config timer

The decision is the pass's timer step, called for one entry: a bound timer that exists is not touched whatever the file says (R2), and a session that is not running gives `deferred`. A timer whose worker was deleted stays registered until its next tick; such a timer counts as gone, is deleted and is created for the session's current agent worker. A pause, a delete or a lifecycle operation that begins while the step reads the binding stops the step: no timer is created or deleted after it, nothing is logged, and a later look decides. There is no limit on attempts. A look that ends `failed` for a timer logs one warn line per change of reason. A timer the session made itself has no binding and is never touched (R6).

### A deleted session

A session of an entry that was deleted, running or paused, is created again while the server runs. So is the session of an entry that the start-up pass ended without one (a read that failed, a deferred or failed entry), by the same decision, at the periodic check; where a bound session is there already, the record only takes its id, and nothing is created or counted. There are two triggers, both through the keeper's queue, a parent before its children: the signal that a session was deleted, and the periodic check, which looks at the records that are marked gone and at every record whose session row no longer exists. A read that fails is "unknown" and repairs nothing.

**The wait.** Nothing is created before all of these hold: the deletion has been signalled or the row is seen gone, no worktree deletion is in progress for the folder of the old session, and 5 s have passed (a constructor option). So a worktree deletion that removes several sessions is over before the first of them is created again. The check keeps a creation back while a deletion is in progress; it does not hold back a deletion that starts during the creation (Issue [#2655](https://github.com/ms2sato/agent-console/issues/2655)).

**The decision is the start-up pass's.** One function decides for one entry, and the pass and the keeper both call it: a session that uses the branch is adopted, else the old worktree is used, else the old branch, else `baseBranch` (R4); the binding is repointed; `prompts.onCreate` is the first prompt; an embedded agent is activated; the Orchestrator mark is applied. Its inputs are read at the time of the call: the repository is the one the entry's repository binding names then, and the parent is the session in the parent's record then. The new session gets `onCreate`, not `onRestart`; an adopted one gets neither. The old conversation is not continued.

Nothing of the old session carries over. Its timers, wakeups and waiting notices end with its deletion, and no new session receives them; each config timer of the entry is created once for the new session's agent worker, in the same queue run. The old session's worker series and re-creation count are dropped. The record has the new id before anything else reads it, and the new session is sent to the clients after that.

**Asked again at the last moment.** Right before a session is created, after every read the decision needs, nothing is made when the keeper has stopped, a deletion of the folder (the old session's, or the old worktree to be reused) is running, or the parent is gone, being paused or being deleted. This is not a failure and nothing is logged; a later run looks again.

**The limit.** At most 2 creations per entry key in any 24 hours, counted in memory. The third is not made: the state is `gave-up` and one warn line is written. It is made once 24 hours have passed since the first of the two. Only a creation that made a session counts, also when the call failed after the session was there (the next look then adopts it, uncounted). When the call failed and whether a session is there cannot be read, the attempt counts too, and is tried again as after a failure. A creation that made nothing, an adoption, a blocked result, a child that waits and a repository that is not registered do not count, and the creations of a server start do not count.

**After a failure.** A creation that made nothing, and a blocked result, are tried again no sooner than 1, 5 and 15 minutes after the first, second and third in a row, then every 60 minutes, without giving up. The state stays `restoring`, one warn line is written per change of reason, and a success starts the distance over.

**An exit during the creation.** An unexpected exit of the new session's agent that arrives before the record has its id is kept, and judged by the normal rules once the record has it, with the values read when it ended. It is dropped when no session was made. When the call failed after the session was there, that session's exits, also those that arrive before it is adopted, are kept and judged the same way when the entry takes it; they are dropped when the entry takes another session.

**What is left alone.** When the old work cannot be reused, or the entry fails for another reason, nothing is made and nothing is removed. While the entry's repository is not registered nothing is made, and that is logged once.

**Children.** After a parent is created again, or another session is adopted in its place, every child session that still exists goes through the rule of "A child's parent link" (`relinkChild`). A link that was written is logged with its ids; a message that could not be sent is a warn line. A child that is left with a parent link other than the parent's new session is not counted as done: a warn line is written and the record keeps it. A deleted child is created with its parent's current session and agent worker. A child whose parent is gone waits for the parent in the same queue run, and a child whose parent is not running waits until it is; while it stays paused, nothing is logged. A child's bound session that is there already is taken also while the parent has none.

### A session the server paused

The server pauses a session on its own when a start finds its folder not visible, when the server that owned it ended during a start, and when an automatic resume at start fails after the session was already being restored. The row says who paused it (`paused_origin`, [session-pause-resume.md](session-pause-resume.md#who-paused-a-session)). The keeper resumes a declared session the server paused, once the cause is gone.

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Resume a declared session that the server paused, once its cause is gone | do: every entry, no field | not here: `resume_session` refuses a declared session (owner-confirmed 2027-01-01) | do: existing resume, unchanged | do: existing route, unchanged |
| Resume a declared session that a person or an agent paused | not here: never automatic | not here: `resume_session` refuses a declared session (owner-confirmed 2027-01-01) | do: existing resume, unchanged | do: existing route, unchanged |
| Resume a session the config does not declare | not here: the config has no entry for it | do: `resume_session`, unchanged | do: existing resume, unchanged | do: existing route, unchanged |

At each periodic check, for each entry whose session is not in memory, in the keeper's queue:

- **Only `paused_origin = server` is resumed.** `user`, `agent` and no value never are.
- **The folder is looked at first.** `ok`: the session is resumed through the resume a person uses, with its locks and its refusals, but without the repository's resume command: a server pause ran no pause command (the exception is the pause of a running session whose folder was lost, see "A lost folder"). `missing` or `unknown`: nothing is done and nothing is counted.
- **"May touch" for a session that is not running:** the server is not shutting down, the session is not being deleted or paused, and no operation holds its lifecycle lock. Otherwise it is left for the next check.
- **A session with no pause time and no owner.** An automatic resume at start that is refused before the session is restored leaves its row with neither. The keeper writes the pause time and `server` on such a row, under the same rule and holding the lifecycle lock, with the row read again under it. So it never marks a session that is being resumed, paused or deleted, and one held by an ownership conversion is looked at again at the next check. A failed write does nothing else and is tried again at the next check. An orphaned row is not marked. A session the config does not declare is not touched. The next check resumes a marked session.
- **The limit.** At most 3 failed resumes in a row per entry, then `session-not-resumed` is told once and nothing more is tried. A resume refused because something else holds the session, a folder that is not `ok` and a server shutdown are not failures. The series ends when a check sees the session still running 10 minutes after it first saw it running, whoever resumed it. A server restart also clears it.

A person who wants a server-paused declared session to stay down pauses it after it runs again; a paused session cannot be paused.

After a resume the resume digest applies as for any resume; the server sends nothing more, and `prompts.onRestart` is not sent for it.

### A lost folder

A declared session whose worktree folder was removed gets the folder back from its branch. The keeper does it at the periodic check, for sessions the config declares and no others. Every declared session is a worktree session with a branch.

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Create a declared session's lost folder again from its branch (`owner-confirmed 2027-01-01`) | do: every entry, no field | not here: automatic, nothing to call | not here: no control; the person is told | not here: no route |

**Lost** means: the folder check is `missing`, and the parent directory and the repository's main folder are `ok`, in two looks at least 60 s apart. `unknown` anywhere is never lost. The rule is one shared function, also used by the conditional wakeups.

**Never while everything is away.** When two or more declared sessions exist and the folder of every one of them is `missing` or `unknown` in the same look, nothing is repaired, and one warn line says so each time this starts. With one declared session the parent and repository rule alone decides.

**One path.** Starting only the agent again would leave the old process, the file watch, the diff push and the branch watcher on the folder that is gone, so the session goes through pause, add and resume:

1. A running session is paused by the server (`paused_origin = server`). The repository's pause command runs, as for every pause of a running session, and the session's terminals end.
2. The folder of a session the server paused is added again at the same path on the session's branch (the branch the session records, which follows what was checked out).
3. The set-up a creation runs (copied files, then the set-up command) runs, through the same code. A set-up that fails does not stop the resume; the messages then add "the repository's set-up failed".
4. The session is resumed. The repository's resume command runs when this repair is what paused the session, also when the folder came back by itself. It does not run for a session the server had paused before, or after a server restart between these steps: that is an ordinary server resume.

Nothing is done while the session is being deleted, paused or resumed, is held by an ownership conversion or is being restarted. Right before the pause the folder is asked about again.

**Checked before the pause.** What can refuse without changing anything is checked first, so a running session stays running and untouched. The same reasons are checked again before the add.

| Reason | When |
|---|---|
| `paused-by-person` | the session is paused, and not by the server. Its folder is not touched |
| `branch-gone` | the session records no branch, or the branch does not exist |
| `branch-in-use` | the branch is checked out in another worktree |
| `path-taken` | something else is now at the path, or git's registration of the missing folder is on another branch (or detached) than the session records |
| `worktree-locked` | git holds the registration of the missing worktree as locked |
| `repeated-loss` | the folder was already created again for this entry within 24 hours |
| `add-failed` | `git worktree add` failed (not checked before: it is the attempt itself) |
| `cannot-check` | git cannot be asked about the worktree, or the entry's repository is not registered (then the folder alone is looked at: `missing` with the parent `ok`) |

An orphaned session is left alone.

**Over the one registration.** git keeps the removed folder registered. The server adds over it with `git worktree add -f <path> <branch>`: no `remove`, no `prune`; the only force is the single `-f` of `add`, which git documents for a missing registered worktree and which does not delete a file. Without a registration the add has no `-f`. Right before the add the path is looked at once more (nothing is at it, the parent and the repository's main folder are `ok`) and git's registrations are read again; `-f` also lets git add a branch that is checked out elsewhere, so that reading is the only guard for `branch-in-use`. A folder that comes back between the look and the add is not touched: git refuses it as existing and the add counts as failed. A failed add leaves at most the registration of the missing folder, as before the repair, except one stopped by its 120 s limit (see the known limits), which is never counted as created. A failed add that checked the folder out all the same (a failing checkout hook) counts as created, unless git ended with its fatal status (128), which is also how it refuses a folder that is there.

**Limits.** One repair per entry in 24 hours. The limit starts over when the entry's session is replaced. After a failed add the session stays paused by the server and the add is tried again after 1, 5, 15 and then every 60 minutes, without giving up. A resume that fails after the add is counted by the limit of "A session the server paused". These counts are in memory and a server restart clears them.

**While it works.** The add and the set-up run while holding the session's lifecycle lock, so a person's resume or delete of that session is refused as busy until they end. The set-up command of a repair may run for 30 minutes. At that limit it is stopped and the set-up counts as failed: the session is resumed and the messages say so. Without a limit, a set-up that never returns would keep the session from being resumed or deleted and hold the keeper's queue until a restart, with nobody told. The set-up of a worktree creation has no such limit.

**What is not brought back.** No file is copied, restored or guessed: what was not committed is gone.

**Telling.** Two more kinds of "Telling a person", sent the same way:

| Kind | Told when | Fixed sentence |
|---|---|---|
| `folder-recreated` | each time a folder was created again | The folder of config entry <key> (session <sessionId>) was lost and was created again from its branch. Changes that were not committed are lost. |
| `folder-not-recreated` | once per entry and reason, until the folder is visible again | The folder of config entry <key> (session <sessionId>) was lost and could not be created again (<reason>). |

When the server paused the session, `folder-not-recreated` adds "The session is paused by the server and is tried again." The affected session's own agent also gets one message with the `folder-recreated` sentence after the resume, without reply instructions. When the set-up failed, both messages and the TODO end the sentence with "The repository's set-up failed." The agent's message is sent when the session is seen running, also when a person resumed it.

| Kind (reason) | Title | What you can do |
|---|---|---|
| `folder-recreated` | A lost folder of a session of the bootstrap config was created again | check the session's work: what was not committed is gone. |
| `folder-not-recreated` (`paused-by-person`) | A lost folder of a session of the bootstrap config is not created again | resume the session after restoring the folder, or leave it paused. A resume is refused while the folder is missing. |
| `folder-not-recreated` (`branch-gone`) | the same | restore the branch; the server then creates the folder. |
| `folder-not-recreated` (`branch-in-use`, `path-taken`, `worktree-locked`) | the same | free the branch or the path, or unlock the worktree; the server then creates the folder. |
| `folder-not-recreated` (`repeated-loss`) | the same | find what removes the folder; the server tries again 24 hours after the last repair. |
| `folder-not-recreated` (`add-failed`) | the same | see the server log; the server keeps trying. If the folder is there afterwards, it may be partly checked out: check it with git status. |
| `folder-not-recreated` (`cannot-check`) | the same | see the server log; check that the repository is registered. |

### The trigger and what is not started again

The only trigger of a start of an ended agent is the unexpected-exit signal of a terminal agent worker (not a pause, delete, restart or eviction, and not a server shutdown). It carries the exit code, the time of the last person's input and how long the ended terminal had been up, all read at the moment the terminal ends.

Not started again automatically by the server:

- a person's input (`lastHumanInputAt`: input of origin `human`) reached that terminal in the 30 s before the exit;
- exit code 126 or 127 (the command cannot run): the series is given up at once;
- the worker already has a terminal when the delay ends.

Otherwise the exit code plays no part. Opening the worker, a reload or a reconnecting tab starts it as before.

### "May touch"

Before a start, the keeper asks one predicate. The base is `SessionManager`'s, also used by the conversation poll: not disposed, the worker is still that session's live worker, the session is not being deleted or paused, and no operation holds its lifecycle lock. The keeper adds: no restart of the worker in flight and no conversion hold on it. A refusal, or `SessionPausingError` / `SessionDeletingError` from the start, leaves the session alone: the attempt is not counted and nothing is logged as an error. The keeper tries again after the same delay; a delete cancels it; a pause sets it aside until the session is resumed or the pause fails.

A session that is not in memory is not tried again: the count of the series is kept and nothing is logged above debug, because whatever loads the session again starts its workers itself. When its row is gone, the record is marked "session gone".

A start that throws or fails gives no exit signal, so the keeper itself schedules the next attempt of the series.

### Limits

- Delays of 5 s, 30 s and 2 min before the first, second and third start of a series.
- A series starts over when the ended terminal had been up 10 minutes or more. This is decided once, when the exit arrives: judging it again after a pause keeps the count and a give-up.
- When the third start fails or ends again, nothing more is tried: the state is `gave-up`. While given up, an exit after less than 10 minutes is left alone; one after 10 minutes or more starts a new series. A person starting the agent by hand changes nothing in this rule.
- A start that fails (an error, or a result that is not success) counts. An answer that someone else had started the terminal, or that the session or worker is gone, ends the series: not counted, no give-up.
- Delays, window and limit are constructor options for tests; there is no setting.

The keeper adds no rule about how an agent is started: it calls `SessionManager.restoreWorker`, and activation decides the template, the conversation and whether the initial prompt is attached. The initial prompt is delivered at most once across a series.

A restart requested through `restart_agent` ([session-worker-design.md](session-worker-design.md), "Restarting one other session's agent") is not an exit: it does not count, sends no `prompts.onRestart`, and does not reset a series that had given up. If it replaces a terminal the keeper had already spawned for a start still in progress, that start still counts and still sends its notice.

### `prompts.onRestart` after a start

After a start that the keeper made, the entry's `prompts.onRestart` is sent through the same notice as after a server restart (same kind, same `sourceId`, a waiting one is replaced), with this fixed summary: "Operator instruction from the bootstrap config (prompts.onRestart), sent because the agent ended unexpectedly and was started again. Carry out the instruction in prompt." Nothing is sent when the text is empty, on give-up, when someone else had started the terminal, or when this activation attached the initial prompt (activation reports that). The same predicate makes the start-up pass report `restartPromptSkipped` when this server start attached the initial prompt. The notice is not a person's input.

### Telling a person

A repair that is given up is only a log line to someone who reads the log. The server therefore also leaves a TODO and sends one message. `ManagedSessionKeeper` reports each such state to one listener (`onTrouble`); the listener (`managed-session-telling.ts`) writes and sends, keeps no keeper state, and changes no state, count or repair, also when it fails.

| Kind | Told when | Fixed sentence (`<...>` are ids and the entry's key) |
|---|---|---|
| `agent-down` | the server gives up on an ended terminal agent (`limit` or `cannot-run`) | The agent of config entry <key> (session <sessionId>, worker <workerId>) ended and the server does not start it again (<reason>). |
| `worker-not-created` | it gives up creating a deleted agent worker (`limit` or `agent-unresolved`) | A deleted agent worker of config entry <key> (session <sessionId>) is not created again (<reason>). |
| `session-not-created` | it gives up creating a deleted session (the limit of two in 24 hours) | The deleted session of config entry <key> (session <sessionId>) is not created again: the limit of two creations in 24 hours is reached. The session no longer exists. |
| `session-still-missing` | an entry has had no session for 20 minutes | The session of config entry <key> has been missing for 20 minutes and could not be created yet; the server keeps trying. |
| `child-link` | a child is not pointed at its parent's new session, while the server runs or in the start-up pass | The session of config entry <key> (session <sessionId>) could not be confirmed to report to session <parentSessionId>; its reports may not arrive. |
| `session-not-resumed` | it gives up resuming a session the server paused (3 failed resumes in a row) | The session of config entry <key> (session <sessionId>) is paused by the server and could not be resumed after repeated attempts; the server does not try again. |
| `startup-question` | an agent of a declared session has waited a minute at a question it asks on start-up | The agent of config entry <key> (session <sessionId>, worker <workerId>) has been waiting for more than a minute at a question it asks on start-up. |

No title, path, command or prompt text is in a sentence. Nothing is told for a session made by hand, in a dry run or without a keeper.

**Once.** Each kind is told once per entry when the state is entered, not while it stands (this is about the session message and the TODOs of the six kinds; a start-up question keeps its own TODO per worker). It is told again after the state was left and entered again: the entry took a session, a series started over, a link was written, or the agent left the start-up question. Two workers of one entry in the same kind give one TODO and one message, and the TODO names the first. The same state set twice in one tick is one telling; two kinds of one entry are two.

**`session-still-missing`.** The 20 minutes (one constant) count from the moment the entry was marked "session gone", or from the keeper's start for an entry that never had a session. Nothing is told when the creation was given up (that has its own kind) or when the entry takes a session first. A child whose parent entry holds no session is not told; its 20 minutes start over.

**The TODO.** Every kind but `startup-question`, which has its own TODO already. Id `managed-session:<key>:<kind>:<uuid>`; while one with that prefix is open, no second one is made, across server restarts too. It has a fixed title per kind (below), and the sentence, the time and one line, "What you can do: ...", chosen by kind and reason (below). Its scope is `global`, with the session id set when the session it is about still exists (`session-not-created` and `session-still-missing` have none, so such an item has to be adopted before an agent can resolve it), and it belongs to the server user: a session-scoped item would be withdrawn when a person deletes the broken session. The server never closes or edits it. By the TODO rules ([human-todo-list.md](./human-todo-list.md)) an agent can resolve it only from the session whose id the item carries; any session can list it with `list_todos({ global: true })`, and another one has to adopt it before it can resolve it. A failed write is one warn line, is not retried and does not stop the message.

| Kind (reason) | Title | What you can do |
|---|---|---|
| `agent-down` (`limit`) | An agent of a session of the bootstrap config is not started again | see in the agent's terminal why it ends, then open the session to start it, or restart the server. |
| `agent-down` (`cannot-run`) | the same | fix the command of the agent, then open the session to start it. |
| `worker-not-created` (`limit`) | A deleted agent of a session of the bootstrap config is not created again | see why a new agent does not last, then add the agent to the session by hand, or restart the server. |
| `worker-not-created` (`agent-unresolved`) | the same | restore the agent the config entry names, or change the entry, then restart the server. |
| `session-not-created` | A deleted session of the bootstrap config is not created again | the server tries again once 24 hours have passed since the first of the two. To have it now, restart the server; to drop it, remove the entry from the config and restart. |
| `session-still-missing` | A session of the bootstrap config is still missing | look in the server log for managed_session_recreate_failed, _blocked or _skipped, or "Bootstrap: entry failed", with this key, and check that the repository is registered. |
| `session-not-resumed` | A paused session of the bootstrap config is not resumed | see in the server log why the resume fails, then resume the session in the UI, or restart the server. |
| `child-link` | A child session may not report to its parent | tell the session to report to session <parentSessionId>, or restart the server, which links it again if the session it still names no longer exists. |

**The message.** "Sent by the server: " + the sentence + " A person may need to act; see the TODO list." It goes the way `send_session_message` goes, from the affected session, and asks for no reply. When that session does not exist, the sender is built from its last id (or the entry's key) and the label `config entry <key>`. There is one recipient: for a child entry, the session of its parent entry; for a top-level entry, the first session in the stored order of the repository's Orchestrator marks that exists, is not the affected one and has an agent worker. With none, or when the recipient would be the affected session, only the TODO is made. A paused recipient gets it when it is resumed. A refused or failed message is one warn line and is not sent again by the keeper (a stored one is delivered by the outbox as usual). After a server restart, a state that is entered again sends the message once more; the open TODO is not doubled.

### Log lines (a contract)

Ids and the entry's `key` only, never a title, path, command or prompt text.

| `event` | Level | Fields | When |
|---|---|---|---|
| `agent_worker_relaunched` | info | `key`, `sessionId`, `workerId`, `attempt`, `exitCode` | a start produced a terminal |
| `agent_worker_relaunch_skipped` | info | `key`, `sessionId`, `workerId`, `exitCode`, `reason` (`recent-input`) | an exit is left alone because a person had typed in the 30 s before it, also in a series that was given up |
| `agent_worker_relaunch_gave_up` | warn | `key`, `sessionId`, `workerId`, `attempts`, `exitCode`, `reason` (`limit`, or `cannot-run` for 126/127 with `attempts` 0) | once, when nothing more is tried |
| `agent_worker_relaunch_still_given_up` | warn | `key`, `sessionId`, `workerId`, `exitCode` | each later exit that is left alone |
| `agent_worker_restart_notice` | info (`failed`: warn) | `key`, `sessionId`, `workerId`, `outcome` | `sent`, `queued`, `skipped` or `failed`, after a start or after a worker was created again; for `queued`, a second line with `sent` when the text is typed into the terminal |
| `managed_worker_recreated` | info | `key`, `sessionId`, `workerId`, `attempt` | a deleted agent worker was created again |
| `managed_worker_recreate_gave_up` | warn; an agent that does not resolve: error | `key`, `sessionId`, `attempts`, `reason` (`limit` or `agent-unresolved`) | once, when nothing more is tried |
| `managed_worker_recreate_skipped` | warn | `key`, `sessionId`, `reason` (`repository-not-registered`) | once, until a worker exists again or the repository is registered |
| `managed_timer_recreated` | info | `key` (the timer's), `sessionId`, `timerId` | a deleted config timer was created again |
| `managed_timer_recreate_failed` | warn | `key` (the timer's), `sessionId`, `reason` | once per change of reason |
| `managed_session_recreated` | info | `key`, `previousSessionId`, `sessionId`, `decision` (`recreate`, `create`, `adopt`) | a deleted session was created again, or another session was adopted in its place. For an entry that had no session, `previousSessionId` is absent and a first creation says `create` |
| `managed_session_recreate_gave_up` | warn | `key`, `previousSessionId`, `count` | once, when the limit refuses a creation |
| `managed_session_recreate_failed` | warn | `key`, `errorName` | a creation made nothing: once per change of reason |
| `managed_session_recreate_blocked` | warn | `key`, `reason` | nothing could be made: once per change of reason |
| `managed_session_recreate_skipped` | warn | `key`, `previousSessionId`, `reason` (`repository-not-registered`) | once, until the repository is registered |
| `managed_child_relinked` | info | `key` (the child's), `sessionId`, `previousParentSessionId`, `parentSessionId` | a child was pointed at its parent's new session |
| `managed_child_message_failed` | warn | `key` (the child's), `sessionId`, `parentSessionId`, `reason` | the link was written but the child could not be told |
| `managed_child_link_not_updated` | warn | `key` (the child's), `sessionId`, `parentSessionId` | a child that exists was not pointed at its parent's new session |
| `managed_session_resumed` | info | `key`, `sessionId`, `attempt` | a session the server paused was resumed |
| `managed_session_resume_gave_up` | warn | `key`, `sessionId`, `attempts` | once, when nothing more is tried |
| `managed_session_folder_recreated` | info | `key`, `sessionId` | a lost folder was added again |
| `managed_session_folder_not_recreated` | warn | `key`, `sessionId`, `reason` (as in "A lost folder"), and `errorName` when git cannot be asked | once per entry and reason, until the folder is visible again |
| `managed_session_folders_all_away` | warn | `count` | each time every declared session's folder starts to be out of sight |
| `managed_telling_failed` | warn | `key`, `kind`, `part` (`todo` or `message`), `errorName` or `reason` | the TODO could not be written, or the message was refused |
| `managed_telling_no_recipient` | debug | `key`, `kind` | there is no session to send the message to |

A session that was created again but whose later setup step failed (the binding, for one) gets one more warn line with `key`, `sessionId` and `reason`, without an `event` name.

The second line comes from the notification's submitted callback, which lives in memory: a server restart in between loses the line, and a notice that waits for a paused session's resume digest has none.

## 9. Decision log

- An endpoint that already exists is not touched, and its secret file is not read (R2).
- A repository whose path is missing or is not a git repository fails its entry; the endpoints that name it are skipped (R7).
- Endpoint validation reuses the settings route's schemas (secret, instruction length, Reply URL); there is no second validator.
- An endpoint's `id` and its `repository` field follow the key pattern; an endpoint is `exists` when any endpoint has that id, whichever repository owns it.
- A repository adopted by canonical path is decided and logged as `adopt` (`would adopt` in a dry run); the other decisions are `create`, `exists` and `recreate`. A binding whose resource is gone and whose path is registered again by hand is `recreate` (the binding is repointed, the row is not touched).
- Repointing a binding (R4) keeps its `created_at`.
- R5 covers bindings, so in PR 1 only repositories: an endpoint has no binding, and one absent from the config cannot be told from one made by hand (R6).
- Two entries that name the same directory: the second fails, and a registered repository already bound to another key is not taken over.
- A secret file loses one trailing line break (LF or CRLF); a second one leaves the value invalid and fails the entry.
- Log levels: `exists` / `created` / `adopted` info, `recreated` / `entry skipped` warn, `entry failed` and `config rejected` error. A rejected config logs a fixed phrase naming the failing field (for example `repositories[0].path: path must be absolute`), never a value. An unknown field is named by its key.
- Logs name no repository path. The one path a line may carry is a secret file's, inside a failure reason.
- A dry run reads the secret files and checks repository paths without registering (registration itself is skipped), so it reports the same failures a real run would.

PR 2 decisions:

- **B3 is checked by the session pass.** `AUTH_MODE=multi-user` with a non-empty `sessions` logs one error line (`Bootstrap: sessions are not supported in multi-user mode`) and creates no session, child or timer; the repositories and endpoints pass has already run. A file with an empty or absent `sessions` is untouched by B3. A dry run logs the same line.
- **A session exists when its row exists, in any state.** The check reads the `sessions` table by id without hydrating the row, so a live, a paused, an orphaned and even an unreadable session all answer `exists`: nothing is resumed, repaired or prompted (R2; the one write is a child's link to a deleted parent).
- **Adoption is by repository and `worktree_id`.** Two or more sessions of a repository on one branch fail the entry (the choice would be a guess). A session already bound to another key fails the entry, as for repositories.
- **A leftover branch is the operator's, except for the work of a managed session that was deleted (R4).** All of it is decided before anything is written, in a dry run too. With no binding (first time) and the local branch already existing, with or without a worktree, the entry fails with the fixed reason `a branch with this name already exists and no session uses it; delete the leftover branch and restart`, nothing on disk changes, and its children and timers are skipped (R7); the same reason is what a retry sees after a creation that failed half way. The bootstrap never deletes a branch. With a binding whose session is gone, the old work is reused in this order:
  1. **The old worktree.** The branch is checked out in exactly one worktree, agent-console's worktree table has a record of that worktree for this repository (the main worktree does not count), the directory exists, and no session, running or paused, is located at its path. The new session is created on that path through the same session request `POST /api/sessions` makes (`type: 'worktree'` with `repositoryId`, `worktreeId`, `locationPath`): no git command, no setup command, the files in the directory untouched. The entry is `recreate` and carries `worktreeReused: true`. This is the case after End Session (`DELETE /api/sessions/:id`, MCP `close_session`), which removes the session and keeps the worktree.
  2. **The old branch.** The local branch exists and is checked out nowhere: the new worktree is attached to it (`git worktree add <path> <branch>`: no `-b`, no base branch, no fetch, so git can neither create nor move the branch). The new session continues from the old branch tip, not from `baseBranch`. The entry is `recreate` and carries `branchReused: true`. This is the case after the worktree delete (the UI's delete worktree dialog, `DELETE /api/repositories/:id/worktrees/*`), which removes the worktree and the session and keeps the branch. If git refuses the attach the entry fails with `the existing branch could not be attached to a new worktree`.
  3. **Neither.** The branch is gone too: created from `baseBranch` as the first time.
  4. **Anything else fails the entry** with `the old worktree or branch cannot be reused (checked out elsewhere, not recorded here, or a session already uses it)` and nothing changes, the binding keeps the old id: the branch is checked out in more than one worktree or in one agent-console has no record of (or the main one), the directory is gone, a session already sits at the path (a session a human started there is never adopted), or the worktree listing failed. A request refused on the old worktree fails with `a session could not be created on the old worktree`.
  A session that uses the branch (a worktree session whose `worktree_id` is the branch) is found first, before any of this. It is adopted, also when the binding is stale (R4): the decision is `adopt` (`would adopt` in a dry run), not `recreate`, because nothing is created and no first or restart prompt is sent; the binding is repointed to that session (its `created_at` is kept).
- **The session is created through `createWorktreeWithSession`**, the function the REST route and `delegate_to_worktree` use, with `autoStartSession: true`, `createdBy` the id of the server's own user (what `SingleUserMode` authenticates), the branch as written, `useRemote: true` (the default of both existing callers; a failed fetch falls back to the local branch), `initialPrompt` = `prompts.onCreate`, and the agent, model, title and base branch of the entry. `agent` is resolved like `delegate_to_worktree` does (terminal or embedded); the default is the repository's default agent. No name suggestion call is made. A reason for a failed creation is a fixed phrase (R9); the details are in the worktree service's own log.
- **Rollback.** `createWorktreeWithSession` removes the worktree it made when a step after the worktree fails (the setup command, the session creation); it does not cover a failure after it returned. The bootstrap's own first step after it is the binding write, before the Orchestrator mark, the timers and the children: whatever fails after that point leaves the session bound. If the binding write itself fails the session is complete and running, the entry is reported failed with the session id (its timers and children are skipped), and the next start adopts the session by repository and branch and writes the binding. An adopted session is not marked, so the mark of such an entry is not applied. The `onCreate` prompt is part of the creation request, so it also precedes the binding and is not sent again by the adoption.
- **The Orchestrator mark is applied once, right after the binding is written** (`addOrchestratorSession`). A failed mark keeps the session and its binding, the entry stays `create` / `recreate` with `orchestratorMarkFailed: true` in its log line, one warn line `Bootstrap: orchestrator mark failed` is written, the timers and children are still made, and the mark is not retried. An existing session (`exists`, or adopted) is never marked: when its entry says `orchestrator: true` and the session is not marked, one info line `Bootstrap: orchestrator mark absent, not changed` is written and `addOrchestratorSession` is not called, so a mark a human removed stays removed. Two sessions of one repository that both say `orchestrator: true` are both designated.
- **An embedded agent is started by the bootstrap, right after the mark.** No browser attach is coming for a bootstrapped session, so an entry whose agent is an embedded agent is activated through the entry point `delegate_to_worktree` uses (`activateEmbeddedAgentWorker`); the embedded worker delivers the session's `onCreate` prompt as its first message on that activation. It happens only for a session this start created or recreated, never for `exists` or an adopted session (R2). A failure, including "the session has no embedded agent worker", keeps the session and its binding, sets `embeddedActivationFailed: true` in the entry's log line, writes one warn line `Bootstrap: embedded agent activation failed` (the error name only), and the timers and children are still made. The bootstrap does not retry it at later starts (R2). The server's existing revival of a worker with an undelivered first prompt, at restart or resume, still applies; otherwise the agent starts when someone opens the session. A terminal agent needs none of this, it starts with its session.
- **Timer presence is read from the timer manager's memory.** The manager restores persisted timers (also those of a paused session, suspended) before the bootstrap runs, and `list_timers` reads the same map. A timer is "present" when its bound id is in that map. A timer that is bound and present is untouched whatever the file says (R2, even for a changed interval); one the agent deleted is created again (B1).
- **A timer is created only for a live session that has an agent worker.** A paused or orphaned session defers it (info line). The interval is checked against the timer manager's own bounds and the session's timer count against `MAX_TIMERS_PER_SESSION` before anything is written, in a dry run as well; a violation fails the entry.
- **The timer and its binding cannot diverge.** The timer manager saves a new timer's row in the background (a failed save only logs and leaves a timer that is lost at the next restart). `createIntervalTimerWithSave` hands back the timer together with the promise of that very save (`saved`: `saved`, `failed` or `volatile` when there is no store), so the outcome cannot be missed or asked for too late. The binding is written only for `saved`; any other outcome removes the timer and fails the entry (`timer could not be saved`). When the binding write fails after the row was saved, the bootstrap waits for the row to be deleted (`deleteTimerAwaitingRow`): if it is gone the entry fails with `timer created, but the binding could not be written` and the next start creates the timer afresh; if the delete fails too the entry fails with `timer created, the binding could not be written, and the timer could not be removed`, and the row survives (it returns as an unbound timer at the next restart, and the next start creates a second one: this is the one residue the bootstrap reports instead of hiding). So what is guaranteed: a binding exists only for a timer whose row was written; a failed binding write leaves no row unless the delete itself failed, and then the report says so.
- **A bound timer must belong to the session it is for.** A bound timer that is still in memory but belongs to a different session than the one now bound to the entry (the session was recreated) is treated as gone and created again for the new session.
- **A binding write that has to repoint falls back to creating the binding** when the binding row vanished between the read and the write; a failure to write a binding is logged by error name only.
- **The session ports are built inside the pass's `try`.** A failure in building them is one error line (`Bootstrap: sessions failed unexpectedly`), not a thrown error in `index.ts`.
- **A branch or base branch that starts with `-` is rejected** by the config schema (git would read it as an option).
- **Logs.** `session` and `timer` entries and their notices use the same lines as PR 1; the session pass ends with `Bootstrap: sessions report` (counts and decisions, no text). R5 lists bindings of kinds `session` and `timer` whose key left the config, and leaves them and their resources alone.
- **The default file reader opens the path once.** It opens with `O_RDONLY | O_NONBLOCK`, reads the file type from the opened handle, refuses anything that is not a regular file, reads through that same handle and closes it on every path, so a file swapped for a FIFO between a check and a read can no longer block the start-up.

## 10. Known limits

- **A lost folder:** uncommitted and ignored files are not recoverable. Terminals of the session end and start again, and the repository's pause and resume commands run when the repair itself paused the running session. After a server restart between the pause and the resume, the pause command has run and the resume command does not, and the set-up may not have run. A session made by hand in the same folder is not paused: its processes stay on the removed folder until it is restarted. Not measured: a real CLI finding its conversation in the folder created again, and multi-user mode.
- **A partial checkout left by an add that was stopped** (its 120 s limit): the next check finds the folder `ok` and resumes the session in a folder that may be partly checked out. Nothing is deleted and nothing committed is lost; the `add-failed` TODO and message tell the person to check it.
- **A person's or an agent's pause that arrives while the repair is pausing** joins that pause and the session is recorded as theirs: it is not resumed, and its folder is left alone as for any pause that is not the server's. One asked for after that pause has ended finds the session already paused, changes nothing, and the session is resumed once the folder is added.
- **When the worktrees' parent directory is itself a mount point and the config declares one session,** an unmounted disk looks like a lost folder, and the folder is added inside the empty mount point.
- **Trust the repository for the agent before using `prompts.onRestart`.** Once per repository, as the OS user that runs the sessions: open the agent of one of its worktrees (for example the first managed session's) and answer its trust dialog. The trust is kept for the repository's location, not per worktree, so every later worktree of that repository starts without the dialog; rely on the restart prompt only after that. A terminal agent that is waiting at its folder-trust dialog is not recognised as such: after the readiness time cap the restart prompt is typed into the dialog, which can answer it and exit the agent. The prompt then counts as delivered and is not sent again. The same holds for every notification typed into a terminal; tracked in Issue [#2244](https://github.com/ms2sato/agent-console/issues/2244).
- **Duplicate YAML mapping keys are not rejected.** `Bun.YAML` keeps the later value of a repeated key, so a populated `repositories:` followed by a second `repositories: []` applies nothing for that section. Detecting it needs a parser that exposes duplicates, and a new dependency is out of scope for this PR; a line scan of the non-indented `key:` lines would find repeated top-level sections (block-scalar content is always indented), and nested duplicates would need a real parser. Recorded for a later PR.
- **A dry run in multi-user mode can report a repository owned by another OS user as failed.** A real run adds the repository to the server's `safe.directory` list before Git reads it; a dry run is read-only and cannot, so Git may refuse the read. The real run is the authority.
- **A child that has not yet received its initial prompt when its parent is created again receives that prompt later with the old parent's ids; its reports then fail until it is told again (the next re-link, or a person).**
- **A running child keeps the old parent ids in its environment until its next start.**
- **A re-link message that could not be sent is not sent again.** The link is already written, so the next start finds nothing to do. (A link that could not be written is tried again at the next start.)
- **A pause that fails after it stopped the workers leaves them stopped;** the caller gets the error and nothing starts them again.
- **A start or creation that never returns stops the repairs until the server is restarted**; the entry's state stays `restoring`.
- **The keeper's counts and states are lost on a server restart.**
- **A session paused before the server recorded who paused it is not resumed;** a person resumes it once.
- **An older server version started on the same database does not maintain `paused_origin`:** it keeps a stored value when it resumes or pauses a session, so after going back and forth a pause made by a person under the older version can read as the server's and be resumed. Before the previous version is started on this database, with the server stopped, run `UPDATE sessions SET paused_origin = NULL` (then nothing is resumed by the server after rolling forward).
- **A person is told only in the TODO list and by the message to one session.** Nothing leaves the server.
- **An expired sign-in and a permission prompt are not detected,** and a creation that keeps failing or being blocked is told only as `session-still-missing`.
- **An agent whose minute at a start-up question ends before the start-up pass has finished is not told to its parent;** the TODO for it is made. It is told once the agent has left the question and asks again.
- **With two terminal agents in one entry, a second agent's give-up is not told while the other's still stands.**
- **A deleted worker or timer is back after up to about 65 s** (the period plus the second look).
- **The count of created sessions is lost on a server restart,** and the restart itself creates a missing session.
- **A session that is created again does not continue the old conversation.**
- **Until the keeper exists nothing is created:** before the start-up session pass has returned, on a dry run, in multi-user mode and without a config.
- **A session is created in the repository that the entry's repository binding names at that moment,** which can differ from the one the start-up pass resolved.
- **While a session is being created it is not yet a managed one:** until the record has its id, the MCP refusals do not hold for it.
- **A worktree deletion that starts while a session is being created on the same folder is not held back.** Creating a session takes no lock against it, for a person's creation too. The new session can be left without its folder; tracked in Issue [#2655](https://github.com/ms2sato/agent-console/issues/2655).
- **A worker created again starts a new conversation** and gets `onRestart`, not `onCreate`.
- **Deleting a managed session's worker in the UI gives no warning yet.**
- **The Maintenance page's "Delete Invalid Session" dialogs do not say that a managed session comes back:** the page holds validation results, not sessions.
- **The forced deletion of a worktree after a failed deletion (the task page's "Force Delete") does not say it:** the task holds no session object.
- **A delete button shows the notice only when the client's copy of that session carries `managedByConfig`.** A copy received before the start-up session pass returned does not carry it until the server sends the session again, and a dialog already open keeps the copy it was opened with (the sidebar's paused row).
- **An agent waiting at a dialog has not exited and is not repaired.**
- **An agent that took the restart instruction and then ended gets it again**, at most once per start.
- **Input sent through the REST message route or another websocket client counts as a person's input,** whoever sent it.
- **Until the start-up session pass has returned, and for the whole run when the keeper could not be started, a declared session is not yet managed:** it is not refused and has no `managedByConfig`. A client that was already sent the session gets the field when the server sends it again after the pass.
- **A failed read in the start-up session pass leaves that entry's record without a session until a periodic check completes it** (about a minute): until then neither the keeper's restart nor the refusal covers its session.
