# Session Pause/Resume Design

## Goal

Enable users to free up memory by pausing sessions while preserving all session data for later resumption. Currently, "Stop Session" deletes the session entirely, forcing users to recreate sessions and lose metadata like titles. The goal is to provide a lightweight way to manage resource usage without losing work context.

**Key outcomes:**
- Users can pause sessions to free memory (PTY processes terminated)
- All session metadata (title, worker configuration, output history) is preserved
- Users can resume sessions seamlessly with the same session ID
- Clear distinction between Active and Paused states in the UI

## Background

### Current Behavior (Problem)

The current "Stop Session" and "Restore" flow has these issues:

1. **Stop Session** calls `deleteSession()` which:
   - Kills all PTY processes
   - Deletes session from memory
   - **Deletes session from database**
   - **Deletes worker output files**

2. **Restore** (on worktree rows) creates a **new session**:
   - New session ID
   - Title must be re-entered
   - Previous session metadata is lost

3. **Memory consumption**: Sessions with "Open" button consume memory because:
   - Session object exists in `SessionManager.sessions` Map
   - PTY processes are running for each worker
   - Output buffers are held in memory

### Terminology Confusion

Current UI uses inconsistent terminology:
- "Stop Session" → Actually deletes the session
- "Restore" → Actually creates a new session
- "Open" vs "Restore" → Confusing distinction

## Design

### Scope

**In scope:** Worktree Sessions only

**Out of scope (for now):** pausing Quick Sessions
- Quick Sessions continue to use Stop = Delete behavior; no operation pauses one
- The one exception is a server start that does not resume the session, because it cannot see the folder or the server that owned the session ended during the start (see [Server start when the folder is not visible](#server-start-when-the-folder-is-not-visible)): the session is saved as paused, listed in the sidebar with the other paused sessions, and resumed from there. A session of the bootstrap config that the server paused is also [resumed by the server itself](bootstrap-config.md#a-session-the-server-paused)

### Session States (Worktree Sessions)

```
┌──────────────────────────────────────────────────────────────────┐
│                         Session States                            │
├────────────────────────────────┬─────────────────────────────────┤
│         Active                 │           Paused                │
├────────────────────────────────┼─────────────────────────────────┤
│ • In memory (SessionManager)   │ • NOT in memory                 │
│ • PTY processes running        │ • No PTY processes              │
│ • serverPid = current PID      │ • serverPid = null              │
│ • Shown in sidebar             │ • Shown in dashboard only       │
│ • Button: "Open"               │ • Button: "Resume"              │
│ • Menu: "Pause"                │ • (No menu - not active)        │
└────────────────────────────────┴─────────────────────────────────┘
```

### State Transitions

```
                    ┌─────────┐
      Create ──────►│ Active  │◄────── Resume
                    └────┬────┘
                         │
                       Pause
                         │
                         ▼
                    ┌─────────┐
                    │ Paused  │
                    └─────────┘
                         │
                       Delete (optional, for cleanup)
                         │
                         ▼
                      (Gone)
```

### Data Preservation

| Data | After Pause | After Resume |
|------|-------------|--------------|
| Session ID | Preserved | Same ID restored |
| Title | Preserved in DB | Restored |
| Created timestamp | Preserved in DB | Restored |
| Worker configuration | Preserved in DB | Restored (new PTY spawned) |
| Terminal output history | Preserved in files | Restored |
| Claude conversation | Preserved in worktree `.claude/` | Continued with `-c` |

### Database Schema

Whether a session is paused is read from the `serverPid` field. The `sessions` table also records when it was paused (`paused_at`) and by whom (`paused_origin`, see [Who paused a session](#who-paused-a-session)) (the pause and resume commands add two columns to `repositories`, see [Pause and resume commands](#pause-and-resume-commands)):

```typescript
interface PersistedSession {
  id: string;
  type: 'worktree' | 'quick';
  locationPath: string;
  title?: string;
  createdAt: string;
  serverPid: number | null;  // null = Paused, number = Active
  pausedAt?: string;
  pausedOrigin?: 'user' | 'agent' | 'server';
  workers: PersistedWorker[];
  // ...
}
```

#### Who paused a session

The column `sessions.paused_origin` says who paused a paused session. It is written and cleared with `paused_at`; no row holds an origin without a pause time. It is stored only: no wire schema carries it. The pause an ownership conversion makes is recorded as the person's who started the conversion.

| Value | Written by |
|---|---|
| `user` | a person: the REST pause route, and an ownership change a person asked for |
| `agent` | the `pause_session` MCP tool |
| `server` | the server's own decision: a start that cannot resume the session, a failed automatic resume at start, and the session keeper ([a stopped session with no pause](bootstrap-config.md#a-session-the-server-paused), [a lost folder](bootstrap-config.md#a-lost-folder)) |
| null | not paused, or paused before the column existed. An unknown stored value reads as null |

A resume that fails keeps the value the row had. If the row was not paused (the automatic resume at start), it is written as `server`. A pause made while a resume was failing keeps its own time and value.

### API Changes

#### New Endpoint: Pause Session

```
POST /api/sessions/:id/pause
Response: { success: true, pauseCommandResult?: HookCommandResult }
```

Server behavior:
1. Kill all PTY processes
2. Run the repository's **pause command** (worktree sessions only; see [Pause and resume commands](#pause-and-resume-commands)). The pause always completes: the command's outcome is returned in `pauseCommandResult` and is never a reason to refuse the pause
3. Keep session in database
4. Set `serverPid = null`
5. Remove from in-memory `sessions` Map
6. **Do NOT delete worker output files**
7. Broadcast `session-paused` event

#### New Endpoint: Resume Session

```
POST /api/sessions/:id/resume
Response: { session: Session, resumeCommandResult?: HookCommandResult }
```

Server behavior:
1. Load session from database
2. Run the repository's **resume command** (worktree sessions only), after the worktree path is confirmed to exist and before any worker starts, so the resources the workers need are back first. The resume always completes: a failed command is reported in `resumeCommandResult`
3. Create in-memory session object
4. Restore workers (spawn new PTY processes with `continueConversation: true`)
5. Set `serverPid = current PID`
6. Broadcast `session-resumed` event

#### When a resume does not happen

A session that exists is never reported as not found. The one rule behind the table: `resumeSession` returns `null` only when the row does not exist; every other outcome throws.

| What happened | REST resume | MCP `resume_session` | Reattach | Automatic resume at start | Resume inside an ownership change |
|---|---|---|---|---|---|
| The row does not exist | 404 | "Session not found: `<id>`" | not concerned | error log, `reason: 'no_session'` | the conversion's own words |
| A value in the agent command is refused | the refusal message, same status as creating a session | the refusal message | the refusal message (`ACTIVATION_FAILED`) | error log, `reason: 'agent_command_refused'`, `refusal`: the refusal message | the conversion's own words |
| The terminal cannot start for another reason, or saving the resumed state fails | 500, `session_start_failed`, "The session could not be started. See the server log." | the fixed text | "Failed to start process. Check permissions and system resources." (a failed save is not concerned) | error log with the code | the conversion's own words |
| Another operation on the session is in progress | 409, `session_busy`, "Another operation on this session is in progress. Try again shortly." | the fixed text | not concerned | error log with the code | not concerned |

The text of an unknown error while starting the terminal or saving the resumed state goes to the server log only; an error before that is answered by the shared error handler (see [Issue #2604](https://github.com/ms2sato/agent-console/issues/2604)). A failure while the session's environment variables or output path are resolved gets the same rollback as a failed start: the session leaves memory and stays paused. The rollback stops everything running for the session, whether the resume, an attach or a client started it: first the session is marked as ended by a pause (from then on the spawn guard refuses an activation that has not spawned yet, answering that the session is pausing), then embedded agents are stopped, the session leaves memory, and every worker with a terminal is killed. The folder checks have their own outcomes (see [Server start when the folder is not visible](#server-start-when-the-folder-is-not-visible)).

### Pause and resume commands

A repository can configure a `pause_command` and a `resume_command` (columns on `repositories`, edited beside the setup and cleanup commands). They are shell commands run through the same `executeHookCommand` as the setup and cleanup commands, with the same template variables (`WORKTREE_NUM`, `BRANCH`, `REPO`, `WORKTREE_PATH`). The motivating case is a worktree that started Docker containers: `docker compose stop` on pause and `docker compose start` on resume.

- **Triggers.** `POST /api/sessions/:id/pause` and the authorized MCP `pause_session` tool (see the MCP Surface subsection below) are the two pause requests. The server pauses a running session by itself in one case, the [lost folder](bootstrap-config.md#a-lost-folder) of a declared session. All of them call `sessionManager.pauseSession`, so that is where the pause command runs regardless of which path reached it. Where the server itself records a stopped session as paused, it runs no pause command. Every resume goes through `resumeSessionInternal`, so the resume command lives there rather than in the route, behind a `runResumeCommand` flag: true for a user resume, false for the resumes the server makes by itself (the auto-resume at server start, and the resume of a declared session the server paused), with one exception: the resume of a session the lost-folder repair itself paused runs it, after the pause command that pause ran. Server-only restarts leave containers running and run no pause command, so running the resume command there would start things twice; the skip is logged at INFO per session. A server restart does not run the pause command: sessions become hibernated through `serverPid` handling and no pause call exists on that path (it becomes a row of the table below when graceful shutdown lands).
- **Failure.** Pause and resume always complete. The command's result (`success`, `output`, `error`) is returned in the response and the client shows a non-blocking failure dialog; success shows nothing.
- **Time box.** Unlike setup and cleanup, these two run under a time box: `serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS`, default 60 s, overridable through the `SESSION_HOOK_COMMAND_TIMEOUT_MS` environment variable (a positive integer in milliseconds; anything else falls back to the default). A hanging command therefore cannot hang the pause request, which returns at the deadline on both branches. On a timeout the direct (single-user) branch signals the command's whole process tree as observed at the deadline (SIGTERM, then SIGKILL after a short grace), so a grandchild such as `sleep` does not outlive it; a process that re-parents itself or changes process group before the deadline can still escape. The elevated (multi-user) branch also returns at the deadline (the helper's cleanup, which waits for the pipes to close, finishes in the background), but the helper's own timeout kills only the spawned shell and leaves the same grandchild residue: that gap is tracked in [Issue #2203](https://github.com/ms2sato/agent-console/issues/2203). The time box therefore bounds both commands wherever they run, the lost-folder repair's pause and resume included; the auto-resume at server start runs no command and cannot be stalled by one. Setup and cleanup keep their current no-timeout behaviour.
- **Identity.** In multi-user mode the command runs as the session owner via `resolveSpawnUsername(session.createdBy, userRepository)`, the resolver resume already uses for its worker spawns (shared sessions: the shared account). Single-user mode spawns directly.
- **Scope.** Worktree sessions only (quick sessions cannot be paused). A session whose repository is gone, or whose command is empty, runs nothing and returns no result.

#### Surfaces

| operation | repository settings form | repository detail page | repository card | MCP `update_repository` | MCP `list_repositories` | REST `PATCH /api/repositories/:id` | pause/resume result UI |
|---|---|---|---|---|---|---|---|
| configure pause command | do: textarea "Pause Command (optional)", placeholder `docker compose stop` | do: "Pause Command" row | not here: the card shows only the setup command today (same as cleanup) | do: `pauseCommand` param, echoed in the result | not here: cleanup is not listed either | do: `pauseCommand` in the request schema | -- |
| configure resume command | do: textarea "Resume Command (optional)", placeholder `docker compose start` | do: "Resume Command" row | not here (same) | do: `resumeCommand` | not here | do | -- |
| run pause command | -- | -- | -- | not here (`update_repository` only edits the command text; see the MCP Surface subsection below for the separate `pause_session` tool, which runs it) | -- | -- (`POST /:id/pause` runs it) | do: on `pauseCommandResult.success === false` the failure is recorded on the session's stop task in `SessionStopTasksContext` (root) and a non-blocking failure dialog renders at the root over the current page; the normal navigation is unchanged (it does not wait for the dialog); success shows nothing |
| run resume command | -- | -- | -- | not here (see `resume_session` below) | -- | -- (`POST /:id/resume` runs it) | do: the same root-level dialog on `resumeCommandResult.success === false`; every resume caller (session page, dashboard banner, sidebar) reports into the same slot; success shows nothing |
| run resume command on a resume the server makes by itself (at start, or of a session it paused) | -- | -- | -- | -- | -- | -- | not here: a server restart resumes workers only; the resume command runs only on a user resume, after its pause command (owner, 2026-10-18). A pause the server makes at start runs no pause command. The one exception is a [lost folder](bootstrap-config.md#a-lost-folder): the server pauses a running declared session as any pause does, pause command included, so its own resume runs the resume command |
| run on server shutdown / restart | -- | -- | -- | -- | -- | not here: no pause call exists on that path; becomes a row when graceful shutdown lands | -- |

Owner confirmation of the user-facing cells: owner-confirmed 2026-10-18.

Implementation notes for the two decisions above:

- **Where the failure is held.** The `session-paused` WebSocket frame reaches the client before the pause response, and the session page, which issued the request, unmounts when that frame arrives. State kept in the page or its dialog is therefore lost before the response carrying `pauseCommandResult` lands, so the failure lives at the root, where the pause task already lives.
- **Resumes the server makes by itself.** `initialize()` calls `resumeSession(id, false)`, and `resumeSessionPausedByServer` passes `false` unless the caller paused a running session itself ([a lost folder](bootstrap-config.md#a-lost-folder)), so the resume command is skipped there while workers are still resumed; the REST resume passes the default `true`.

#### MCP Surface

MCP tools `pause_session` and `resume_session` (Issue #2315) let an agent pause and resume a session it may operate, so a delegate that is waiting a long time (for example, for a human merge) can stop holding memory and processes. Both tools call only `sessionManager.pauseSession` / `sessionManager.resumeSession` -- the same entry points the REST routes call -- so this subsection is additive to the REST/UI behaviour described above, not a second implementation of it.

**Authorization (MCP only; REST stays ungated, a team operation per owner decision 2026-10-14).** Both tools take `sessionId` (the target) and `fromSessionId` (the caller, resolved via `resolveSelfIdentity` exactly as `send_session_message` does). A call is allowed when ALL of the following hold, checked in this order, before any state change and before either tool's idempotent "already paused" / "already live" answer:

1. **Ownership** -- `checkCallerOwnsSession(caller, { sessionId: target.id, createdBy: target.createdBy }, mode, { toolName })`, the same gate `close_session` / `remove_worktree` use. Both tool names are in `SESSION_CLAIMING_TOOLS` (`session-claiming-tools.ts`).
2. **The caller session exists in memory** -- `sessionManager.getSession(fromSessionId)`, else the `send_session_message`-style "Sender session ... not found" error.
3. **Relationship** -- `checkPauseResumeRelationship` (`packages/server/src/mcp/pause-resume-authorization.ts`, a pure function): `target.parentSessionId === fromSessionId`, OR the target is a worktree session and `repositoryManager.getRepository(target.repositoryId)?.orchestratorSessionIds` includes `fromSessionId`.
4. **Not self** -- `fromSessionId !== target.id`, checked first inside `checkPauseResumeRelationship`: a session can never pause or resume itself through MCP, even when it is its own repository's designated Orchestrator.

Rule 3's Orchestrator fallback exists because `parentSessionId` is fixed at creation; when an Orchestrator session is replaced, its paused delegates would otherwise be un-resumable through MCP -- the same fallback inbound event routing already uses for a dead parent. Under the default `AGENT_CONSOLE_MCP_AUTH=warn`, a tokenless terminal agent's `fromSessionId` is self-declared, so rule 3 is a guard against a wrong id rather than a security boundary, the same standing as every other session-claiming tool in that mode.

**Decision table:**

| Surface | pause | resume | list / status |
|---|---|---|---|
| MCP | `pause_session`: rules 1-4 above. Worktree sessions only (a quick target is refused after authorization, as "Quick sessions cannot be paused"). | `resume_session`: rules 1-4 above. | `list_sessions`: unchanged by default; `includePaused: true` appends paused sessions (each with `paused: true`, `pausedAt`, and `activityState: 'unknown'` workers). `get_session_status`: also answers for a paused session (`paused: true`, `pausedAt`); a live session's answer gains `paused: false`. Both stay ungated reads. |
| REST | unchanged (`POST /api/sessions/:id/pause`, ungated) | unchanged (`POST /api/sessions/:id/resume`, ungated) | unchanged |
| UI | unchanged | unchanged | unchanged |

**Results and boundaries:**

`pause_session` result: `{ sessionId, state: 'paused', changed: boolean, pausedAt: string, pauseCommandResult? }`. `resume_session` result: `{ sessionId, state: 'active', changed: boolean, workers: [...], resumeCommandResult? }`.

| Target state at call time | `pause_session` | `resume_session` |
|---|---|---|
| declared in the bootstrap config (a [managed session](bootstrap-config.md#refusals-for-declared-sessions)), running or paused; the rows below are for other sessions | refused with the managed-session refusal; nothing changes | refused with the same text; nothing is started |
| live, worktree | pauses; `changed: true` | `changed: false`, no resume command run, nothing activated |
| live, pause in flight (`sessionManager.isPausing(id)` is true) | joins it; `changed: true` | error (the session is being paused); nothing is resumed. Call `resume_session` again once the pause has completed |
| paused | `changed: false`, `pausedAt` from the row, no pause command run | resumes; `changed: true` |
| live, quick | error "Quick sessions cannot be paused" | n/a |
| orphaned row | error (not found as a pause target) | error carrying `SessionOrphanedError`'s message |
| unknown id | error "Session not found: `<id>`" | error "Session not found: `<id>`" |
| resume does not happen (see [When a resume does not happen](#when-a-resume-does-not-happen)) | n/a | error carrying that outcome's message (the session stays paused). A "busy" answer describes only this call: the other operation may still succeed, so call `get_session_status` for the current state |

**Ordering: send a message before resuming, not after.** `send_session_message`'s description states this directly (and accepts a paused target: the message is deferred, see "Data Preservation" above). Sending immediately after `resume_session` races the agent reaching its prompt; sending first and then calling `resume_session` delivers the message in the resume digest, which already waits for the agent to be ready. A `resume: true` flag on `send_session_message` was considered and rejected for this reason -- the existing two-call order already does it, and does it better.

**The resume digest's delivery is best effort.** A successful `resume_session` response (`changed: true`) confirms the session is active again; it does NOT confirm the deferred digest was delivered. The flush (see "Notifications addressed to a paused session's worker are deferred, not dropped" below) runs separately, after the response, and can be refused after the read-more file was written and the deferred rows were removed -- in which case the entries are not lost (the read-more file is a superset, written first) and the digest is recorded and retried by the notification outbox under its retry policy (see [Notification outbox](#notification-outbox): a PTY worker every 60 seconds, an embedded worker at 1, 5 and 30 minutes after the first refusal and then on its next trigger) (a failure to record it leaves the worker without the digest text). The "send a message, then resume" ordering above is still correct; it just does not guarantee the message was seen.

**`close_session` and `remove_worktree` reach a paused session too, without resuming it (Issue #2316).** Both tools resolve their target as: live session first, otherwise the paused row (`sessionManager.resolvePausedMessageTarget`) -- an orphaned or otherwise-unreadable row, and an unknown id, still answer `Session not found: <id>`. The ownership gate is unchanged (`checkCallerOwnsSession`, the ids above under "Ownership"); no relationship rule is added, since neither tool has one today. On a paused target, `close_session` calls `sessionManager.forceDeleteSession` (the same path REST's `DELETE /api/sessions/:id` uses) instead of `deleteSession`; `remove_worktree`'s underlying `deleteWorktree` service (`worktree-deletion-service.ts`) also collects the paused worktree sessions at the target path from `sessionManager.getAllPausedSessions()`, alongside the live ones from `getAllSessions()`, so a paused session is protected by the main-worktree check and cleaned up on a successful removal the same way a live one is. Neither tool ever resumes the session or starts a worker.

| Target at call time | `close_session` | `remove_worktree` |
|---|---|---|
| live | unchanged | unchanged |
| paused worktree session, caller owns it | row deleted through `forceDeleteSession`; worktree directory kept | worktree removed, row deleted |
| paused, caller does not own it (`enforce`) | ownership error, row still paused | ownership error, worktree and row untouched |
| paused, the session is the main worktree | row deleted | error `Cannot remove the main worktree...`, row still paused |
| paused, removal fails (uncommitted changes, `force` false) | n/a | the service's error, row still paused |
| paused and a live session share the path | n/a | both deleted |
| no paused session at the path | n/a | unchanged; `getAllPausedSessions` returning `[]` changes nothing |
| orphaned row, unknown id | `Session not found: <id>` | `Session not found: <id>` |

#### Deprecate: Delete for Pause Intent

The existing `DELETE /api/sessions/:id` remains for actual deletion, but UI should use "Pause" for the common case of freeing memory.

### UI Changes

#### Session Settings Menu (Active Session)

```
┌─────────────────────┐
│ Edit Session        │
│ Restart Agent       │
│ ─────────────────── │
│ Pause               │  ← Replaces "Stop Session"
│ ─────────────────── │
│ Delete Worktree     │
└─────────────────────┘
```

#### Dashboard (Paused Session)

Worktree row shows "Resume" button instead of "Restore":

```
┌─────────────────────────────────────────────────────────────┐
│ ○ My Feature Branch                          [Resume] [Del] │
│   /path/to/worktree                                         │
└─────────────────────────────────────────────────────────────┘
```

When resumed, shows "Open" button:

```
┌─────────────────────────────────────────────────────────────┐
│ ● My Feature Branch                          [Open]   [Del] │
│   /path/to/worktree                                         │
└─────────────────────────────────────────────────────────────┘
```

#### Sidebar

Only Active sessions appear in sidebar. Paused sessions do not appear.

### WebSocket Events

#### session-paused

```typescript
{
  type: 'session-paused',
  sessionId: string
}
```

Clients should:
- Remove session from sidebar
- If viewing the paused session, show "Session Paused" message and redirect

#### session-resumed

```typescript
{
  type: 'session-resumed',
  session: Session
}
```

Clients should:
- Add session to sidebar
- Update dashboard to show "Open" instead of "Resume"

## Migration

### Existing "Stopped" Sessions

After deployment, existing sessions that were "stopped" (deleted) cannot be recovered. This is expected - the new behavior only applies going forward.

### Server Restart Handling

On server start, a session that was running when the server stopped is prepared for resume and resumed automatically. A paused or `orphaned` row, and a row that belongs to another running server, is left as it is.

### Server start when the folder is not visible

A server start never deletes a session because its folder is not visible: an unmounted disk, a database restored before its folders, or a permission error must not destroy history. `checkFolder` (`packages/server/src/lib/folder-check.ts`) is the only place that maps a filesystem error for this: `ENOENT`, `ENOTDIR` and a file at the path are `missing`; every other error is `unknown` with its code.

| Folder check at start | Row and output files | Processes | State after start |
|---|---|---|---|
| `ok` | do: kept (unchanged) | do: swept (unchanged) | resumed automatically (unchanged) |
| `missing` | do: kept | do: swept, same calls | paused; by hand, or by the server for a declared session |
| `unknown` (permission, I/O) | do: kept | do: swept, same calls | paused; by hand, or by the server for a declared session; code in the warning |
| already paused / orphaned | unchanged | unchanged | unchanged |
| other live server | unchanged; if that server ends during the start: kept | unchanged; if it ends during the start: stored worker processes signalled and swept | unchanged; if it ends during the start: paused; by hand, or by the server for a declared session |

The session is saved with `serverPid: null`, `pausedAt` set and no worker pids. One warning per session (`session_paused_at_start`, with the session id, outcome and code, no path) and one summary line with the count are logged. A session whose owner server ended during the start is saved the same way, whatever its folder check would say; its warning carries `reason: 'owner_server_ended'` and the session id. The pause command does not run and no notification is sent.

### Resume while the folder is not visible

Resume is refused and the session stays paused, unchanged, also for a session that a person paused. The sentences:

- `missing`: "This session's folder was not found. Put it back, then resume again."
- `unknown`: "This session's folder could not be read (<code>). Fix the access, then resume again."

| Operation | REST | UI | MCP |
|---|---|---|---|
| Resume, folder `missing` | do: `POST .../resume` answers 409, code `session_folder_missing`, the sentence | do: worktree and quick show the sentence in the resume-failed dialog | do: `resume_session` returns an error result with the sentence |
| Resume, folder `unknown` | do: 409, code `session_folder_unreadable`, the sentence with the code | do: same dialog | do: same |
| Resume, folder `ok` | unchanged | unchanged | unchanged |
| Resume, no row in the database | unchanged (404) | unchanged | unchanged |
| Delete / End of a paused session without a folder | unchanged ("End" works) | not here: the message of the worktree "Delete" action is Issue #2585 | unchanged |

**Maintenance page.** A session paused at start is listed there as invalid and can be deleted there, also by the bulk button. Removing paused sessions from the bulk delete is Issue #2586.

## Implementation Notes

### Pause Implementation

```typescript
async pauseSession(id: string): Promise<boolean> {
  const session = this.sessions.get(id);
  if (!session) return false;

  // Freeze timers and conditional wakeups first (every pause participant, in registration order)
  for (const p of this.pauseParticipants.values()) p.suspend(id);

  // Notify clients before killing workers
  notifySessionPaused(id);

  // Kill all PTY workers (but don't delete output files)
  for (const worker of session.workers.values()) {
    if (worker.type !== 'git-diff') {
      this.workerManager.killWorker(worker);
    }
  }

  // Remove from memory
  this.sessions.delete(id);

  // Update database: set serverPid to null
  await this.sessionRepository.update(id, { serverPid: null });

  // Broadcast state change
  this.sessionLifecycleCallbacks?.onSessionPaused?.(id);

  return true;
}
```

#### Which conversation a stopped terminal continues

A CLI can leave the conversation it was started with (`/clear`, `/resume`), and it records the current one only while it runs. So each agent worker with a terminal is asked before the pause stops it, in parallel, and a known answer becomes the worker's stored conversation id, which the pause's own save carries. The question is bounded at 5 s and never fails the pause; an unknown answer keeps the stored id.

| Trigger | Asked | Stored id |
|---|---|---|
| Pause (MCP, UI) | before the stop, each agent worker with a terminal | the current one if known |
| Pause inside an ownership conversion | not asked, the conversion reads by itself | as the conversion writes it |
| Restart that continues the conversation | before the stop | the current one if known, carried to the new worker |
| Restart to a new conversation or another agent | no | as that restart sets it |
| While running | every 60 s, each agent worker with a terminal that a person typed into | the current one if known |
| Server shutdown, start, resume | no | the stored one |

Known limit: the asked id can make [a conversion be refused](shared-orchestrator-session.md#converting-a-personal-session-to-a-shared-session) in a session with two agents in one folder.

A restart of the server does not ask, so what it brings back is the last answer. The question is also asked while workers run: one server-wide 60 s timer, started after the server start has restored the sessions and stopped on dispose. Each tick asks, one at a time, the agent workers that had a person's input after the start of their last such read; a tick still running is not started again.

1. A server that is disposing asks no further worker and applies no answer in flight. No read starts, and no answer is applied, for a session that is pausing or being deleted, or whose lifecycle lock is held (resume, conversion, prepare, parameters, deletion). The read holds nothing a pause waits for: a pause during a read asks its own question. An answer is also dropped when the worker's stored id changed during the read.
2. An unknown answer is logged only when the worker's reason changes; a known answer resets that. Pause and restart log every unknown answer.
3. The line carries the reason only, not which part of the question failed.
4. Only the timer's reads count as a worker's last read, and only they limit the warning of a failed record read to once per worker and reason until a read succeeds.
5. An agent that cannot be asked is recognised before the question is built (no user name or environment is looked up), for pause and restart too. It is not due again until the next input.
6. An input 5 s or less before a read starts keeps the worker due for the next tick. So does a dropped answer, and so does a `refused` or `unreadable` one until the third in a row with no new input: the worker is then not due until the next input. Pause and restart ask every time. A save that fails is repeated at the next tick, without asking again.
7. An input during a read keeps the worker due.

Known limit: a restart or crash of the server within 60 s after `/clear` or `/resume` still brings the old conversation back.

Known limit: an agent that changes its conversation without a person's input is not noticed until the next input. None is known: `/compact` and automatic compaction keep the id.

Known limit: when the CLI ends by itself between the question and the answer, nothing is written.

Known limit: at a pause no terminal is stopped until every agent has answered. Input typed into an agent that has answered while another is still being asked (for example `/clear`) is not seen, and the earlier conversation comes back, as it did before this question existed. The window is one read, at most 5 s. Holding that input back would be a new behaviour.

Known limit: a pause inside an ownership conversion that joins a person's pause already in flight does ask, because it is that pause; a person's pause that joins a conversion's does not.

Known limit: only the built-in Claude Code agent can answer (an agent without an implementation); custom agents keep the stored id, as before. Server shutdown asks nothing: a service restart stops the CLI at the same moment, and the shutdown must not wait.

#### Pausing is a state

The pause command makes the window between the last worker kill and the removal of the session from memory as long as the command's time box, instead of a few awaits. In that window the session is still in memory with every PTY cleared, so anything that activates a worker would start it again behind the pause. The session manager therefore keeps a `pausing` entry per session from before the first worker is killed until the pause has settled (cleared in a `finally`, so a throwing command or a failed save also clears it), and:

- a second pause request **joins** the in-flight one and gets the same outcome (HTTP 200, not 409): a double click or a retry must not surface an error for an operation that is succeeding. Who the pause is recorded as ([who paused a session](#who-paused-a-session)) is the strongest of all who asked: a person over an agent, an agent over the server, so a pause a person or an agent asked for is never taken for the server's and resumed by it. The joiner's value is written after the pause has succeeded, over that pause only, and before anyone is answered; if storing it fails, the pause counts as the first caller's;
- worker activation entry points (`restoreWorker`, `createWorker`, `activateEmbeddedAgentWorker`, `restartWorker`) are **refused** with `SessionPausingError` (HTTP 409); `restartAllAgentWorkers` skips the session and says why in its per-session result;
- a worker WebSocket opened in that window is closed with the existing `SESSION_PAUSED` code and the reason `Session is pausing`, which the client already treats as "do not reconnect";
- a resume request is not affected: the session is still in memory, so it returns the existing session and activates nothing.

**A pause and a deletion are exclusive.** A pause and a deletion of one session never run concurrently: whichever started first runs alone, and the other is refused at its entry. A deletion is refused with 409 `session_pausing` when it acquires the deletion lock, which includes a worktree removal before it touches anything. A pause is refused with 409 `session_deleting` while the session is being deleted or the deletion lock is held. "Check that the session still exists before the pause saves" was not chosen: a deletion starting after the check and committing before the save would still recreate the row.

**Saves and the pause.** Every ordinary writer of a session ends in `SessionManager.persistSession`, which saves the whole session with this server's pid and no `pausedAt`. One such save landing after the pause's own write would leave the row looking active on this server while the session is no longer in memory, and a save that straddles the pause's snapshot could put back a worker it had just removed. `SessionSaveGate` (`packages/server/src/services/session-save-gate.ts`) keeps both from happening:

- **R1. The pause takes its snapshot only when no save of the session is in flight.** `persistSession`, and the whole `removeWorkerAndPersist` operation including the in-memory removal that follows its commit, register as in flight synchronously when called and unregister when settled. Before its snapshot the pause waits until the session has none, looping so that a save started during the wait is waited for too. Then, with no `await` in between, it marks the session object as refused and takes the snapshot, and only then saves. Waiting is needed because the order in which two saves are issued is not the order in which they commit: the SQLite connection mutex is not first-in, first-out.
- **No timeout on the wait.** No database connection is held while waiting. A save that never settles already blocks the pause's own save on the same connection, so a timeout would only turn a hang into a wrong row.
- **R2. From that tick, `persistSession` and `removeWorkerAndPersist` refuse the session** until it is resumed: the live object, an object captured before the pause, and the copy `removeWorkerAndPersist` saves (it tracks the original first; a copy handed straight to `persistSession` is not marked). The mark is on the object, so an old object stays refused after a resume, which builds a new one. Nothing per session is left behind: the mark goes with the object, and the in-flight entry is dropped when empty.
- **R3. A save refused by a pause throws `SessionPausingError`** (HTTP 409 `session_pausing`). It is never silently skipped: it may report failure for a value the paused row holds, never success for a value it does not hold.
- **R4. If the pause's own save fails**, the mark is removed and saves work again; the session stays live.
- **R5. The entry checks of the activation paths stay** as described above, and `SessionManager.deleteWorker` has the same check: a delete destroys things before it saves, so it is refused (409) before it touches anything while a pause or a deletion is in flight.

**Saves and the deletion.** A deletion removes the row, and the save is an upsert, so a save of the session that lands afterwards would create the row again. The deletion uses the same gate, after its worker teardown (which saves the session itself) and before the row delete:

- It waits until the session has no save in flight, then, in one tick, marks the object as refused and removes the session from memory. The wait is needed for the same reason as in R1: the connection mutex is not first-in, first-out, so a save issued before the row delete can commit after it.
- From that tick a save of the object throws `SessionDeletingError` (HTTP 409 `session_deleting`). This covers a writer that took the object before the deletion, awaited something else, and saves afterwards. A request that arrives after the deletion finds no session, as before.
- If the deletion fails before the row is deleted, the mark is removed and the session, restored to memory, saves again. Once the row delete has committed nothing restores the session: the remaining steps are best-effort, and a failure in one is logged.

A session that is paused has no object in memory to mark: the pause left its old object refused (R2), and a deletion of it writes through the repository only. One path is not covered: a resume that fails removes its object from memory without marking it (Issue #2486).

**Accepted limit.** A writer that changes memory, awaits something else, and only then saves can be refused after its change is already in the snapshot: the caller gets 409 while the paused row holds the new value. Memory and the row agree after a resume, and the error errs toward "try again", so no rollback is added for this. A worker delete that passed its entry check before the pause and reaches its removal after the snapshot is the costly case: it is answered 409 after it has destroyed the worker's process, notification state, review annotations and message files, while the paused row still holds the worker.

**Outside the gate.** The pause's and the resume's own writes, startup initialization, and the title edit and branch sync of a session that is not in memory write through the repository directly. The last two write their one column (`update`, which never inserts), so a paused row stays paused and a deleted session stays deleted (the edit answers `session_not_found`). After the write they look in memory again and, if the session entered it meanwhile, apply the edit again through the live path, so that a later save from memory does not restore the old value; a pause in flight refusing that save is still a success, because the row is already written. Before its `update`, each of the two checks whether a `resume` holds the session's lifecycle lock, with no `await` between the check and the call, and refuses if so: the title edit answers 409 `session_lifecycle_busy`, and the branch sync returns its failure result and logs at info (the branch watcher reconciles the stale branch when it starts again during the resume). Two limits, where the edit answers success and the value is then lost: (1) its `update` commits after a resume has read the row and before that resume has put the session into memory, so the second look finds nothing, memory keeps the old value and the next save from memory writes it back. For an ordinary resume the window is now the edit's own statement: the resume has to take the lock after the check above. A conversion's own resume holds the lock as `conversion`, which is not refused, so for it the window still runs from its row read up to its `sessions.set`, including the repository's resume command when one runs. (2) A pause has taken its snapshot and its save commits after the edit's `update`, so the pause's write restores the old value.

**Alternatives not chosen.** Having the pause take the session lifecycle lock does not work: the lock is an exclusive try-lock and only one of the many `persistSession` callers takes it. Having each writer refuse while a pause is in flight does not work either: an entry check does not stop a writer that passed it, awaited, and saves after the pause's write. Taking the snapshot first and waiting afterwards leaves a removal in flight in the snapshot, and marking first then waiting then snapshotting would put refused changes into the snapshot.

**Timers and conditional wakeups are suspended by a pause.** `pauseSession` calls `suspend` on every pause participant first, synchronously, in registration order, before the pause notification and the worker kills, so no scheduled fire can be dispatched into the window or at a session that has left memory. A suspended timer keeps its backoff state (`fireCount`, step) and remembers the wait that was pending; a suspended wakeup stops polling, kills an in-flight check, and freezes its timeout. If the pause then fails and the session stays live, the rollback calls `resume` on the same participants in the same order. On a successful resume, after the session is back in memory, its workers are activated and `onSessionResumed` has run, each participant's `resume` is called in the same order and they are re-armed with the **remaining wait**: a timer with 70 s left when the pause began fires 70 s after the resume, and a wakeup runs one check immediately (so a condition that became true during the pause is reported without waiting an interval) and then at its interval, with its timeout continuing from the time that was left. Fires that would have happened during the pause are not replayed or counted, and the pause duration is excluded from every remaining wait. Suspended timers are still listed (`suspendedAt` is set) and count toward the per-session caps. A server restart while a session is paused restarts its persisted timers at the full base interval (the same contract as any restart); its persisted wakeups come back suspended (see [Conditional wakeups across a server restart](#conditional-wakeups-across-a-server-restart)). The mechanism is a set of named participants registered with `SessionManager.registerPauseParticipant(name, { suspend, resume })` (a duplicate name throws; `listPauseParticipants()` returns the names): `app-context.ts` registers `timer` first, then `conditional-wakeup`. The scheduler creation tools (`create_timer` and `create_conditional_wakeup`) refuse a session that is pausing or no longer live, so nothing is armed after the suspend ran. Each call is isolated: a participant that throws is logged at error level with its name and the session id and does not stop the others, because a pause must still complete. Resume participants are never called when the resume itself rolls back. The interactive process manager is intentionally a delete-only participant: a process started by a session keeps running through a pause (it is the agent's own command, bounded by its timeout and `MAX_PROCESSES_PER_SESSION`), and its output and exit notices, addressed to a paused session's worker, are deferred into the resume digest (`internal-process` is `defer`, see below). See invariant I-11 in `.claude/skills/architectural-invariants/SKILL.md`.

**A conditional wakeup's condition check that exits on its own.** The process-group check that follows the natural exit applies to the direct (non-elevated) path only. Under elevation the group is found by walking the wrapper's children, which is impossible once the wrapper has exited, so the group is not verified and a grandchild that outlives the leader is not detected (residual tracked in #2405). A kill that is still running, such as the one a suspend started, stays tracked, so a later delete waits for it.

**Notifications addressed to a paused session's worker are deferred, not dropped.**

- *Storage.* A deferred notification is a row of `deferred_worker_notifications` (migration v55; `session_id` and `worker_id` cascade on delete, `reply_to_session_id` is set NULL when the sender session is deleted). The table is capped at 100 rows per session, FIFO: the 101st insert deletes, in the same transaction, the oldest row of that session that is not a conversion message (none, leaving the table over the cap, when every row is one) (oldest by `created_at`, then by arrival order, the table's implicit rowid; the random `id` never orders, so rows sharing a millisecond keep the order they arrived in, in listings, in the eviction choice and in the digest) (a warn names the dropped kind). A conversion message is one from the sender `session-conversion` (see [Holding the completion message](./shared-orchestrator-session.md#holding-the-completion-message)). There is no time-based retention, rows live exactly as long as the session row, and nothing is coalesced (every process chunk keeps its own row). `kind` is constrained by the TypeScript type at write time, not by a `CHECK`.
- *Per-kind disposition.* `PAUSE_DISPOSITION` (`packages/server/src/services/pause-disposition.ts`) is the single table that lists kinds for this decision, typed `satisfies Record<PtyNotificationKind, ...>` so a new kind does not compile until it has a row. `defer`: `inbound-event`, `internal-message`, `internal-process`, `internal-todo-resolved`, `internal-todo-comment`, `internal-worker-interrupted`, `internal-paused-digest`, `internal-restart-prompt`. `suspended-at-source`: `internal-timer`, `internal-conditional-wakeup` (the pause participants stop the producer, so one arriving at the seam is a bug and is logged, not stored). `live-only`: `internal-review-comment`, `internal-reviewed`, `internal-agent-spawn-failed` (about an already-live worker, so never stored for a paused one; the two review kinds still go through the seam, which refuses them for a paused session). Producers do not defer themselves; `deliverWorkerNotification` is the only place.
- *Seam order.* `SessionManager.deliverWorkerNotification` decides in this order: (1) the session is pausing: a `defer` kind is recorded through the [Notification outbox](#notification-outbox), without waiting for a delivery in flight to that worker, and the call returns `{ ok: true, deferred: 'paused' }`, or `{ ok: true, queued: true }` when the pause has failed by the time the record is done (the outbox then delivers it) (a notification stored because the worker is held for a conversion or restarting returns `deferred: 'held'`, unless the session is pausing), any other kind fails as before with one warn naming it; (2) the session is in memory: the live path, unchanged; (3) the session is not in memory: a persisted row that is paused (`serverPid` null, `recoveryState` not `orphaned`) with a worker of that id that can receive notifications defers a `defer` kind the same way; anything else is `not-found` as before. `send_session_message` writes its message file first, treats a deferred result as success, and skips the reply-instructions write (each digest entry carries a reply hint instead). A database error while storing a deferred row returns `{ ok: false, reason: 'deferral-failed' }` and is logged at error level (it is not reported as `not-found`, which would point an operator at the wrong cause); the process router treats any reason outside its two retryable ones as terminal, so no caller changes behavior.
- *The digest.* On resume each worker receives ONE `internal-paused-digest` notification (`composePausedDigest`, `packages/server/src/lib/paused-digest.ts`): a header (`pausedAt`, `resumedAt`, `count`, `omitted`, `path`, `summary`), a framing paragraph (these arrived while paused, some may need action, some may be stale, some may need confirming with the sender; timers and wakeups were suspended and resume after this digest), then one line per entry, oldest first, each rendered with its ORIGINAL arrival time (an `internal-message` entry from a still-existing sender also carries a reply hint). At most 50 entries and 6000 characters are shown; beyond either, the OLDEST entries are dropped, the header says `omitted=N` and the body starts with "N older entries omitted, full list at <path>". The char budget is the binding limit at typical entry sizes (measured ~175 chars per rendered entry on 2026-10-24, so about 34 entries fit); the entry cap is a backstop for short entries. If more inline content is wanted, raise the char budget, never the entry cap. The full list, untruncated and grouped by worker, is written BEFORE any row is deleted to `<session data>/deferred/<resumedAt>.md` (the read-more file; written even when nothing is omitted, kept with the session data directory), and `path` on every digest of that resume names it. A crash between the write and the delete leaves the rows for the next resume and a file that is a superset, never the reverse. The digest is delivered like any other PTY notification and inherits that behaviour; in an ordinary flush, a resume into an untrusted folder shows the modal first and the digest's bytes go to it. A gated flush after a conversion does not do this: see [Holding the completion message](./shared-orchestrator-session.md#holding-the-completion-message). A "TUI at prompt" detector shared by every PTY notification is the follow-up (Issue #2244, tagged with the readiness constants and revisited together; detector thresholds are tracked in #2245).
- *Readiness gate.* What follows is the ordinary flush; a worker under [Holding the completion message](./shared-orchestrator-session.md#holding-the-completion-message) keeps its rows until its CLI has started and deletes them only after the text was written. The flush first waits, for every worker that can receive notifications and even when there are zero rows, until the worker is ready. An agent PTY worker is ready when its start command has been typed into the login shell (`worker.commandInjection`, also settled when the worker exits first, so a dead worker does not hold the flush) and ONE of these holds. **Fast path:** at least `WORKER_READY_MIN_OUTPUT_BYTES = 1024` bytes of PTY output arrived after that (`worker.postInjectionOutputBytes`; the shell's echo of the typed command counts, bytes before the login-shell sentinel do not) and at least `WORKER_READY_SETTLE_MS = 3000` have passed since the last output chunk. **Quiet path:** at least `WORKER_READY_QUIET_UNDER_FLOOR_MS = 10000` have passed since the last output chunk, or since the typing of the command when there was none, whatever the byte count. Both count from the terminal's own clock (`worker.lastOutputAt`, `worker.commandInjectedAt`), not from when the first notice asked, so a terminal that has been quiet takes its first notice at once. A timer is re-armed on each chunk; there is no polling. The cap `WORKER_READY_CAP_MS = 60000` bounds the whole wait: on timeout it logs a warn and proceeds. A command that was never typed is ready by neither path. If the PTY is gone after the typing the wait ends at once. Terminal and embedded-agent workers are ready immediately (`SessionManager.waitForWorkerReady`). Readiness of an agent terminal is decided only in `worker-readiness.ts`; the outbox, the resume digest and the conversion message read it through `SessionManager`. The rule is agent-agnostic and does not involve the activity detector, whose rate threshold does not fire on a TUI's few large redraws (see the follow-ups below). Basis: the floor is only a fast path. It sits between the shell's echo of the typed command (217 bytes with an agent that prints nothing) and an agent's first screen, both measured on 2026-12-27 at 120x30: 1850 bytes for a logged-in Claude Code at its prompt, 1952 and 1962 logged out, 1363 for its folder-trust question. A floor that a new CLI release falls under costs the difference between the two quiet times, not the cap; the info line `Agent terminal became ready under the output floor` shows that it happened. The settle window separates a frame still being drawn, or a spinner (a chunk every few tens of ms), from a prompt at rest. Two accepted risks: an agent that prints nothing for more than the quiet time before its first screen has the text typed while it is still starting, and a command that gets no `; exit` suffix and failed leaves the login shell, where the text is typed as one unknown command (see [Noticing that the agent ended](./session-worker-design.md#noticing-that-the-agent-ended)). The constants are injectable (`SessionManager` option `readiness: { minOutputBytes, settleMs, quietUnderFloorMs, capMs }`) so tests can use short times. It then takes the stored rows that the [Notification outbox](#notification-outbox) does not own (a row it recorded during this server run, including one recorded while the resume hold was up, is not paused-session material: the outbox delivers it as itself once the hold is released), and, if any are left, writes the read-more file, composes one digest per worker and deletes each worker's rows (one transaction per worker; a worker whose delete fails keeps its rows, gets no digest, and is logged with its id and row count only, while the other workers go on), releases the resume hold once after that loop, and then delivers the digests through the seam, sequentially. The rows are deleted before the digests are delivered, and each digest is delivered through the seam like any other notice: one the worker refuses is recorded as a row of its own and retried by the [Notification outbox](#notification-outbox) (a failure to record it is only logged, and the read-more file still lists every entry). If a new pause begins while the flush waits, it returns with the rows intact.
- *Ordering with the participants.* The resume request does not wait for the flush. The flush runs void-forwarded, and in its `finally` the pause participants' `resume` is called (re-arming timers and wakeups) only when the session is not pausing and is still live, checked in the same synchronous tick as the re-arm. A timer whose remaining wait reached 0 during the pause therefore fires after the digest delivery returned, never before it. Boot auto-resume flushes too; there the participant re-arm is a no-op and `restoreTimers` arms live sessions as before.
- *Digest race.* If a new pause begins between a worker's row deletion and its digest delivery, the pausing branch of the seam defers the digest itself as one row of kind `internal-paused-digest` (`source_id` is the read-more path); the next digest shows it as a single entry pointing at that file.
- *Inbound events.* `resolve-targets` treats a paused session like a live one (per-session loop, parent, and both designated-Orchestrator paths; recognised by membership in `getPausedSessions()`, orphaned excluded, hibernated-but-live sessions keep their skip). `AgentWorkerHandler` passes the inbound job id as `sourceId` and maps a `deferred` result to `handled`, so an `[inbound:*]` event for a paused session is stored as an `inbound-event` row (`source_id` = job id), its ledger row is `delivered`, and it appears in the resume digest. See [integration-inbound.md](./integration-inbound.md).

### Resume Implementation

```typescript
async resumeSession(id: string): Promise<Session | null> {
  // Check not already active
  if (this.sessions.has(id)) {
    return this.toPublicSession(this.sessions.get(id)!);
  }

  // Load from database
  const persisted = await this.sessionRepository.findById(id);
  if (!persisted) return null;

  // Create in-memory session
  const session = this.createInternalSessionFromPersisted(persisted);
  this.sessions.set(id, session);

  // Restore workers (spawn PTY processes)
  for (const persistedWorker of persisted.workers) {
    await this.restoreWorker(id, persistedWorker.id);
  }

  // Update serverPid
  await this.sessionRepository.update(id, { serverPid: process.pid });

  // Broadcast state change
  this.sessionLifecycleCallbacks?.onSessionResumed?.(this.toPublicSession(session));

  // Re-arm suspended timers and wakeups with their remaining wait (same participant order)
  for (const p of this.pauseParticipants.values()) p.resume(id);

  return this.toPublicSession(session);
}
```

### Conditional wakeups across a server restart

A conditional wakeup keeps waiting across a server restart, the same way a timer does (Issue #2533). There is no dedicated conditional wakeup design document; this file already owns the pause contract of both schedulers, so the restart contract lives here.

**Surfaces.**

| Operation | MCP | UI |
|---|---|---|
| Create / delete a wakeup | do: `create_conditional_wakeup` / `delete_conditional_wakeup`, now durable | not here: no wakeup UI exists |
| List wakeups | not here: no list tool exists today; not added by Issue #2533 | not here: same |
| Restore at startup | do: automatic, no caller | not here: automatic |

**Storage.** Migration v60 creates `conditional_wakeups`: `id`, `session_id` (foreign key to `sessions`, `ON DELETE CASCADE`), `worker_id`, `interval_seconds`, `condition_script`, `on_true_message`, `timeout_seconds` (NULL: no timeout), `on_timeout_message`, `timeout_deadline_at` (ISO 8601 UTC, set while running), `timeout_remaining_ms` (set while the session is paused), `request_username` (the OS user frozen at creation; NULL: no elevation; with `AUTH_MODE=none` it holds the server user's name) and `created_at`. A wakeup without a timeout has both timeout columns NULL in every state. The check count and the last check time are not stored and start again from 0. The condition script may contain a secret: it is stored like a timer action, never logged, and deleted with the row.

**Lifecycle of a row.** Creation inserts the row first and arms the wakeup only after the insert; a failed insert fails the tool call and arms nothing. Because the insert is awaited, the session is checked again afterwards: the creation is abandoned (row deleted, tool call fails) when the session is being deleted, an ownership conversion holds its lifecycle lock, its wakeups were deleted while the insert was pending, or its owner is no longer the one the OS user was resolved from; a session that is pausing or no longer in memory gets the wakeup suspended. The row is deleted when the wakeup completes (true, timeout, blocked), when the tool deletes it, when its session is deleted, and inside the ownership conversion's own transaction. Server shutdown deletes no row.

**Completion order.** The notification is recorded before the row is deleted. A crash in between, or a delivery that could not be recorded, leaves the row, so the next start can repeat one notification. This is accepted.

**Restore.** At startup, after the pause participants are registered, every row is restored:

- A live session: the wakeup is armed, checks its condition once immediately, and its timeout continues with the wall-clock time left (the time the server was down counts).
- The deadline passed while the server was down: one check first, then `completed_true` or `completed_timeout`, exactly one notification. A check that runs longer than `intervalSeconds` is ended by the timeout. A resume of a suspended wakeup with no time left does the same.
- A session that is not live (paused): restored suspended, keeping the remaining wait (computed from the deadline when the row holds none).
- The worker no longer exists: the row is deleted.
- The row names a worker that may not receive notifications (a `terminal` worker, stored before creation refused one): the wakeup is restored, and when it completes the seam refuses the delivery with `unsupported-worker`, nothing is typed, and the row is deleted.
- A row that cannot be restored: its worker gets one notification with status `lost` and the text "This conditional wakeup could not be restored after the server restarted. Create it again if you still need it.", then the row is deleted. When the session is paused, the notice waits for the session's resume.

Restore does not trust the stored `request_username`: a row whose name is not that of the session's current owner (or whose owner is no longer a user) is treated as one that cannot be restored, and a failed owner lookup keeps the row without arming it. A wakeup whose notification could not be recorded does nothing until the next start, which then checks the condition again.

Each check runs as the stored `request_username`, with the sandbox, permission rules and working directory resolved at check time. Restored wakeups count toward the per-session cap.

### When a conditional wakeup cannot run

**The worker was removed.** When the worker has been removed from its live session, the wakeup is deleted (row included) and nobody is notified; one warning is logged. The question is asked when a check starts, after the working-directory question, and again immediately before the script is spawned. A worker that only looks absent (the session is paused, not restored yet or resuming, or the worker is restarting) keeps its wakeup.

**States that keep the wakeup.** A check that starts while the session is pausing, being deleted or being converted asks nothing, runs nothing and sends nothing. The same is re-checked after the working-directory question, so an answer that arrives during a pause sends nothing.

Known limit: a check already preparing its sandbox can still start its script before the pause, deletion or conversion stops it. The script is then killed at once and nothing is sent.

**The working directory is missing.** Each check of a session that can be resolved first asks, as the server user (`stat`), whether the session's working directory exists, for direct and elevated wakeups alike. An exit code of the condition script is never read as this answer.

- The directory counts as missing only when it answers missing and its parent directory answers that it exists. The script is then not run and the condition counts as not met.
- It is reported only after at least two consecutive such answers, the latest at least 60 seconds after the first. Any other answer starts the count again, and so does a pause. The count is held in memory, so a server restart starts it again too.
- The timeout applies as usual; if it comes first, only the timeout notification is sent.
- The wakeup ends as `completed_blocked` with the notification "Conditional wakeup cancelled: The session's working directory no longer exists. Create a new conditional wakeup once it is available again."
- Not reported: when the parent is gone too, or when the server account cannot look at the directory. In the latter case an elevated wakeup gets no certain answer and is kept, and its script runs as before.
- Known limit: a direct child of an unmounted mount point can be misread as removed, because the mount point itself still exists.

### One-shot timers (`create_timer` with `fireAt`)

There is no dedicated timer design document; this file already owns the timer's pause and restart contract (above), so the one-shot form lives here too (Issue #2512).

**What it is.** `create_timer` takes exactly one of `intervalSeconds` (the repeating timer) and `fireAt` (a one-shot). A one-shot fires one `[internal:timer]` notification at `fireAt` and is then removed from memory and from the `timers` table. It exists for an agent that must act once on a date weeks away, without a daily "not yet" turn or an hourly polling wakeup.

**Surfaces.** Every cell is decided; `timers` have no UI and no REST route, for either form.

| Operation | MCP | UI | REST | Embedded-agent-visible |
|---|---|---|---|---|
| Create a one-shot timer | do: `create_timer` with `fireAt` | not here: timers have no UI (same as interval timers) | not here: no timer route | do: the same MCP tool (the token limits it to its own worker, as today) |
| List | do: `list_timers` (shows `fireAt`) | not here: same | not here: same | do: the same tool |
| Delete | do: `delete_timer` (unchanged) | not here: same | not here: same | do: the same tool |
| Reset | not here: a one-shot has no backoff; `reset_timer` refuses it | not here | not here | not here: same reason |

**Input.** `fireAt` is ISO 8601 with `Z` or an offset, and must be a real date (`2026-02-30` is refused, not rolled into March). It is stored and shown as UTC with `Z`. At creation it must be at least 10 seconds and at most 366 days ahead of the server clock. `backoffFactor` and `maxIntervalSeconds` are refused with `fireAt`. The `run_process` refusal, the per-session cap of 20 and the worker and session checks apply as for an interval timer, except that the `run_process` refusal applies to the interval form only.

**Storage.** Migration v58: `ALTER TABLE timers ADD COLUMN fire_at TEXT`. NULL is a repeating timer (every existing row); non-NULL is a one-shot, whose `interval_seconds` is stored as 0 and never read. In code, `TimerRecord` and `TimerInfo` are a union on `kind` (`'interval' | 'once'`), so a one-shot has no interval or backoff fields.

**Firing and delivery.** The runtime never hands `setTimeout` more than 24 hours (a delay above 2^31-1 ms fires at once): it arms `min(remaining, 24 h)` and compares the wall clock with `fireAt` on each wake, re-arming or firing. A one-shot is removed only AFTER its notice was recorded or delivered (a notice the notification outbox recorded counts: the outbox retries it), which is the opposite of the interval path (an interval timer arms its next fire before `onTick` and a failed tick is only logged), because a one-shot has no next fire to fall back on: removing first would lose the notice if it could not be recorded (`deferral-failed`, or the call threw). A refusal by a live worker (`pty-inactive`, `pty-write-failed`, `embedded-delivery-failed`) is not a reason to keep the timer: the outbox records it and retries it. Every failure other than `not-found` and `unsupported-worker` maps to `'retry'`: the notice could not be recorded (`deferral-failed`, or the call threw), or it was refused while nothing is recorded (the session was being deleted when it fired). A timer in retry is attempted every 60 seconds until its notice is recorded or the worker is gone. For a one-shot `onTick` returns a Promise of `'delivered' | 'retry' | 'gone' | 'worker-removed' | 'unsupported'`; before delivering, `app-context.ts` returns `'worker-removed'` when the session is live (not pausing or being deleted) and has no such worker, which removes a timer of either kind with a warn log. Otherwise it maps `deliverWorkerNotification`: ok (also a queued notice) to `'delivered'`, reason `not-found` to `'gone'`, reason `unsupported-worker` to `'unsupported'`, every other failure and a thrown error to `'retry'`. `'delivered'` removes the timer from memory and from the table (in that order, after the delivery). `'gone'`, `'worker-removed'` and `'unsupported'` remove it too, with a warn log (timer id, session id, worker id only). `'retry'` keeps it in memory and in the table, still listed with its `fireAt`, and arms the next attempt 60 seconds later (`ONCE_RETRY_MS`), with no cap on attempts: it ends with its session or with `delete_timer`. While an attempt is in flight the timer is not armed again; a pause during the wait suspends it like any other one-shot; a `delete_timer` during an in-flight attempt wins (the result is ignored for a timer no longer in the map). "Delivered" means the notification was handed to the worker's delivery path: written to its PTY, or written to an embedded-agent worker's process (a busy embedded worker refuses a stored notice, which keeps its row; see [Busy embedded-agent worker](#busy-embedded-agent-worker)). What happens after that write, and the delayed Enter that submits a PTY notification, are outside this guarantee, exactly as for every other system notification. **Delivery is at least once:** a crash between a successful delivery and the table delete fires it once more after the restart, marked late. Twice is preferred to never. There are two limits. The stored-notice cap: a recorded notice is dropped, oldest first and with a warn log, when its session holds more than 100 stored notices, and its timer is already gone by then (the same cap that applies to every stored notice). The embedded worker's retry schedule: the outbox retries it only 1, 5 and 30 minutes after a refusal, so a worker that stays stopped keeps the notice until its next start (see the Notification outbox retry policy). A notice written to an embedded worker's process keeps its row until the process took it (see [Busy embedded-agent worker](#busy-embedded-agent-worker)). The notification carries `timerId`, `action`, `fireCount=1`, `scheduledFor=<fireAt>` and, only when the successful attempt is 60 seconds or more after `fireAt` (or the timer was restored after `fireAt` into a live session, whatever the margin), `late=true`. `nextIntervalSeconds` and `nextFireAt` are not sent for it.

**Pause, resume, restart.** A pause never moves the fire time: a one-shot ignores the remembered `remainingMs` and recomputes its wait from `fireAt` on resume. If `fireAt` passed during the pause it fires once on resume, after the digest, where interval timers resume. `restoreTimers` restores one-shot rows from `fire_at`: a live session whose `fireAt` already passed fires once after restore completes with `late=true` whatever the margin (the miss was the restart; the 60-second rule above applies to every other fire); a session that is not live is restored suspended with `fireAt` kept. This differs from an interval timer, which restarts at the full base interval. Session deletion removes one-shots with the interval timers.

**`reset_timer`** refuses a one-shot: "A one-shot timer cannot be reset. Delete it and create a new one."

### Notification outbox

Issue #2516. Producers (timers, conditional wakeups, `send_session_message`, inbound events, `run_process`, TODO notices) only hand a notice to `SessionManager.deliverWorkerNotification`. Before this section a refused live delivery (the PTY is not active, an embedded worker fails to start) was a warn log and a lost notice; an interval timer recovered on its next tick, a one-shot and everything else did not. The seam now records the notice, delivers it, removes it on success and retries a refusal itself. Owner-approved 2026-12-19: no DDL, texts T1-T3, behaviours B1-B6 below.

**No DDL.** The outbox is `deferred_worker_notifications` (v55): it already holds session, worker, kind, `source_id`, `params_json`, `reply_to_session_id` and `created_at`, and its foreign keys already end a row when the session or worker is deleted. Retry state (timers, backoff) lives in memory only. The existing cap (100 rows per session, oldest dropped with a warn) now also covers notices waiting for an unreachable worker. `API_SCHEMA_VERSION` does not move: no new kind, no schema file touched.

**Surfaces.** Every cell is decided (owner-confirmed 2026-12-19).

| Operation | MCP | UI | REST | Embedded-visible |
|---|---|---|---|---|
| Record a notice | not here: producers call the seam; no tool | not here: same | not here: same | not here: same |
| See waiting notices | not here: no caller needs it; info log with counts | not here: same | not here: same | not here: same |
| Cancel a waiting notice | do: `delete_timer` (an interval timer's waiting tick only) | not here: timers have no UI | not here: no route | do: same MCP tool |
| Cancel a fired one-shot | not here: B3 | not here | not here | not here |
| Keep a written notice until an embedded turn has taken it | do: automatic for every stored notice; no tool | do: automatic; no control | do: automatic; no route | do: automatic; a notice written again carries `redelivered=true` |

**Steps of the seam.** Steps (0) held and (3) paused of `deliverWorkerNotification` are unchanged. Step (1), pausing, records a `defer` kind through the outbox (see Lifecycle below). Step (2), the live path, changes:

- **Record first.** `not-found` and `unsupported-worker` are rejected as before. Otherwise the row is inserted (same `insert(row, cap, neverEvictFrom)`), then the worker's queue is drained.
- **Drain.** One serial chain per worker, oldest row first (`created_at`, then arrival). For the head row: attempt today's PTY or embedded delivery. ok: delete the row, take the next (a notice typed into a terminal, or written to an embedded worker, keeps its row until the hold ends; see [Idle gate](#idle-gate-for-agent-terminals) and [Busy embedded-agent worker](#busy-embedded-agent-worker)). `not-found` or `unsupported-worker`: delete that worker's waiting rows that the outbox owns. `pty-inactive`, `pty-write-failed`, `embedded-delivery-failed` or a throw: stop, the rows stay, arm the retry. A refused head blocks the later rows, so order is kept. A busy embedded worker is such a refusal (see [Busy embedded-agent worker](#busy-embedded-agent-worker)).
- **Result.** `{ ok: true }` when the caller's own row was delivered in this call; `{ ok: true, queued: true }` when it is still stored; `ok: false` only for `not-found`, `unsupported-worker` and `deferral-failed`. Callers treat `queued` like `deferred`; `send_session_message` reports both to the sender (see [Delivery status](./inter-session-messaging.md#delivery-status)).
- **Retry triggers.** (i) A kick when the worker becomes reachable: where a terminal PTY is attached, where an agent PTY is attached AND its agent is ready (an agent's terminal is a login shell until the agent starts, so it counts as attached only when it passes the resume flush's readiness gate; until then the submit, the drain and the timed check all treat it as not attached, a notice sent meanwhile comes back `queued`, and the wait for readiness (`waitForWorkerReady`'s logic) starts once, when something first needs the terminal, and kicks the worker when it ends; the state belongs to the terminal itself, so a replaced terminal is not made ready by an older wait; a wait that ends at its cap before the agent's command was typed, because the login shell never printed its sentinel, is not readiness: the row stays, and the 60 s check starts a new wait; the resume flush still proceeds at the cap), and on a successful embedded activation; also when an embedded worker's turn ends and the worker is still free and not being stopped, if the outbox holds a row for it. (ii) Timed, with state per worker (not per row). A PTY worker with waiting rows is checked every 60 s: `pty` is read first and an attempt is made only when it is non-null, so an unreachable worker costs no write and no warn. An embedded worker follows B2.
- **Never concurrently with the resume flush.** The drain does not run for a worker whose deletion is running (see [Delivery status](./inter-session-messaging.md#delivery-status)), nor for a session that is pausing, paused, held (`conversionHolds.storesNotifications`) or in a resume hold. The resume hold is set when a resumed session enters memory and released by the resume flush once, after its delete loop (whatever the loop did: a worker whose delete failed keeps its rows and gets no digest) and BEFORE its digests are delivered (or by the resume itself when its flush never began), so the digests are recorded and delivered with the hold gone. Rows still waiting at a pause or a server restart are delivered by the resume digest (T2). The auto-resume at server start reaches that flush through the same `resumeSessionInternal` path as a user resume. The digest notice is itself recorded like any other, which closes the old loss (rows deleted, digest delivery failed, warn only).
- **Late mark (T1).** At delivery, if now minus `created_at` is 60 s or more, `fields` gains `late: 'true'` and `queuedAt` (the ISO time it was recorded). An existing `late` is not overwritten, and `queuedAt` is then not added either (the one-shot timer sets its own `late` from `fireAt`). The word is the same as the one-shot timer's `late`.
- **Notification targets (Issue #2492).** Only an `agent` or `embedded-agent` worker is a target (`canReceiveNotifications`); a `terminal` worker runs a shell and nothing the server sends on its own is typed into it. A terminal agent's shell no longer outlives its agent (for a command that gets the `; exit` suffix), so after the agent ends the worker has no terminal and its notices are stored. The seam returns `unsupported-worker` for one. The resume flush neither digests nor keeps a stored row whose worker is not a target: it deletes such rows and logs one line per session with the count and worker ids (no params). A timer that already names such a worker is deleted at its next fire, one-shot and interval alike, and logged with its timer id. An interval timer whose fire ends in `not-found` keeps ticking, as before (known limit).
- **Reply instructions** move into the seam: on the PTY branch, after the text is accepted and `opts.replyToSessionId` is set, the seam writes `buildReplyInstructions`; `send_session_message` no longer writes them. Otherwise a queued message would arrive without them.
- **`immediateOnly: true`** (option): attempt once, record nothing on the live path, today's results. Used by `conversion-message-queue.ts` only; its behaviour does not change.
- **`replaceSourceId: true`** (option): inside the worker's chain, insert the new row first, then delete that worker's older waiting rows with the same `sourceId` (a failed insert keeps the previous tick; a failed deletion of the older ones is logged and they are delivered too). Used by interval timers (`sourceId: 'timer:<id>'`); `delete_timer` of an interval timer stops the timer from firing (it stays listed), discards its waiting row, then removes it; a failed discard re-arms the timer and returns the error, so a retry finds both. A tick already on its way can be recorded after that discard, so the discard runs once more after the removal (a failure is one warn line, the call still reports `deleted: true`, and the tick can then still arrive once), and the tick callback discards its timer's waiting row when the timer no longer exists by the time the delivery returns. A tick already typed into an idle worker is delivered: it cannot be taken back.
- **`REFUSAL_DISPOSITION`** (`pause-disposition.ts`, `satisfies Record<PtyNotificationKind, 'queue' | 'fail'>`): `fail` for `internal-review-comment`, `internal-reviewed`, `internal-agent-spawn-failed` (these never reach the seam's live path as recordable); `queue` for the other nine. A `fail` kind that is refused records nothing and returns today's result. `REFUSAL_DISPOSITION` governs a live worker's refusal; `PAUSE_DISPOSITION` governs a notice to a paused or pausing session. The two are independent: a kind suspended at its source during a pause (a timer tick, a conditional wakeup) may still be recorded after a live refusal.
- **One-shot timer.** `toOnceDeliveryOutcome`: ok (also queued) is `delivered`; `not-found` is `gone` and `unsupported-worker` is `unsupported` (no worker will ever take the notice; a one-shot is deleted on both, an interval timer on `unsupported` only; an interval timer is also deleted on `worker-removed`, which the tick callback itself returns for a worker removed from a live session, before delivering); every other failure or a throw is `retry` (in practice the notice could not be recorded, or it was refused while nothing is recorded because the session was being deleted). The 60 s loop is the timer's own, so the timer row is removed only after the outbox row exists. `fireOnce` no longer sets `fireCount` / `lastFiredAt` before the outcome; a listed one-shot always shows `fireCount: 0`.

**Behaviour changes (owner-approved 2026-12-19).**

- B1: `send_session_message` to an embedded-agent worker no longer returns an error when the worker cannot take the message right now; it is kept and retried. It still errors when the worker does not exist.
- B2: retries that would START an embedded-agent worker are limited: 1, 5 and 30 minutes after the first refusal, then no timed retry; the notice is delivered when that worker next starts. One failed start is not log-only: it writes the session row, broadcasts a session update, and can add an `exited` row to the chat and a `restore-failure-boundary` line to the history file each time. PTY workers are checked every 60 s without writing anything.
- B3: a one-shot timer leaves `list_timers` as soon as its notice is recorded; from then it cannot be cancelled with `delete_timer`.
- B4: an interval timer keeps at most ONE waiting notice per timer (a newer tick replaces the older one).
- B5: review nudges (`internal-review-comment`, `internal-reviewed`) stay as today (not kept): `PAUSE_DISPOSITION` already rules them live-only.
- B6: "delivered" means the PTY text was accepted, or the notice was written to the embedded worker's process. The sender is answered at that point. A stored notice keeps its row until the process took it (see [Busy embedded-agent worker](#busy-embedded-agent-worker)); a notice that is not stored is not tracked after the write.

#### Busy embedded-agent worker

The outbox's own attempts do not queue in the worker. The drain sets `whenBusy: 'refuse'`: a worker in a turn, or still holding the queue it inherited from an earlier process, answers `TURN_IN_PROGRESS`, and a process that takes no more input answers `STOPPING`. Both are `embedded-delivery-failed`: the row stays, so it survives a crash of the process and a server restart (after which the resume digest carries it). The sender is told `queued`. When the turn ends and the worker is still free, the outbox is kicked and writes one row; the next one waits for the next end of turn. A person's message that gets there first makes the attempt answer `TURN_IN_PROGRESS`, and the row waits again.

The worker's in-memory [mid-turn notification queue](../glossary.md#mid-turn-notification-queue) still takes the notices that are not stored: the `fail` kinds (`internal-review-comment`, `internal-reviewed`, `internal-agent-spawn-failed`), an `immediateOnly` delivery, and a live delivery that records nothing because there is no store or the session is pausing or being deleted.

**A written notice stays stored until it is taken.** A write to the process's stdin proves nothing about the process, so the outbox keeps the row and puts a hold on the worker, the same hold as for a typed notice but with no settle time: while it stands the drain writes nothing more to that worker.

- **Taken:** before any stop was requested, the first event whose `turnId` is the written message's id, or a `state: 'idle'` received after the write and after the process reported `ready` (a turn that threw emits no event of its own). A person canceling the notice's turn while the process lives leaves it taken. An `idle` before `ready` proves nothing (the restore-boundary compaction emits one), and neither does `state: 'active'`. The row is deleted, and the next waiting one can be written.
- **Not taken:** the process exits before that, or a stop was requested first: once it was, no event and no `idle` counts, because a stopping loop answers with `turn-error` "turn canceled" and `idle` for the turn it cuts. The row stays, owned, and the embedded retry schedule starts again. In the same server run every later write of that row carries `redelivered=true`, so an agent can avoid acting twice.
- **Given up:** a row whose process exited 3 times in this server run without taking it, each time with no stop requested (a teardown after an engine fatal counts), is no longer the outbox's: one error log (session id, worker id, row id, kind, count), and the row is NOT deleted. The next resume digest carries it (after a pause and resume, or a server restart). This ends the loop of a process that dies on a notice every time: each retry would start it again. The count is in memory only, so a restart starts it again.
- **A server restart** forgets the hold. After a server restart a notice that had been written but not yet taken is delivered again in the resume digest. The agent may see it twice (in its restored conversation as the turn that was cut, and in the digest). It cannot be marked there, because that it was written is not stored.
- **A person's message** is not a stored notice and has no row. The person sees it and the interrupted turn in the transcript; nothing sends it again.

Known limits:

- On `claude-sdk`, events carry the id of the newest pushed message before the CLI has consumed it: late output of an earlier turn, the reply of an injected `/compact` or a turn the CLI started itself can carry the new id. The row is then released early, and a crash before the CLI consumes the message loses it.
- A stop keeps the notice only when it was requested before the notice was taken; a turn that then ends by itself inside the grace period is told twice.
- A stop requested after the process has ended but before its output is read to the end is treated as a requested stop: the row is kept either way, but that exit is not counted toward the 3, and an event still unread does not take the notice.
- A row the outbox gave up is counted by the per-session cap and can be evicted by it before a digest carries it.
- Each busy refusal follows the embedded retry schedule (1, 5 and 30 minutes, then no timer). If a turn lasts longer than that and ends in a crash, no end of turn is reported, so the stored row waits for the next arrival for that worker, its next `ready`, a resume or a server restart. An unexpected exit does not by itself restart the worker to deliver it; a timed retry that is still armed does start it again when it fires.
- The notices that are not stored are still lost by an overflow of the in-memory queue, a server restart or an unexpected exit.

#### Idle gate for agent terminals

Issue #2244. A notice is typed only while the agent is idle; a busy agent waits at most 120 s. After a person answers a prompt, a notification waits until 30 seconds have passed since their last key. A notice typed into a permission prompt or a question is read as the answer to it.

The outbox asks `typingGate(sessionId, workerId)` where it asks whether the terminal is attached, for a PTY worker's head row:

| Answer | When | The head row |
|---|---|---|
| `go` | the terminal is ready, it has printed nothing for 2 s, no person has written to it for 2 s, the activity state is not `asking`, the wait after an answered prompt is over, and no human keystroke is inside the typing window | typed |
| `busy` | the terminal printed, or a person wrote to it, within the last 2 s; or, after a person answered a prompt, 30 s have not passed since their last key | waits; typed anyway at the 120 s bound |
| `human-typing` | a human keystroke is inside the activity detector's typing window | waits; typed anyway at the 120 s bound |
| `asking` | the state is `asking` | waits, with no bound |

- **Quiet is measured on the output, not the activity state.** The state reads `idle` whenever fewer than 20 chunks arrived in 2 s, so a slowly printed answer is `idle` throughout. The state is used only for `asking`.
- **A person's input counts as well as output.** Enter or Esc on a prompt leaves `asking` and clears the typing flag at once, while the last output can be old: the gate would be open before the next question is painted. So the worker records when a person last wrote to it, any key included (Enter and Esc too) and the writes of a message sent from the message panel or REST. Focus events do not count, and neither does what the server types itself (notices, their Enter, reply instructions, held conversion messages). The 2 s is not the only hold after an answer (next item).
- **The wait after an answered prompt.** 2 s is shorter than reading the next question, so a person's write to a worker whose state is `asking` (read before the key is handed to the detector) starts a 30 s window (`answerQuietMs`), and every further key inside it renews it. Enter, Esc and number keys are treated alike; the cost is a delay. A key on a worker that was not asking starts no window, what the server types neither starts nor renews one, and a worker that leaves `asking` through output alone keeps the 2 s rule. The window needs no action from anyone to end, and an unattended agent gets no human input, so it pays nothing. It makes the gap smaller and does not close it.
- **The 120 s bound** counts waiting on a busy agent, not on a question: it runs from the time the row was recorded, or from the time the worker last left `asking` if that is later. A notice that waited behind a prompt for longer than 120 s is therefore not typed the instant the prompt is answered. A renewed window ends at the bound.
- **Triggers.** A worker with a waiting row has one timer: for `busy` it is due 2 s after the last output or input, or at the end of the wait after an answered prompt if that is later, and output or input that arrived meanwhile moves it when it fires; for `human-typing` it is due no sooner than 2 s ahead; in both cases never later than the head row's 120 s bound. A worker that leaves `asking` is kicked. The 60 s check is the fallback. A waiting notice is `queued` to its caller and keeps its `late` mark as above.
- **One notice at a time.** The next row's text is not written before the previous notice's Enter has been attempted and the submit settle time has passed after it (`SUBMIT_SETTLE_MS`, shared with the conversion trust hold), so two waiting notices are written text, Enter, pause, text, Enter. A text written right after an Enter still joins that turn. The gate is asked again for the next row after the pause. The first notice's caller is not held by the wait, and a dispose, a worker deletion or a session deletion ends it.
- **Agents without prompt patterns** are never `asking`, so only `busy` and `human-typing` hold their notices, and never for more than 120 s.
- **Not covered** (the activity detector's limits, #2445). The CLI's start-up trust question is recognised (see [Start-up question](#start-up-question)); other start-up screens are not. The built-in agent is read as `asking` by the signs of the CLI's menu, not by the wording of a question, so a dialog of a CLI version that draws none of these signs reads `idle` (see [session-worker-design.md](session-worker-design.md#reading-the-screen-for-asking)). A question that stays within the last rows of the screen after it was answered also reads as `asking`, until later output pushes it out of them. Notices then wait until the agent prints or a person presses a key. The session shows as waiting and the waiting alert is raised. A bound here would type into a live question, which reads the same.
- **Constants** sit next to `NOTIFICATION_RETRY_DEFAULTS`. No DDL and no wire change; `API_SCHEMA_VERSION` does not move.

| Write to an agent terminal | Idle gate and one-at-a-time | Enter after the text has settled |
|---|---|---|
| Outbox drain (submit, kick, timed retry, the drain after a resume) | do: `typingGate` in `NotificationOutbox.drain` | do: the PTY branch of `attemptLiveDelivery` |
| Resume digest | do: it is delivered through the outbox | do: the same attempt |
| Single-attempt path (`immediateOnly`, kinds that are not kept, pausing or deleting session) | not here: its callers need the result of one attempt at once | do: the same attempt (no row, so a skipped Enter is not retried) |
| Embedded-agent worker | not here: it has its own turn queue | not here: same |
| Terminal worker | not here: nothing the server sends is typed into a shell | not here: same |
| Conversion trust hold (`conversion-trust-hold.ts`) | not here: it writes under its own hold, which the outbox already respects | not here: it types into a known screen on purpose and keeps the fixed delay |
| A human's message from the message panel or REST | not here: the human chooses when to send | not here: follow-up #2577 |

#### Enter after the text has settled

Issue #2244. A notice's Enter is sent after its text has finished appearing in the agent's terminal. An agent that has not yet read the text when the Enter arrives reads both together, takes the Enter as part of a paste, and leaves the notice unsent in the input box. A fixed delay cannot tell whether the agent has read; output that follows the text can. No second Enter is ever written and nothing is confirmed afterwards, because a repeated Enter could answer a question the server does not recognise.

The text is written, then Enter is written at the first of these:

| `enterReason` | When | Log |
|---|---|---|
| `quiet` | an output chunk with a visible character arrived after the text write, then 300 ms passed without any chunk; never earlier than 150 ms after the write | info |
| `no-echo` | 15 s after the text write with no visible output | warn |
| `echo-cap` | 10 s after the first visible output with the output never quiet | info |

- **Visible** means something is left after removing CSI and OSC sequences, ESC + any intermediate bytes (0x20-0x2F) + one final byte (so `ESC ( B` leaves no `B`), control characters and whitespace. A sequence cut by a chunk boundary may count as visible; that only makes the Enter earlier.
- **The two caps are two clocks:** `no-echo` runs from the text write until the first visible output, `echo-cap` from that output.
- **At the moment of Enter** the activity state is read. `asking`: Enter is not written (`enterReason: 'asking-skipped'`, one warning), and a recorded row stays. A session that is pausing or being deleted, a worker that is gone, or a terminal that is not the one that took the text: no Enter is written there.
- **The row is deleted only once its Enter has been written.** A row whose Enter was not written stays and is delivered again by the usual owner: the outbox retry, or the resume digest. `onSubmitted` runs only when the Enter is written. The submitter's call still returns once the text is accepted; it does not wait for the Enter. While an earlier notice still waits for its Enter, a call for the same worker stores its row and returns `queued` at once; the row is typed after that Enter was written or given up, then the settle time, oldest first. A server stop between the Enter and the row's deletion delivers the notice again after the restart; before, a stop between the text and the Enter lost it.
- **Nothing more is typed into the worker** from the text until its Enter has been written or given up, then for the submit settle time. No caller waits for that: the end of the hold starts the next delivery.
- **One info-level line per delivery** (warn for `no-echo` and `asking-skipped`) carries `enterReason`, `waitMs`, session id, worker id, kind and, for a recorded notice, the row id. No text. An Enter that could not be written at all (the terminal is gone or replaced, the session is pausing or being deleted, the write is refused or throws) logs `enterReason: 'not-written'` at info; a wait that server shutdown cancels logs nothing.
- **Output** is observed through the worker's post-injection output waiters, which readiness already uses; there is no second listener on the terminal. The wait ends, with no timer and no waiter left, on the worker's process exit, worker or session deletion, a pause, and server shutdown.
- **Constants** (`NOTIFICATION_ENTER_DEFAULTS`, next to `NOTIFICATION_RETRY_DEFAULTS`): minimum 150 ms, quiet 300 ms, no-echo 15 000 ms, echo cap 10 000 ms. Measured with Claude Code 2.1.346 only; an agent without prompt patterns is never `asking`, and any terminal agent gets the same output-based timing.

**Known limits.** (1) The Enter waits for visible output, not for this notice's own text: when another text (a hint, a warning, a full repaint) is printed first, or the text is painted in pieces more than 300 ms apart, Enter can be written before the notice is shown, and whether that loses a notice is not known. (2) Nothing detects an Enter lost for another reason. (3) A notice whose Enter was skipped because a question appeared is typed again later and may then appear twice in the input box. (4) An agent that shows no visible output for 15 s gets Enter then, and it can be lost if the agent had not read the text yet. (5) While the Enter waits (usually 0.4 to 0.6 s, at most 15 s without output or 10 s after the first one), anything a person types is sent together with the notice. (6) A notice that is not stored (the single-attempt path) does not take part in the queue: if it is typed before the previous notice's Enter, the two can be sent as one, and a longer wait makes that more likely (follow-up #2596). (7) Such a notice sent to an agent that keeps printing gets its Enter 10 s after the first visible output (`echo-cap`); before, after 0.15 s.

**User-facing texts.** T2: the digest sentence is "These notifications arrived while this session was paused or while this worker could not be reached." (the read-more heading changes the same way). T3 is the README line under Timers and Conditional Wakeups.

**Owned rows.** The drain delivers only the rows this outbox recorded in the current server run (it remembers their ids in memory), and the resume flush leaves those rows alone: it builds the digest, its `count` and the read-more file from the other rows only, so a notice has exactly one deliverer. Other rows in the table belong to someone else: a conversion hold stores what it keeps back, and a notice to a paused session, or one left from before a restart, is for the resume digest; typing them early would defeat that owner. After a server restart nothing is owned, so what is left is delivered by the resume digest (T2). This is the reason a not-found worker deletes only the rows the outbox owns. The ownership entry also carries the submitter's `onSubmitted` callback, so the retry that finally delivers a queued notice calls it, and an `accepted` mark set the moment the worker took the notice: if deleting the row then fails, only the deletion is retried (the notice is never sent again in this run; after a restart the row rides the resume digest, at-least-once). A drain whose read of the table fails re-arms the retry like a refusal, within the same bounds, while the outbox still owns a row of that worker.

**Lifecycle (I-11).** Per-worker retry state lives in `NotificationOutbox` (memory only): it is cleared on worker delete, on session delete, when the session pauses (built-in pause participant `notification-outbox`, which clears the timers only) and on server shutdown (`disposeNotificationOutbox`). A worker's rows end with the worker's own row through the foreign key; a worker deletion that fails kicks the worker once. Ownership of the rows it recorded ends when the session is gone for good: a completed pause (its rows ride the resume digest) or a deletion whose session-row delete has committed (the rows then go with the row's foreign keys). It does not end at the start of either: a deletion that fails restores the session, keeps the ownership, and its workers are kicked once, after the deletion has settled and only when no replacement deletion (a force) took over, so the notices are delivered while the session stays live. The pause path is the same shape: a pause that fails leaves the session live, and its workers are kicked once the pause has settled so the rows are delivered. A notice that arrives while a pause is in flight is recorded through the outbox too, so it is owned the same way: a pause that fails delivers it, and a completed pause leaves it to the digest. One limit: if the pause fails at almost the same moment as the record's answer, a sender told `paused` that withdraws and sends again can make the notice arrive twice. Another: if the row of a delivered notice could not be deleted and the session is then paused in the same server run, the notice is shown once more in the resume digest. A resume sets a resume hold when the session object enters memory; the hold ends once, after the flush's delete loop (a worker whose rows could not be removed keeps them and gets no digest) and before the digests are delivered, and every worker is then kicked once. A resume that ends, by returning or by throwing, without its flush having begun releases the hold itself and kicks every worker, so a failed step between the save and the flush cannot leave the session held. A resume only releases a hold it installed itself: one that merely finds the session already live leaves an earlier resume's hold alone. A refused digest is recorded and retried like any other notice. A notice the outbox recorded while the hold was up is in no digest; it is delivered on its own, and since its row is older than the digest's, ahead of the digest.

**Logs** carry counts and ids only, never `params_json`.


#### Start-up question

Issue #2561. When Claude Code starts in a folder or repository it does not trust yet, it asks "Yes, I trust this folder" (or "this repository") with "No, exit" preselected. A notice typed then, with its Enter, exits the CLI and is lost. The detector therefore reads the question as `asking`, which the idle gate already holds, and a person who does not answer within a minute is told by one TODO. AgentConsole never answers the question and never records trust.

- **Detection.** The two option texts are among the built-in agent's `askingPatterns`. The detector matches them against the last rows of the terminal's screen (see [session-worker-design.md](session-worker-design.md#reading-the-screen-for-asking)).
- **Which question.** `startupQuestionPatternsFor(agent)` is the one place that knows which patterns mean the start-up question (the built-in agent's two texts, nothing for any other agent). The detector reports it with `isStartupQuestion()`. This is Claude Code only for the time being.
- **Leaving `asking`.** As for every question: the question leaves the screen, or the process ends. A "No" answer leaves the question's rows on the screen while the CLI exits, so the worker can read as `asking` until the process has ended.
- **The TODO.** `services/startup-question-todo.ts` runs one timer per agent worker. It starts when the worker enters `asking` on a start-up question and ends when the worker leaves `asking`, when its terminal ends (exit, restart, worker delete, pause, session delete) and on server shutdown. After 60 s it creates one session TODO (kind `action`, id `startup-question:<sessionId>:<workerId>:<uuid>`), unless an open one with that prefix exists or a conversion hold covers the worker (the conversion's own TODO speaks for that dialog). It is closed by hand.

**Surfaces** (owner-confirmed 2026-12-27). The TODO starts with the Claude Code texts only, on the condition that this part is replaceable per agent: another agent is added in `startupQuestionPatternsFor` (later, as a definition field), without a change to the detector or the TODO.

| Operation | Terminal | UI (session state, TODO list) | Server (outbox, timers) | MCP |
|---|---|---|---|---|
| Show that the agent waits at its start-up question | do: the dialog itself | do: existing `asking` state | do: detector patterns | not here: no new tool; `get_session_status` shows `asking` as today |
| Hold notices while it is shown | not here: the terminal does not hold anything | not here: nothing to control | do: `agentTypingGate` = `asking` | not here: nothing to control |
| Answer the question | do: the person, in the terminal | not here: AgentConsole never answers | not here: never | not here: never |
| Tell a person after 1 minute | not here: the dialog is already there | do: one TODO in the existing list | do: `startup-question-todo.ts` | do: visible through the existing `list_todos` |
| Close the TODO | not here: the terminal has no TODO control | do: by hand, existing control | not here: automatic closing waits for Issue #2561's follow-up decision | do: existing `resolve_todo` |
| Keep notices after "no" | not here: the CLI has exited | not here: no control | do: the terminal ends with the CLI, so the outbox keeps them until the next activation | not here: no control |
| Set start-up patterns for a custom agent | not here: not a terminal action | not here: later work (a field in the agent definition) | not here: later work | not here: later work |

**Known limits.** After "no" the CLI exits and the terminal ends with it: a held notice stays stored and is delivered after the next activation. An Enter or Esc that the CLI drops because the question was only just drawn moves the state to `idle` only until the screen is read again, 500 ms later; the question still shown then reads as `asking`. Only the start-up question gets a TODO. An agent's output that quotes an option text reads as `asking` until later output pushes it out of the last rows of the screen. If that output is followed by a minute of silence, a TODO follows.

## Future Considerations

- **Quick Session pause support**: Add pause/resume for Quick Sessions with dedicated UI section for paused Quick Sessions
- Auto-pause idle sessions after configurable timeout
- Visual indicator in dashboard showing memory usage per session
- Bulk pause/resume operations
- Session state persistence across server updates (graceful shutdown)
