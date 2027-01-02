# Inter-Session Messaging Design

File-based messaging system that enables any session to send messages to any other session, replacing the previous PTY-injection approach (`send_message_to_session`).

## Problem

### No inter-session communication

When an agent delegates work to another worktree via `delegate_to_worktree`, the delegating session has no way to know when the delegated work completes. The only option is polling `get_session_status`, which wastes tokens and is unreliable.

### PTY injection conflates user instructions with agent messages

The previous `send_message_to_session` wrote directly to the target worker's PTY stdin. The receiving agent (Claude Code) interpreted these messages as user instructions, causing:

- Abandonment of current work to respond to the "instruction"
- Confusion about who is giving instructions
- Inability to distinguish system messages from user input

PTY stdin should be reserved for human-to-agent communication only. Agent-to-agent communication requires a different channel.

## Design Overview

```text
Session A                         Server                         Session B (Worker W)
    │                               │                               │
    │ send_session_message()        │                               │
    │ (MCP tool)                    │                               │
    │ ─────────────────────────────>│                               │
    │                               │                               │
    │                               │ 1. Resolve target worker      │
    │                               │ 2. Write message file:        │
    │                               │    messages/{B}/{W}/...       │
    │                               │ 3. PTY notification (signal): │
    │                               │    [inbound:message] ...      │
    │                               │ ─────────────────────────────>│
    │                               │                               │
    │  { messageId, path, delivery }│                               │ Agent reads file
    │ <─────────────────────────────│                               │ at its own pace
    │                               │                               │
```

Key separation: **notification** (PTY, signal only) and **content** (file, agent reads at its own pace).

## Design Decisions

### Decision 1: File-based, not PTY-based

| Aspect | PTY Injection (old) | File-based (new) |
|--------|:---:|:---:|
| Agent confusion | Interprets as user instruction | Agent reads deliberately |
| Timing control | Push (interrupts agent) | Pull (agent reads when ready) |
| Content richness | Limited (raw text) | Unlimited (structured file) |
| Debuggability | Invisible (lost after scroll) | Persistent (file on disk) |

### Decision 2: Session-level, not parent-child specific

Any session can send a message to any other session. The messaging system itself does not enforce parent-child relationships — any session can message any other. However, sessions created via `delegate_to_worktree` now persist their parent session/worker IDs in the database, enabling reliable callback routing that survives PTY restarts.

### Decision 3: Worker-level targeting

A session can have multiple agent workers. Messages are delivered to a specific worker within the target session.

```text
~/.agent-console/messages/
  └── {sessionId}/
      └── {workerId}/
          ├── {timestamp}-{senderSessionId}-{randomHex}.md
          └── {timestamp}-{senderSessionId}-{randomHex}.md
```

- `toWorkerId` is optional in the MCP tool. If omitted, the server resolves the target automatically (see [Worker resolution](#worker-resolution-when-toworkerid-is-omitted)).
- PTY notification is sent only to the targeted worker, not all workers in the session.
- Each worker has its own message directory, so multiple agent workers in the same session receive messages independently.

### Decision 4: One message = one file

Each message is an individual file. This avoids concurrent write corruption when multiple sessions send messages to the same recipient simultaneously.

- File naming: `{timestamp}-{senderSessionId}-{randomHex}.md`
- Atomic writes: write to temp file, then rename
- Concurrent safety: different files, no collision
- Ordering: timestamp prefix ensures chronological ordering within a directory
- Extension: `.md`. The content is free-form text (see Decision 7), never JSON, so a JSON extension would mislead JSON tooling. The extension is defined once, as `MESSAGE_FILE_EXTENSION` in `inter-session-message-service.ts`.

**Migration (Issue #712).** Files written before the extension changed carry the legacy JSON extension. At startup, before the server accepts any request, `renameLegacyMessageFiles` (`lib/message-file-migration.ts`) walks every `messages/<sessionId>/<workerId>/` directory under `_quick`, `repositories/<a>` and `repositories/<a>/<b>` and renames files matching the writer's own name grammar (`{timestamp}-{senderSessionId}-{8 hex}` plus the legacy extension) to `.md`. It is idempotent (a converted file no longer matches), never follows or renames a symlink, leaves `.tmp-*` files and any other name alone, and does not overwrite an existing `.md` (counted as skipped, with a warning). It logs the renamed and skipped counts, and a failure only warns: startup continues. Readers never discover message files by extension; they receive the absolute path in the delivery notification and read that path, so a legacy-extension file the sweep skipped or missed stays readable and no reader has a dual-extension branch.

### Decision 5: MCP tool for sending

Sending is exposed as an MCP tool (`send_session_message`) rather than relying on agents to write files directly. This provides:

- **Discoverability**: Agents see the tool in their tool list and understand messaging is available
- **Correctness**: Server handles directory creation, atomic writes, file naming
- **Synchronous notification**: Since the MCP tool runs inside the server process, it can attempt delivery right after writing the file and tell the sender the outcome—no file watcher needed

### Decision 6: PTY notification for receiving (signal only)

When a message is sent, the server sends a minimal notification to the targeted worker: at once when the worker can take it, otherwise later (see [Delivery status](#delivery-status)). The notification contains only metadata, not the message content.

```text
[inbound:message] source=session from={senderSessionId} summary='Message from session {senderTitle}' path=/absolute/path/to/message.md intent=triage
```

This reuses the `[inbound:TYPE]` format established by the GitHub webhook integration (see [integration-inbound.md](./integration-inbound.md)):

| Field | Description |
|-------|-------------|
| `source` | Always `session` (distinguishes from `GitHub` etc.) |
| `from` | Sender's session ID |
| `summary` | Human-readable summary (sender's session title or ID) |
| `path` | Absolute path to the message file |
| `intent` | `triage` (agent should read and act) |

Every field value is encoded by the one rule for typed notification lines: see [Encoding of supplied values](./integration-inbound.md#encoding-of-supplied-values).

The agent then reads the file at its own pace to get the actual content.

### Decision 7: No prescribed message format

The message content is free-form. The system does not enforce a schema but enforces a maximum size of **64 KB** per message. Agents determine what to write based on the context:

- Completion notification: `{ "status": "completed", "summary": "..." }`
- Question: `{ "type": "question", "content": "Should I use approach A or B?" }`
- Progress update: `{ "progress": "3/5 tasks done", "details": "..." }`

The calling agent includes content expectations in the delegation prompt if needed.

## MCP Tool

### `send_session_message` (replaces `send_message_to_session`)

```typescript
// Input
{
  toSessionId: string;       // Target session ID
  toWorkerId?: string;       // Target worker ID (optional)
  content: string;           // Message content (free-form)
  fromSessionId?: string;    // Sender session ID. Optional for an embedded caller (defaults to the
                             // bearer token's session; a different value is refused -- Issue #1696);
                             // required for a terminal caller (AGENT_CONSOLE_SESSION_ID env var)
}

// Output (success)
{
  messageId: string;         // File name of the created message
  path: string;              // Full path to the message file
  delivery: 'delivered' | 'queued' | 'paused';  // See "Delivery status"
  note?: string;             // Fixed sentence, present for 'queued' and 'paused'
}

// Output (error) — returned as MCP tool error with structured message
// - Session not found: "Session {toSessionId} not found"
// - Worker not found: "Worker {toWorkerId} not found in session {toSessionId}"
// - No agent workers: "Session {toSessionId} has no agent workers"
// - Multiple workers: "Session {toSessionId} has multiple agent workers
//     ({id1}, {id2}, ...). Specify toWorkerId explicitly.
//     Use get_session_status to discover available workers."
// - Notice neither taken nor stored: "The message was not delivered and is not stored for later (<reason>).
//     The target was not told about it; sending it again is safe."
```

#### Delivery status

The sender learns whether the notice reached the target. A stored notice is a success, because it is delivered later; an error would make senders send it twice. The mapping from the delivery seam's result is `toDeliveryStatus` in `packages/server/src/lib/notification-delivery-status.ts`.

| Value | Meaning | What the sender does |
|---|---|---|
| `delivered` | the target worker took it (terminal agent: the text is typed, the Enter follows) | nothing |
| `queued` | stored; AgentConsole delivers it when the worker can take it | nothing |
| `paused` | stored; delivered after someone resumes the session | `resume_session` if needed |

`queued` and `paused` carry a fixed `note`:

- `queued`: `Stored. AgentConsole delivers it when the worker can take it; do not send it again.`
- `paused`: `Stored. The session is paused; it is delivered after someone resumes the session. Do not send it again.`

| Target | Value |
|---|---|
| session paused, or being paused | `paused` |
| worker held during a conversion or restart | `queued` |
| the worker's deletion is running | `queued` |
| terminal agent: ended, starting (no terminal yet, or its CLI not ready yet), busy, a person typing, or showing a question | `queued` |
| terminal agent: an earlier notice still waits for its Enter | `queued` |
| terminal agent: quiet | `delivered` |
| embedded agent: waiting or asleep | `delivered` |
| embedded agent: in the middle of a turn, or stopping | `queued` |
| embedded agent: start failed | `queued` |

A message for a worker whose deletion is running is stored and answered `queued`. It is dropped with the worker when the deletion finishes, and delivered if the deletion fails.

While it is being deleted, a terminal agent has nothing more typed into it, except the Enter of a notice typed before. An embedded agent is handed nothing: the notice stays stored, and the worker refuses an activation while it is marked as deleted. A deletion that fails after the embedded agent's process was ended leaves the worker without one, so the delivery afterwards starts it again. A failure to end that process is only logged and does not fail the deletion.

A notice that is neither taken nor stored makes the call an error, for both kinds of agent. Sending again is safe then, because the target was never told. The tool adds no wait of its own: it answers without waiting for the Enter.

#### Surfaces

One operation: the sender learns whether the notice reached the target.

| Surface | Decision |
|---|---|
| MCP `send_session_message` | do: `delivery` and `note`, or an error |
| MCP `resolve_todo`, `comment_todo` | not here: the caller's operation is the TODO; the notice is a side effect and is logged |
| MCP `reply_to_inbound_webhook` | not here: it sends no notice to a worker |
| timers, conditional wakeups, inbound webhooks, process output | not here: no caller waits for the answer |
| message panel in the UI | not here: another path (Issue [#2577](https://github.com/ms2sato/agent-console/issues/2577)) |
| REST | not here: no REST entry for messages between sessions |

#### Known limits

- `delivered` for an embedded-agent worker means the notice was written to its process. The notice stays stored until the process took it into a turn, and is written again if the process exits first (see [Busy embedded-agent worker](./session-pause-resume.md#busy-embedded-agent-worker)). (A worker in the middle of a turn answers `queued`.)
- A conversion hold that ends without delivery (the terminal exits while held, the restart is aborted, or the session is paused) leaves the notice stored until the next restart of the worker or resume of the session, although the sender was told `queued`.
- The answer describes the moment it is given. A `queued` message whose session is paused afterwards (or whose pause began while it was being recorded) waits for the resume like a `paused` one; in both cases it is stored and must not be sent again.
- When the call is an error because the notice could not be stored, the message file that was written stays, but nobody is told about it. Sending again makes a second file, which is harmless.

#### Worker resolution when `toWorkerId` is omitted

1. Find all agent workers in the target session
2. If exactly one agent worker exists, target it
3. If multiple agent workers exist, return an error listing the worker IDs

This avoids ambiguous delivery. The error message guides the sender to use `get_session_status` to discover workers and choose an explicit target.

The previous `send_message_to_session` (PTY injection) is removed and replaced by this tool.

## Server Implementation

### Message file management

When `send_session_message` is called:

1. Validate target session exists
2. Resolve target worker (explicit or sole agent worker; error if ambiguous)
3. Validate message content size (max 64 KB)
4. Ensure directory exists: `~/.agent-console/messages/{sessionId}/{workerId}/`
5. Write message to temp file in the same directory
6. Atomic rename to final path: `{timestamp}-{senderSessionId}-{randomHex}.md`
7. Hand the notification to the delivery seam, which delivers it now or stores it for later
8. Optionally broadcast via app WebSocket for UI notification
9. Return message ID, path and delivery status (an error if the notification was neither taken nor stored)

### Notification delivery

The `send_session_message` MCP tool handler hands the notification to `SessionManager.deliverWorkerNotification` right after the message file is written. The seam delivers it at once when the worker can take it, and otherwise stores it (see [Notification outbox](./session-pause-resume.md#notification-outbox)).

No `fs.watch` or file watcher is required. The MCP tool handler is the sole mechanism for both file creation and notification delivery.

If the target worker cannot take the notification at the time of sending (for example, the session is paused or the worker has no terminal), the notification is stored and delivered later, and the sender is told so. If it cannot be stored either, the call is an error; the message file has been written but the target is not told about it.

### Integration with inbound event system

Message delivery reuses the pattern established by the inbound event handlers:

- PTY notification uses the same `[inbound:TYPE] key=value` format
- Control character sanitization applies (prevents terminal injection)
- Similar to `AgentWorkerHandler` but for inter-session messages instead of GitHub webhooks

### Cleanup

Message files are cleaned up when:

- A session is deleted → remove `~/.agent-console/messages/{sessionId}/` entirely
- A worker is deleted → remove `~/.agent-console/messages/{sessionId}/{workerId}/`

Message files are not automatically expired. Since messages are small (max 64 KB each), messaging frequency is low in typical usage, and files are cleaned up on session/worker deletion, unbounded growth is not a practical concern. If this assumption proves wrong, a TTL-based cleanup or per-worker quota can be added later.

## Use Cases

### Use Case 1: Parallel worktree delegation with local merge

A single task split across multiple worktrees to avoid conflicts. Each sub-task runs in its own worktree, and the parent merges results locally.

```text
Parent Agent (Session P, Worker W):

  1. delegate_to_worktree({ prompt: "Fix backend auth. When done,
       use send_session_message to report the result to session {P}." })
     → returns { sessionId: A }

  2. delegate_to_worktree({ prompt: "Fix frontend auth. When done,
       use send_session_message to report the result to session {P}." })
     → returns { sessionId: B }

  3. Parent continues other work or waits.
     When children complete, PTY notifications arrive:

  4. PTY ← [inbound:message] source=session from=A summary='Message from Fix-backend' path=/.../P/W/...-A.md intent=triage
     → Parent reads file → { "status": "completed", "summary": "Backend auth refactored, 3 files changed" }

  5. PTY ← [inbound:message] source=session from=B summary='Message from Fix-frontend' path=/.../P/W/...-B.md intent=triage
     → Parent reads file → { "status": "completed", "summary": "Frontend auth refactored, 5 files changed" }

  6. git merge fix/auth-backend && git merge fix/auth-frontend
```

### Use Case 2: Multiple agent workers in one session

A session with two agent workers (e.g., a coder and a reviewer). An external session sends a message specifically to the reviewer.

```text
External Agent:
  1. get_session_status({ sessionId: "target" })
     → workers: [
         { id: "w1", type: "agent", name: "Coder" },
         { id: "w2", type: "agent", name: "Reviewer" }
       ]

  2. send_session_message({
       toSessionId: "target",
       toWorkerId: "w2",          ← explicitly target the reviewer
       fromSessionId: "external-session",
       content: "Please review the changes on branch fix/auth"
     })
```

If the sender omits `toWorkerId` when multiple agent workers exist, the tool returns an error:
```text
"Session target has multiple agent workers (w1, w2). Specify toWorkerId explicitly.
Use get_session_status to discover available workers."
```

### Use Case 3: Progress management with PR merge trigger (future: Layer 2)

A coordinator agent manages multiple independent tasks. Completion is triggered by PR merge events via GitHub webhook, not by file-based messaging.

This use case is handled by extending the existing inbound event system to route `pr:merged` events to the delegating session. See [integration-inbound.md](./integration-inbound.md) for the webhook infrastructure.

## Relationship with Existing Systems

| System | Purpose | Coexistence |
|--------|---------|-------------|
| Inbound events (GitHub webhooks) | External event notifications | Complementary. Webhooks handle CI/PR lifecycle; messages handle inter-agent communication |
| Outbound notifications (Slack) | Human notifications | Independent. Slack notifies humans; messages communicate between agents |
| App WebSocket | UI state synchronization | Complementary. WebSocket can broadcast message events for UI notification |

## Related Documents

- [Self-Worktree Delegation](./self-worktree-delegation.md) - MCP-based delegation architecture
- [Inbound Integration](./integration-inbound.md) - GitHub webhook event routing (similar delivery pattern)
- [WebSocket Protocol](./websocket-protocol.md) - Real-time client communication
- [Session-Worker Design](./session-worker-design.md) - Session lifecycle
