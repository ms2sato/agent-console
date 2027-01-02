# Session & Worker Design Document

## Issue

GitHub Issue #18: Shell tabs should persist across page reload

## Goals

1. Persist shell tabs (now called Workers) across page reload
2. Unify Claude session and shell management under a single architecture
3. Design for future extensibility (Diff viewer, Markdown preview, etc.)

## Concept Model

```
Repository (registered Git repository)
└── Worktree (physical directory, managed by git)
    └── Session (work session - multiple allowed per worktree)
        └── Worker (work unit - multiple allowed per session)

QuickSession (not tied to repository/worktree)
└── Worker
```

### Key Concepts

| Concept | Description |
|---------|-------------|
| **Repository** | Registered Git repository |
| **Worktree** | Git worktree (physical directory) |
| **Session** | Work session tied to a location (directory) |
| **Worker** | Work unit within a session (Agent, Terminal, etc.) |

How a cloned Repository is stored on disk (bare source repository plus linked worktrees) is proposed in [source-repo-storage-model.md](source-repo-storage-model.md).

### Session Types

- **WorktreeSession**: Tied to a Repository and Worktree. Has branch management features.
- **QuickSession**: Tied only to a directory path. No repository/worktree management.

### Worker Types (Current & Future)

| Type | Description | Has PTY | Has ActivityDetector |
|------|-------------|---------|---------------------|
| AgentWorker | AI Agent (Claude Code, etc.) | Yes | Yes |
| TerminalWorker | Plain shell | Yes | No |
| GitDiffWorker | Git diff viewer | No | No |
| [FileViewerWorker](../glossary.md#file-viewer-worker) (design: [file-viewer-worker.md](file-viewer-worker.md)) | Read-only file tree and highlighted file content for the session's working directory | No | No |
| [EmbeddedAgentWorker](../glossary.md#embeddedagentworker) | Agent Console's own in-process LLM-loop agent (OpenAI-compatible providers, incl. local LLMs) | No (streams NDJSON events over stdout instead) | No (own `activityState`, driven by loop-reported state, not PTY output-pattern detection) |
| MarkdownWorker (future) | Markdown preview | No | No |
| WebWorker* (future) | Embedded website | No | No |

*Note: `WebWorker` name conflicts with browser API. Consider `EmbeddedWebWorker` or `BrowserWorker`.

AgentWorker's command is typed into a live shell, not passed as argv -- see [Command delivery into a live shell](#command-delivery-into-a-live-shell).

## Type Definitions

### Common Types (packages/shared)

```typescript
// Agent activity state (detected by parsing output)
type AgentActivityState =
  | 'active'    // Working (output continuing)
  | 'idle'      // Waiting (prompt displayed)
  | 'asking'    // Waiting for user input (question/permission)
  | 'unknown';  // Unknown (initial state)

type SessionStatus = 'active' | 'inactive';
```

### Session, Worker and Repository Types (packages/shared)

These types are derived from the wire schemas in `packages/shared/src/schemas/app-server-message.ts` with `v.InferOutput`; the schema is the single writer. A field is added, changed or removed in the schema entry only (the field's doc comment sits there too), and there is no hand-written interface to keep in step. Because the schemas are `v.strictObject`, the derived type and what the server may send are the same set by construction.

| Type | Shape |
|------|-------|
| `Session` | `WorktreeSession \| QuickSession`, discriminated on `type`; both extend `SessionBase` (`id`, `locationPath`, `status`, `activationState`, `createdAt`, `workers`, plus optional title / prompt / parent / owner fields) |
| `WorktreeSession` | `SessionBase` + `repositoryId`, `repositoryName`, `worktreeId`, `isMainWorktree` |
| `QuickSession` | `SessionBase` only (no repository or worktree fields) |
| `Worker` | `AgentWorker \| TerminalWorker \| GitDiffWorker \| EmbeddedAgentWorker`, discriminated on `type`; each extends `WorkerBase` (`id`, `name`, `createdAt`) |
| `AgentWorker` | `agentId` (references `AgentDefinition.id`), `activated` |
| `TerminalWorker` | `activated` |
| `GitDiffWorker` | `baseCommit` (comparison base commit hash, calculated at creation) |
| `EmbeddedAgentWorker` | `embeddedAgentId`, `activated`, and the compaction / model parameter fields documented on the schema |
| `WorkerActivityInfo` | `sessionId`, `workerId`, `activityState` |
| `Repository` | repository record as broadcast, including `orchestratorSessionIds` and `clonedSourceRepoPath` |

`PausedSession`, `RunningSession`, `CreateSessionResponse` and `CreateWorkerResponse` are small compositions of these and live in the same schema file. A future worker kind (for example a Markdown preview worker carrying a `filePath`) is added as a new variant schema in the `WorkerSchema` union.

Note: `agentId` references an `AgentDefinition` which contains the command to run (e.g., `claude`), activity detection patterns, and continue args (e.g., `['-c']`).

### Server Internal Types

```typescript
// ========== Internal Worker (with PTY) ==========

interface InternalWorkerBase {
  id: string;
  name: string;
  createdAt: string;
  onData: (data: string) => void;
  onExit: (exitCode: number, signal: string | null) => void;
}

interface InternalPtyWorkerBase extends InternalWorkerBase {
  pty: pty.IPty;
  outputBuffer: string;
}

interface InternalAgentWorker extends InternalPtyWorkerBase {
  type: 'agent';
  agentId: string;
  activityState: AgentActivityState;
  activityDetector: ActivityDetector;
  onActivityChange?: (state: AgentActivityState) => void;
}

interface InternalTerminalWorker extends InternalPtyWorkerBase {
  type: 'terminal';
}

type InternalWorker = InternalAgentWorker | InternalTerminalWorker;

// ========== Internal Session ==========

interface InternalSessionBase {
  id: string;
  locationPath: string;
  status: SessionStatus;
  createdAt: string;
  workers: Map<string, InternalWorker>;  // ordered by creation request; initial worker first
}

interface InternalWorktreeSession extends InternalSessionBase {
  type: 'worktree';
  repositoryId: string;
  worktreeId: string;
}

interface InternalQuickSession extends InternalSessionBase {
  type: 'quick';
}

type InternalSession = InternalWorktreeSession | InternalQuickSession;
```

## Persistence Structure

Sessions, workers, repositories and agents are persisted in a SQLite database, `data.db` under the config directory (`getDbPath()` in `packages/server/src/lib/config.ts`). The schema is `packages/server/src/database/schema.ts`; sessions and their workers are read and written through the `SessionRepository` interface, implemented for production by `SqliteSessionRepository` (`packages/server/src/repositories/sqlite-session-repository.ts`) and injected into `SessionManager` by `createAppContext`.

The persisted record shapes (`PersistedSession`, `PersistedWorker` and its variants, `PersistedRepository`) are defined once in [`packages/server/src/repositories/persisted-types.ts`](../../packages/server/src/repositories/persisted-types.ts). That file is the source of truth; this document links to it instead of re-declaring the shapes, because an inline copy is what drifts.

Installations that predate SQLite kept the sessions, repositories and agents in JSON files in the config directory. `migrateFromJson` (`packages/server/src/database/connection.ts`) imports them once at startup and renames each file to `*.migrated`; production code does not read or write those files afterwards.

## WebSocket Endpoints

### Current (to be deprecated)

- `GET /ws/terminal/:sessionId` - Connect to Claude session
- `GET /ws/terminal-new` - Create new Claude session
- `GET /ws/shell` - Create new plain shell (destroyed on disconnect)
- `GET /ws/app` - App state sync

### Proposed

- `GET /ws/session/:sessionId/worker/:workerId` - Connect to specific worker
- `GET /ws/app` - App state sync (renamed from /ws/dashboard)

### WebSocket Messages

No changes to message types - they work per-worker:

```typescript
// Client -> Server
type WorkerClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'image'; data: string; mimeType: string };

// Server -> Client
type WorkerServerMessage =
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number; signal: string | null }
  | { type: 'history'; data: string }
  | { type: 'activity'; state: AgentActivityState };  // Agent workers only
```

## REST API

### Sessions

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/sessions` | List all sessions |
| POST | `/api/sessions` | Create session (optionally with primary agent worker) |
| GET | `/api/sessions/:id` | Get session details including workers |
| DELETE | `/api/sessions/:id` | Delete session and all workers |
| POST | `/api/sessions/:id/restart` | Restart session (recreate agent worker with -c) |

**Ending a session (End Session).** `DELETE /api/sessions/:id` reaches paused sessions as well as live ones: the route tries the live session first and then falls back to the persisted row, so a paused session (which exists only in persistence) is deleted together with its output-cleanup job, memo file, Orchestrator designation and inbound notification rows, and the route answers 404 only when neither exists. Ending is available for every worktree session, the primary worktree included, from the session page menu, the dashboard worktree row (live and paused) and the expanded paused items of the sidebar. It deletes the session and cannot be undone, but it never touches the worktree directory, so a new session can be opened at the same place; once every session of a repository has ended, the repository can be unregistered. A timer whose worker belongs to a paused session is not delivered (notification delivery looks up live sessions only) and its row is kept.

Ending another user's session is allowed (team operation). Owner decision 2026-10-13: per-session authorization on End is premature; revisit when a non-team account class exists or an audit trail of cross-user ends is required.

### Workers

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/sessions/:sessionId/workers` | List workers in session |
| POST | `/api/sessions/:sessionId/workers` | Create new worker |
| DELETE | `/api/sessions/:sessionId/workers/:workerId` | Delete specific worker |
| PATCH | `/api/sessions/:sessionId/workers/:workerId/name` | Rename a worker (any type); body `{ name }`, trimmed, 1 to 64 characters; response `{ worker }` |

#### One restart of a worker at a time

A restart is `POST /api/sessions/:sessionId/workers/:workerId/restart` (same agent, another agent, or an embedded agent) or `restart_all_agents`. At most one restart of a given (session, worker) is in progress.

- A second restart is refused, not queued and not answered with the first one's result: 409, code `worker_restart_in_progress`, "This agent is already restarting. Try again in a moment." A refused restart changes nothing.
- "Same agent" and "switch agent" requests are treated alike.
- The in-flight record belongs to `WorkerLifecycleManager`, is claimed before the first await of the restart, and is released only when the restart ends, however it ends. Nothing is keyed by session alone.
- Restarts of two different workers of one session may overlap; the gate does not take the session lifecycle lock.
- `restart_all_agents` reports such a worker as `skipped` with "Restart already in progress".

An attach (`restoreWorker`) during a restart spawns nothing. It waits for the restart to end, without a time limit, then reads the session and worker again and answers by the usual rules. An attach already past that check when a restart begins is stopped by a second check at the spawn itself, and then does the same. An attach that fails for another reason after a restart took its worker over (writing its MCP token file, for one) is not reported as a failed activation: it is logged, and the attach starts over too. The exception is a session being deleted or paused: that refusal goes to the caller and the attach is not retried.

A terminal agent's new conversation id is installed on the worker only once the process has been spawned. An activation that is refused, or fails before the process is spawned, leaves the worker's previous id (or none, or the fresh-start mark of a converted session) in place.

Limits:

- A restart that never ends keeps the worker refusing restarts (409) and keeps an attach waiting until the server restarts. Deleting the worker and adding a new one still works; if the stuck restart ends later, it does not put the deleted worker back, except in the pause-and-resume case under [One activation at a time](#one-activation-at-a-time). Bounding the restart steps is [#2490](https://github.com/ms2sato/agent-console/issues/2490).
- In multi-user mode, an attach stopped at the spawn after it wrote its MCP token file may leave that file holding a revoked token (the server logs a warning). With `AGENT_CONSOLE_MCP_AUTH=warn` the worker is tokenless until its next restart; with `enforce` its MCP calls get 401 until restart. The same can happen, without that warning, when the attach's own write fails part-way after the restart wrote the file.

#### Restarting one other session's agent (`restart_agent`)

A parent session repairs a child whose agent process is alive but makes no progress. `restart_agent({ sessionId, fromSessionId?, workerId? })` restarts one terminal agent worker of another session; it continues its conversation if it had one.

- **Which worker**: `workerId`, or the session's only terminal agent worker. None, or two or more without `workerId` (the error lists their ids), or a `workerId` of another worker type, is an error.
- **Who may call**: the sequence of `pause_session` / `resume_session` ([session-pause-resume.md](session-pause-resume.md), MCP Surface): the target is found, the caller's identity owns it, the caller session exists, and the caller is its parent or a designated Orchestrator of its repository. A caller naming its own session is refused.
- **Refused with nothing killed, written or queued**: a paused or pausing target; a worker that is not a terminal agent; a target that is `asking` (a restart would lose the question); a restart already in progress.
- A session declared in the bootstrap config is not refused: it neither disappears nor rests.
- **Operation**: the restart of the bulk tool (startup preference `system`): it continues the conversation when there is one, delivers an initial prompt that was never delivered, and changes neither agent nor branch.
- **Keeper** ([bootstrap-config.md](bootstrap-config.md) section 8): this restart is not an exit for the keeper (no count, no `prompts.onRestart`). A series that was waiting to start ends as after any successful start; a series that had given up stays given up.
- A call during the keeper's own start of the same worker succeeds: the keeper's start gives way, or its terminal is replaced. One terminal is left.
- No rate limit. Each accepted call logs `agent_worker_restart_requested` with the caller session id, the target session id and the worker id.
- **Answer**: `{ sessionId, workerId, outcome: 'restarted', message }`.

Decision table (`owner-confirmed 2027-01-01`):

| Operation | MCP | Embedded-visible | UI | REST |
|---|---|---|---|---|
| restart (bulk) | do: `restart_all_agents` | do: same tool | do: sidebar restart-all | not here: no bulk route |
| restartOne, terminal agent | do: `restart_agent` | do: shared MCP endpoint, `restart_agent`, same rules | do: existing: "Restart Session" in the session settings menu (the first agent or embedded-agent worker) and the terminal's restart and error recovery (the first agent worker); neither restarts a selected worker | do: `POST /api/sessions/:sessionId/workers/:workerId/restart` |
| restartOne, embedded-agent worker | not here: it has no terminal that hangs | not here: same | do: existing | do: existing |
| restartOne while the target is `asking` | not here: refused, a person is needed | not here: same | do: existing, a person sees the screen | do: existing, a REST caller is treated as a person |
| restartOne of the caller itself | not here: refused | not here: refused | not here: a person is not a session | not here: a REST caller is treated as a person |

Known limits of `restart_agent`:

- An `asking` agent needs a person.
- `asking` is checked before the restart begins: a question that appears while the restart is starting is lost.
- The keeper's give-up state is not reset.
- The end of the old process is not confirmed. Where the server owns the processes, the forced end is sent to every process seen before the kill; a failed read of the process tree (logged as a warning) or a process started after it can outlive the restart.
- A message delivered to the agent shortly before the restart may not have been processed.
- An agent that had its first prompt typed but had written no conversation yet starts fresh, without that prompt; send it again.
- When the keeper's start has already spawned and not yet returned, the keeper's `onRestart` notice is still sent, once, although a person or a parent asked for the restart.

#### Surfaces: worker name

Renaming changes `worker.name`, which is persisted and broadcast as a session update. The client follows the broadcast; there is no dedicated WebSocket frame.

| Operation | Tab strip (`SessionPage` / `TabLabel`) | Session sidebar | MCP | REST | Embedded-agent-visible |
|-----------|----------------------------------------|-----------------|-----|------|------------------------|
| Rename | do: `TabLabel` (double-click, Enter/F2 on the focused tab, or hover pencil) | not here: the sidebar lists sessions, not workers | not here: no agent use case stated; a human names tabs for humans | do: `PATCH .../workers/:workerId/name` | not here: same reason as MCP |
| Show the custom name | do: `TabLabel` | not here: the sidebar lists sessions, not workers | do: `list_sessions` already carries worker names, unchanged | do: `GET .../workers` | do: unchanged |

No panel header shows the worker name. Only the worker error fallback prints the active tab's name, and it follows a rename through the same `tabs` array.

Defaults the owner may veto: the double-click plus hover-pencil triggers, and the 64-character cap.

### Request/Response Types

```typescript
// Create session
interface CreateWorktreeSessionRequest {
  type: 'worktree';
  repositoryId: string;
  worktreeId: string;
  locationPath: string;
  agentId?: string;              // If provided, create primary agent worker
  continueConversation?: boolean;
}

interface CreateQuickSessionRequest {
  type: 'quick';
  locationPath: string;
  agentId?: string;
  continueConversation?: boolean;
}

type CreateSessionRequest = CreateWorktreeSessionRequest | CreateQuickSessionRequest;

interface CreateSessionResponse {
  session: Session;
}

// Create worker
interface CreateAgentWorkerRequest {
  type: 'agent';
  name?: string;
  agentId: string;
}

interface CreateTerminalWorkerRequest {
  type: 'terminal';
  name?: string;
}

type CreateWorkerRequest = CreateAgentWorkerRequest | CreateTerminalWorkerRequest;

interface CreateWorkerResponse {
  worker: Worker;
}
```

## Session validation (Maintenance page)

`GET /api/sessions/validate` (`SessionValidationService`) checks every persisted
session and reports findings. The Maintenance page lists them.

### The three checks

| Finding | Applies to | Condition |
|---------|------------|-----------|
| `directory_not_found` | every session | `stat` of `locationPath` fails with `ENOENT` / `ENOTDIR`, or the path is not a directory |
| `not_git_repository` | worktree sessions | access to `locationPath/.git` fails with `ENOENT` / `ENOTDIR` |
| `branch_not_found` | worktree sessions | the session's branch (`worktreeId`) is not among the local branches of the session's repository |

A finding of the first two ends the checks for that session.

**Where the branch is read.** In the source repository (`repository.path`),
never in the session's worktree. The local branches are read once per
repository per run, with a read that throws on failure.

**A check that could not run gives no finding.** This covers: a failed branch
read, a repository that is not registered (no `branch_not_found`), and a
directory or `.git` check failing with any error other than `ENOENT` /
`ENOTDIR` (for example `EACCES`; the remaining directory-dependent checks are
skipped, the branch check still runs). The server writes one warn log per
repository per run for the branch check, and a warn log with the session id and
error code for the file system checks.

### Which findings allow force-delete

`allowsForceDelete(issues)` (`packages/shared/src/utils/session-validation.ts`,
used by the server and the client) is true only when the findings contain
`directory_not_found` or `not_git_repository`. A branch finding is information
only: the normal delete is the way to remove such a session.

`DELETE /api/sessions/:id/invalid` validates that session again and answers
409 "This session is not invalid. Use the normal delete." when
`allowsForceDelete` is false, including when a check could not run or the
persisted row cannot be read. The session is not touched. The normal
`DELETE /api/sessions/:id` also handles an unreadable row.

### Surfaces

| Operation | Maintenance page | REST | MCP |
|---|---|---|---|
| List findings | do: all findings | do: `GET /api/sessions/validate` | not here: no tool |
| Force-delete a session with a directory finding | do: per row and bulk | do: `DELETE /:id/invalid`, re-checked | not here: `close_session` / `remove_worktree` are the tools |
| Force-delete on a branch finding only | not here: information only; the normal delete is the way | not here: 409 | not here: no tool |
| Report a check that could not run | not here: no finding | not here: a new wire value is not needed now | not here: no tool |

"Directory finding" means `directory_not_found` or `not_git_repository`.
Maintenance page column: owner-confirmed 2026-12-28. A change to it needs the
owner's confirmation first.

## Session Memo

Each session has at most one Markdown memo, stored server-side as a single
file (`MemoService`, see [glossary.md § Memo](../glossary.md#memo) for the
full concept summary). Two REST endpoints expose it:

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/sessions/:id/memo` | Read the session's memo. `{ content: string \| null }` -- `null` means no memo exists. |
| PUT | `/api/sessions/:id/memo` | Write (or delete) the session's memo. Body: `{ content: string }` (`UpdateSessionMemoRequestSchema`). Response: `{ content: string \| null }`, same shape as GET. |

**Ownership (Issue #1569, R5).** The ownership check only runs when
`AUTH_MODE === 'multi-user'`. There, `PUT` requires the authenticated user to
be either the session's owner (`session.createdBy === authUser.id`) or, for a
[SharedSession](../glossary.md#sharedsession), any authenticated user
(`sharedAccountRegistry.isSharedUserId(session.createdBy)`); otherwise the
route returns 403. In single-user mode (`AUTH_MODE === 'none'`) the check is
skipped entirely -- `session.createdBy` is nullable (a legacy or
creator-less session persists it as `undefined`, see
`packages/server/src/database/mappers.ts`), so an unconditional check would
403 the single-user owner on their own such sessions instead of trivially
passing. Skipping the check in single-user mode is what actually makes those
sessions writable there, not an equality that happens to always hold.

**Empty-content deletes (R4).** A `PUT` whose `content.trim()` is empty
after trimming deletes the memo file (via `SessionManager.deleteMemo`)
rather than writing an empty string to disk -- an on-disk empty file would
make `readMemo` return `''` forever, which is never `null` and therefore
never renders as "no memo exists". The route returns `{ content: null }` in
this case.

**Realtime broadcast.** Both the write and delete paths fire the
`memo-updated` app-socket message (`{ type: 'memo-updated', sessionId,
content }`, `MemoUpdatedSchema` in
`packages/shared/src/schemas/app-server-message.ts`) after the underlying
file operation succeeds. **On the wire, `content: ''` means "the memo was
deleted"** -- the schema's `content` field is a plain (non-nullable)
`string`; `null` is a REST-response-only value and never appears in the
broadcast. Clients must not conflate the two: a REST `GET`/`PUT` response
uses `null` for "no memo", while the broadcast uses `''` for the same state.

**Concurrent-edit policy (R6, last-write-wins).** The memo editor does not
merge concurrent edits. If the panel receives a `memo-updated` broadcast
while the user has unsaved local edits, it keeps the user's typed text as
the source of truth (never silently overwrites it) and shows a "Load
latest" affordance so the user can explicitly discard their draft and pull
the newer content. A `PUT` always overwrites whatever is currently on disk
-- there is no conflict detection or optimistic-concurrency check at the
API level. (Client-side implementation of the affordance is out of scope
for this document's server-focused sections; see the memo panel component.)

## Server Architecture

### Before

```
SessionManager  -> Manages Claude PTY processes (1:1 Session:PTY)
ShellManager    -> Manages plain Shell PTY processes (separate)
```

### After

```
SessionManager  -> Manages Sessions (containers for workers)
  └── Internally manages Workers (all PTY processes)

ShellManager    -> Removed (merged into SessionManager)
```

### SessionManager Interface

```typescript
class SessionManager {
  // Session lifecycle
  createSession(request: CreateSessionRequest): Session;
  getSession(sessionId: string): Session | undefined;
  deleteSession(sessionId: string): boolean;
  getAllSessions(): Session[];

  // Worker lifecycle
  createWorker(sessionId: string, request: CreateWorkerRequest): Worker;
  getWorker(sessionId: string, workerId: string): InternalWorker | undefined;
  deleteWorker(sessionId: string, workerId: string): boolean;

  // Worker I/O
  attachWorkerCallbacks(sessionId: string, workerId: string, callbacks: WorkerCallbacks): boolean;
  detachWorkerCallbacks(sessionId: string, workerId: string): boolean;
  writeWorkerInput(sessionId: string, workerId: string, data: string): boolean;
  resizeWorker(sessionId: string, workerId: string, cols: number, rows: number): boolean;
  getWorkerOutputBuffer(sessionId: string, workerId: string): string;

  // Agent-specific
  getWorkerActivityState(sessionId: string, workerId: string): AgentActivityState | undefined;
  restartAgentWorker(sessionId: string, workerId: string, continueConversation: boolean): boolean;
}
```

### Command delivery into a live shell

An agent worker's PTY child is the user's own interactive login shell, not
the agent binary. Both spawn routes end in a bare `exec $SHELL`: the direct
path (`buildDirectSentinelShellCommand`, `sentinel-spawn-command.ts` L15)
and the elevated path (`buildElevatedSentinelCommand`,
`sentinel-spawn-command.ts` L24).

The agent's command is **never** passed as that shell's argv. Once the
[Login-Shell Sentinel](../glossary.md#login-shell-sentinel) has been seen,
`WorkerManager` types it into the already-alive shell:
`worker.pty.write(worker.pendingCommand + '\r')` (`worker-manager.ts` L984).

**The shell ends with the agent.** `withExitAfterAgent`
(`sentinel-spawn-command.ts`) types `<command>; exit`, so the shell ends with
the status of the agent's command and the PTY exits. The form needs no
knowledge of which shell it is. It is applied only to a plain single line: not
empty after trimming, no newline, no `#` anywhere, and the trimmed text does
not end with `;`, `&`, `|` or a backslash. Any other command is typed exactly
as it is, one info line says so (`sessionId`, `workerId`, no command text), and
that agent's exit is not noticed. The suffix never keeps an agent from
starting.

**Consequence for exit 127.** A missing agent command now ends the terminal
with 127 too, when the command gets the suffix. The synthesized
`internal-agent-spawn-failed` message therefore names both suspects, the
agent's own command first and the spawn shell second. A 127 before the sentinel
can only be the spawn chain itself (`$SHELL`, the login-shell init, or the
elevation path).

See also: [Login-Shell Sentinel](../glossary.md#login-shell-sentinel),
`scripts/smoke/check-exit-127-diagnostic.ts`, and Issue #1294.

### Reading the screen for `asking`

A terminal program repaints only the cells that changed, so a dialog that is on the screen can be absent from the end of the output stream. The asking patterns are therefore matched against the screen, not the stream.

- **Screen model.** An agent terminal worker whose agent has asking patterns holds one terminal model (`@xterm/headless`, the version the client locks, no scrollback), owned by its activity detector. It is made at activation with the terminal's size, resized wherever the terminal is resized, and disposed wherever the detector is disposed: when the terminal ends (exit, pause, delete, restart, shutdown). Other workers have none.
- **What is read.** The 12 rows ending at the last non-empty row of the screen. A row that the terminal wrapped is joined to the row before it, so one pattern matches a question that wraps; real lines are separated by a newline, and trailing spaces are cut at the end of a line only. A wide (two-column) character that did not fit at the end of a wrapped row can leave a space at the join, so a custom pattern that spans that point can miss the question; this never produces a false `asking`. The count is one constant: the recorded dialogs of the built-in agent match within the last 6 rows, and a small window lets old text leave.
- **What the built-in agent's patterns are.** The signs of the CLI's menu (its footer, the cursor on a numbered option, the option texts of the start-up question), not the wording of a question: a pattern must match something only a dialog draws, and a sentence an answer can contain is not a pattern. Known limits: a dialog of a CLI version that draws none of these signs reads `idle`, and an answer that shows one of them within the rows read still reads `asking`. The test recordings are of Claude Code 2.1.358 and are made again when the CLI's menu changes. A custom agent's patterns are its own.
- **When.** 300 ms after output with visible text, as before. Writes to the model are queued; the check waits for the queued writes before it reads, not once per chunk.
- **How `asking` ends.** No pattern matches in those rows any more, or the terminal's process has ended (the worker then reads `idle`). There is no timer, and no key press clears what is read. Enter and Esc still move the state to `idle` at once; if the dialog is still on the screen at the next check, it is `asking` again. Enter and Esc also schedule such a check themselves, so a key that leaves the dialog up with nothing new printed does not leave the worker `idle`.
- **`active` and `idle`** timing stays on the output stream.
- **Full write buffer.** The library throws from `write` once more than 50 MB of writes are pending; the detector catches it and that chunk is missing from the screen until the program repaints.

### Noticing that the agent ended

`pty.onExit` is the only signal. On an exit of an agent worker that no managed
stop caused (pause, delete, restart, worker removal and server shutdown are
managed):

- One warn line, `Agent worker exited`, is logged. It is a contract for log
  watchers: fields `event: 'agent_worker_exited'`, `sessionId`, `workerId`,
  `agentId`, `exitCode`, `signal`, and no path, title or command. The `Worker
  exited` line stays. A person typing `exit` in the terminal produces the same
  line.
- The session is persisted, so `workers.pid` is NULL for that worker.
- Clients get `activated: false` through the session-updated broadcast, and the
  MCP tools `get_session_status` and `list_sessions` return `activated`.
  `activityState` keeps its last value after the exit, except that `asking`
  becomes `idle`; `activated` is what tells whether the process runs.
- Nothing is typed into a worker without a terminal. A notice is kept by the
  [notification outbox](./session-pause-resume.md#notification-outbox) and
  delivered after the next activation and the readiness gate.

The agent is not started again by the server. A person opens the worker or uses
Restart, which starts it with the continue template.

| Operation | Session UI | REST / WebSocket | MCP | Server log |
|---|---|---|---|---|
| See that the agent ended | do: the existing display of a worker whose terminal exited | do: existing `activated: false` in session-updated | do: `get_session_status` and `list_sessions` return `activated` | do: `agent_worker_exited` line |
| Start the agent again, continuing the conversation | do: existing (open the worker, or Restart) | do: existing restart route | not here: automatic relaunch is later work (Issue #2571) | not here: nothing to start from a log |
| Hold notifications while the agent is gone | not here: automatic, no control | not here: automatic, no control | not here: `send_session_message` answers as for any stored notice | not here: nothing to control |

User-facing column: owner-confirmed 2026-12-30.

**Known limits.**

1. A command that is not a plain single line gets no suffix; its agent's exit
   is not noticed.
2. Ctrl+Z on the agent: the shell reports stopped jobs and stays; not noticed.
3. SIGINT to the typed line, or a child that dies of SIGINT, abandons the rest
   of the line; the shell stays; not noticed.
4. An agent that is alive but cannot proceed is not noticed.
5. Notification kinds whose refusal disposition is `fail`, and `immediateOnly`
   deliveries, are refused as before, not stored.
6. A browser tab whose worker connection was down when the agent ended starts
   the agent again when it reconnects, because connecting to a worker without a
   terminal activates it (a reload does the same). A tab that received the exit
   does not (Issue #2572).
7. After a server ends before it noticed the agent's exit, a prompt that was
   typed but that nobody received is not delivered again (see the next
   section).

The `agent_worker_exited` line reports an agent that a signal ended with
`signal: null` and an `exitCode` of 128 plus the signal number (137 for
SIGKILL, 143 for SIGTERM), because the shell stands between.

### Noticing that an agent waits for a person

A terminal agent that stops at a permission prompt or a question waits without
limit, and nobody may be looking at its terminal. The server says so in its log
(`services/agent-waiting-log.ts`). Every terminal agent worker is covered;
embedded agents and terminal workers are not. Nothing is answered for the
person, and there is no TODO, notification or client state.

A **spell** starts when the worker's activity state becomes `asking` and ends
when it becomes any other state, when its terminal ends, or when the server
shuts down. Further `asking` reports inside a spell do not restart it. Both
lines are a contract for log watchers. Neither carries a title, path, command,
screen text or prompt text.

| Line | Level and message | Fields |
|---|---|---|
| After 5 minutes of one spell, and after every further 5 minutes while it lasts | warn, `Agent worker waiting for a person` | `event: 'agent_worker_waiting'`, `sessionId`, `workerId`, `agentId`, `minutes` (whole minutes so far: 5, 10, ...), `startupQuestion` (boolean, read when the line is logged) |
| When a spell that logged the warn line ends | info, `Agent worker no longer waiting` | `event: 'agent_worker_waiting_ended'`, `sessionId`, `workerId`, `agentId`, `minutes` (whole minutes of the spell, rounded down), `ended`: `state-changed` \| `terminal-ended` |

A spell that ends before 5 minutes logs nothing, and a server shutdown logs
nothing. The 5 minutes are not a setting. After a server restart, an agent that
is asking starts a new spell when its state is next reported.

| Operation | Server log | UI | MCP | REST |
|---|---|---|---|---|
| Learn from outside that an agent has waited for a person for 5 minutes | do: `agent_worker_waiting`, `agent_worker_waiting_ended` | not here: the existing `asking` display is unchanged | not here: `get_session_status` already returns the activity state | not here: an alarm reads the log |

**Known limits.**

1. The lines follow the activity detector. A screen it misreads is reported
   wrongly in both directions: a wait that is not reported, or a warn line for
   an agent that waits for nobody.
2. An agent whose definition has no asking patterns never gives either line.
3. Sign-in expiry and other stops that do not read as `asking` are not covered.
4. When the terminal is stopped (pause, delete, restart) within the detector's
   300 ms debounce after output that pushed the prompt off the analyzed screen,
   `ended` reads `state-changed`, not `terminal-ended`.

### Continuing a conversation that does not exist

A terminal agent can end before its conversation has begun, for example on "no"
at the folder trust question. The server has already stored a conversation id,
and the agent refuses to resume an id it has no record of.

**The question.** "Does this worker's conversation exist on the agent's side"
has three answers, `exists`, `absent` and `unknown`
(`services/agents/conversation-existence.ts`). The built-in Claude Code answers
from its own record of the conversation id, read as the session's user. Every
other agent, including a custom one based on it, answers `unknown`. The read is
bounded at 5 seconds and a failure or a timeout is `unknown`.

**Rule 1: the template.** An activation that would use the continue template
asks first. Only `absent` changes anything: it uses the start template with the
same conversation id. `unknown` and `exists` continue as before. A worker with
no conversation id and the fresh-start mark of a converted session are not
asked about. The activation reports that it started a new conversation, and the
restart or resume marker says so.

**Rule 2: the initial prompt.** Whether the prompt goes with such a start is
decided only by `initial_prompt_delivered`. A missing record is not evidence
that nobody received the prompt: the agent may have deleted an old record, and
the task of an old session must not run a second time. When a worker that was
meant to get the prompt starts this way without it, one warn line,
`agent_started_fresh_without_prompt`, is logged; a worker that was never meant
to get it logs the info line `agent_started_new_conversation`.

The flag goes back to "not delivered" in one place only, when an agent's exit
is noticed and all of these hold: this activation typed the prompt, the answer
at that moment is `absent`, the exit notice carries no signal, and the exit code
is 0 to 128. The write is the same save that records the exit. The next
activation of the worker waits for it.

**Known limits.**

1. When the server ends before it notices the agent's exit, or the session is
   paused while the exit is being read, the flag stays "delivered": the next
   start begins a new conversation without the prompt, with the warn line.
2. Claude Code writes its record after it sends the first message (measured with
   2.1.358 and a stand-in model: no record when the request arrives, 103 to
   147 ms later it is there). A CLI that ends by itself with a code of 128 or
   less inside that interval would get the prompt a second time.
3. When the stored id has no record and the conversation went on under another
   id, that conversation cannot be continued; the restart or resume marker shows
   when a new one starts.
4. When the ended activation had typed the prompt, the save that clears the
   stored pid waits for the read, at most for its timeout.

| Operation | Session UI | REST / WebSocket | MCP | Server log |
|---|---|---|---|---|
| Start an agent whose conversation does not exist | do: open the worker, or Restart | do: existing restart route | do: existing `resume_session` / `restart_all_agents` | do: `agent_started_fresh_without_prompt` or `agent_started_new_conversation` when the prompt does not go along |

### One activation at a time

Activations of one agent or shell worker object run one after another. A second caller (an attach, a resume, a lazy activation) waits for the first to settle and then decides for itself: with a terminal already there it starts nothing, writes no token or prompt file, revokes nothing, and announces nothing; if the first failed, it runs as a first activation does, with the same refusals. The files have to be written by one activation at a time because their paths come from the worker id. The queue is keyed by the object, so a restart, which activates a new object, never waits.

Before each file write and before the spawn, with nothing awaited in between, every activation asks whether it may still go on. It may not when the session refuses a spawn, when the worker is being or has been deleted (the id is marked before the deletion's first await, and a deletion that fails takes the mark back), or, for an attach or a resume, when a restart is in flight or the session holds another worker object under the id. A start refused because of a deletion removes the prompt and token files it wrote and revokes its token; once the deletion has finished, it also removes the worker's output, and while the deletion is still running it leaves that to the deletion's cleanup, so that a deletion that fails keeps the history; one that gave way to a restart revokes only its own token. A restart answers "not found" for a deleted worker, and checks again before it puts its new object into the session.

A new agent or shell worker, and a restarted terminal agent, do not ask again between the spawn and the session map: once the process is started, the worker is in the session before any other request, timer or I/O result is handled, and no pause or deletion is begun by something that waits on what a start settles before the worker is there. (A pause or a deletion does not itself always wait for I/O before it stops the workers.) Likewise a new worker's output initialisation is called right after that, and takes the worker's output lock at once, so a deletion's output cleanup runs after it. What would break this is a wait added at one of these two points, or a pause or a deletion chained to a start's own promise, also through another promise: for example one begun by something that waits for the activation queue (`ptyActivations`) or `pendingExitWork`, whose waiters today are starts, restarts and restores only. Either needs a check there. The tests pin only an added wait that spans a turn of the event loop (I/O, a timer); the chained shape is guarded by this text and the code comments alone.

An embedded-agent start has three signals:
- the deletion mark: the worker is deleted, or being deleted;
- a cancel: a stop was asked while this one start had not sent its init command;
- being replaced: a conversion holds this worker object, from before its stop until the new object is in the session (a failed conversion lifts it).

Stopping the worker (deletion, pause, restart, conversion) sets the cancel and does not wait for the start; a later start is unaffected. If the process is already spawned, the stop also ends it, revokes the start's token and clears the worker's process, as no exit observer exists yet. Before each output write, before the spawn, and again before the init command, a start asks whether it was cancelled, its worker is deleted or being replaced, or another worker object holds the id. If so it starts nothing, keeps no token of its own, saves nothing, and, once a deletion has finished, removes the worker's output (the memory directory stays: it belongs to the definition and repository, not to the worker). A caller joins a start in flight only for the same worker object and only while it is not cancelled. Held notices are not discarded. If another embedded worker holds the id, or a later start of the same worker has begun, the caller's request continues as that start. Otherwise each caller answers as follows. A session being deleted or paused keeps its own answer.

| Caller of the start | Worker deleted | Replaced by a terminal agent, or stopped with no later start |
|---|---|---|
| WebSocket attach | "Worker not found" | the "agent is stopping" text; either the restart has closed the socket and the client attaches again, or the socket gets the text and the client offers Retry |
| Restart, conversion | "not found" | not reachable: one restart of a worker runs at a time |
| Restart all | skipped | not reachable, as above |
| Resume | logged only | logged only |
| Message panel, notification delivery | the answer for any worker that cannot take a message; a notice follows the outbox rules | "agent is stopping, send again"; a notice stays in the outbox |
| `send_session_message`, message API | target not found | "agent is stopping, send again" |
| `delegate_to_worktree` | "worker not found" | success |
| Bootstrap | not flagged as a failed activation | not flagged |
| Replacement of a failed incarnation | nothing | nothing |

**Known limits.**
- A stop after the init command, while that start is still saving the session, does not end the start. A restart with the same definition at that moment joins it and reports success although no agent runs; a second restart starts it. Dropping the start instead is not safe: if its save then fails, its rollback acts on the worker object the new start is using.
- A file write already in flight when a restart begins cannot be recalled: the token or prompt file may then hold the old start's content, so the restarted agent's MCP calls can get 401, or it can read an old prompt, until its next restart. The same holds for an embedded agent's output write: a cancelled start runs on until its next check, so for that moment two starts can write the output.
- The deletion mark belongs to one session object. If a worker is deleted and the session is then paused and resumed, all while one restart of that worker between a terminal and an embedded agent is still running, the deleted worker can reappear in the session.
- If two deletions of one worker overlap and one fails, a start can get through while the other is still running, leaving a terminal of a worker that is no longer listed until the session is paused or the server restarts.
- Some waits inside an activation have no time limit (the exit work's session save and user lookup, the output offset and epoch loads, the prompt and token file writes, the unelevated directory check, the flush of the missing-directory notice). If one hangs, later attaches of the same worker object wait with it. Restart is the way out, except for the exit work: it belongs to the worker id and a restart waits for it too (#2591 for the file writes).

### Delivery of `run_process` notices

A process that finishes within the 5-second inline window (`INLINE_RESULT_WINDOW_MS`)
sends no notices at all: its output and exit code are returned in the `run_process`
tool result and nothing is routed as a turn. For a process that outlives the
window, delivery of `run_process` notices (stdout chunks and the exit notice) to the
calling worker goes through `SessionManager.deliverWorkerNotification` once per
notice. A notice the worker cannot take right now is recorded and retried by the
notification outbox (see [Notification outbox](./session-pause-resume.md#notification-outbox)),
so this router has no retry of its own. A delivery that still reports `ok: false`
(`not-found`, `unsupported-worker`, `deferral-failed`) or throws is dropped with one
warning carrying the `reason` or error.

`SessionManager.deliverWorkerNotification` reports a failure with a `reason`
discriminant, one per branch:

| `reason` | Meaning |
|---|---|
| `not-found` | session or worker does not exist |
| `unsupported-worker` | the worker kind cannot receive notifications |
| `deferral-failed` | the notice could not be recorded |

Outside a session deletion, the transient refusals (`pty-inactive`, `pty-write-failed`,
`embedded-delivery-failed`) no longer reach the caller as failures: the outbox keeps the
notice and the result is `{ ok: true, queued: true }`. While the session is being
deleted nothing is recorded, so the caller receives the refusal itself and the router
logs it and drops the notice. The router's per-process delivery tail still orders the
hand-over (content before the exit notice), and the outbox delivers a worker's waiting
notices oldest first, so a later notice never overtakes a waiting one.

## Server Startup Behavior

### Session Inheritance on Restart

When the server starts, it performs the following steps in order:

1. **Decide the run world** (see [Stored process ids and run identity](#stored-process-ids-and-run-identity))

2. **Initialize Sessions** (`initializeSessions`)
   - Load all sessions from the `sessions` table (`SqliteSessionRepository.findAll`)
   - Orphaned and paused sessions are kept as they are
   - For each other session:
     - If `serverPid` belongs to another running server: skip (don't inherit), with an info line carrying the ids
     - If `serverPid` is dead, missing or ignored: inherit the session
   - For inherited sessions:
     - Terminate any orphan worker processes that are still alive, subject to the run world and the guards
     - Sweep processes marked with the session id
     - Save the session with `serverPid` cleared, so that it is auto-resumed; when the stored pids are ignored, its worker pids are cleared too, so that no later start acts on the old numbers

3. **Cleanup Orphan Processes** (`cleanupOrphanProcesses`)
   - Handles sessions that carry a dead `serverPid` and were not inherited
   - Never deletes a session row or its output. A session whose owner server ended after step 2 saw it alive has its workers stopped and swept, and is saved as paused
   - Leaves an orphaned or paused session as it is and never signals its worker pids; the marker sweep still runs for it
   - When the stored pids are ignored, leaves every row as it is and sends no pid signal (the marker sweep still runs)
   - Sessions inherited in step 2 are not yet in memory at this point; they are passed over because their `serverPid` is already cleared

4. **Write the run record**

### Stored process ids and run identity

A stored pid (`server_pid`, a worker's `pid`) names the same process only within one boot and one pid namespace. After a host reboot or a container recreation with the database kept, the number can belong to anything, including the new server or one of its threads (on Linux a signal sent to a thread id reaches the whole process).

**Run identity** (`packages/server/src/lib/run-identity.ts`). On Linux it is three values: the content of `/proc/sys/kernel/random/boot_id`, the link target of `/proc/self/ns/pid`, and the start time of PID 1 (`/proc/1/stat` field 22). The third is needed because a namespace number is reused once its container is gone: it repeated in 5 of 6 measured container recreations. On other platforms, or when a source cannot be read, the identity is unknown.

**Run record.** `<AGENT_CONSOLE_HOME>/server-run.json` holds `{ identity }` (`null` when unknown). It is written atomically (temporary file, then rename) on every start, after the pid decisions, and is read only by the next start. A missing, corrupt or unreadable record counts as no record. A failed write is logged and does not stop the start.

The comparison is made once per start:

| Recorded vs current | `server_pid` check | Signal to a stored worker pid | Marker sweep |
|---|---|---|---|
| same identity | as before, and a pid whose thread group is this server counts as this server | sent, subject to the two guards | unchanged |
| different, or no record | ignored: the session is prepared for resume (paused and orphaned rows keep their handling) | none | unchanged |
| unknown identity | as before | sent, except to the server's own pid | unchanged |

**Guards (same identity).** No signal is sent to a stored pid when (1) the `Tgid` in `/proc/<pid>/status` is the server's pid, or (2) the process started after the server did (`/proc/<pid>/stat` field 22). A read that fails also means no signal. These files are readable for any user's process, so no elevation is needed. The exception is a host that hides other users' processes (`hidepid`). Where PID 1 is hidden too, the identity is unknown and stored pids are treated as on an unsupported platform. Where the identity is readable, another account's status is not, so no pid signal is sent to its process. For a session selected for resume or cleanup the marker sweep still tries to end the agent processes (a failed sweep is logged and the start goes on); a live `server_pid` keeps its sessions, and neither startup pass touches them.

**Logs.** When stored pids are ignored, one info line per start gives `ignoredServerPids`, `ignoredWorkerPids` and `reason` (`run-identity-changed` or `no-run-record`). With the same identity, each skipped signal gets a line with `sessionId`, `workerId`, `pid` and `reason`.

**Known limits.**

- Within the same boot and pid namespace, a pid reused while the server was down for a long time can still match another process. Closing this needs the process start time stored beside each pid, which is a schema change.
- Outside Linux the identity is unknown: stored pids are trusted as before, except that the server's own pid is never signalled.
- On a start with no run record (the first start after this change, or a data directory restored without `server-run.json`), `server_pid` is ignored even when another server is still running on the same data directory: its sessions are taken over and the marker sweep tries to end their agent processes. Stop the other server before such a start. The same holds when the two servers run in different containers or boots.

### Key Behaviors

| Scenario | Server A Session | Server B Session |
|----------|------------------|------------------|
| Server A restarts | Inherited by new Server A | Not touched |
| Server A dies, Server C starts | Inherited by Server C | Not touched |
| Both servers die, Server D starts | Inherited by Server D | Inherited by Server D |

"Not touched" needs a `server_pid` that is checked: servers sharing a data directory from different containers or boots see each other's run record as a different identity.

### serverPid Field

The `server_pid` column on the `sessions` rows (`serverPid` on the persisted record) tracks which server instance owns each session:

- When a session is created: `serverPid` = current server's PID
- When a session is inherited on restart: `serverPid` is cleared, then set to the new server's PID when the session is resumed
- When the server stops normally: every session in its memory is saved with no `serverPid` and no worker pids, after the session manager is disposed and before the database closes. `pausedAt` is not set, so the next start resumes them. Every later save in the same process writes no ids either. Rows of sessions that are not in memory are not written. The write is one transaction: if it fails, it is logged once, the rows keep their ids, and the shutdown goes on. A server that is killed or crashes leaves its ids, and the next start judges them as described above
- Used to determine if a session should be inherited (dead PID) or left alone (alive PID)

This design supports:
- Single server restart (sessions are preserved)
- Multiple server instances (each server manages its own sessions)
- Orphan cleanup (dead server's sessions are inherited by the next server to start)

## Migration Strategy

### Data Migration

The pre-worker JSON session format and its in-code migration (`OldPersistedSession` / `migrateSession`) were removed in Issue #1389 step 2. `connection.ts`'s one-time JSON-to-SQLite import reads only the current shape (`migrateSessionsFromJson` parses `PersistedSession[]` directly), so the old format was already unmigratable.

## Future Extensibility

### Adding New Worker Types

1. Add type to `Worker` union in shared types
2. Add `Internal*Worker` type if needed
3. Implement worker-specific logic in SessionManager
4. Add UI component for the worker type

### Example: GitDiffWorker (implemented)

`GitDiffWorker` was originally sketched here as a hypothetical future worker type; it has since been implemented and is now part of the current `Worker` union (see the table above). The snippet below shows the actual shape, which followed the same extension steps listed above:

```typescript
// Type (derived from GitDiffWorkerSchema, packages/shared/src/schemas/app-server-message.ts)
interface GitDiffWorker extends WorkerBase {
  type: 'git-diff';
  baseCommit: string;  // Comparison base commit hash (calculated at creation)
}

// Internal (no PTY, uses git commands; packages/server/src/services/worker-types.ts)
interface InternalGitDiffWorker extends InternalWorkerBase {
  type: 'git-diff';
  baseCommit: string;
  // File watcher and callbacks managed by git-diff-handler.ts
}
```

The architecture supported this without major changes - just extending the union types and adding the implementation.
