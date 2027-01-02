# Self-Worktree Delegation Design

An AI agent running on AgentConsole delegates part of its work to a new worktree—creating a session, sending a prompt, and monitoring completion—all through the AgentConsole API.

## Motivation

When an agent is working on a task and the user says "execute that in a new worktree," the agent currently has no way to do so. The user must manually create a worktree and session through the UI, then copy-paste the prompt. This design enables agents to programmatically self-delegate through the AgentConsole API.

### Use Cases

1. **Parallel subtask offloading**: "Implement the backend in a new worktree while I work on the frontend here"
2. **Review delegation**: "Create a new worktree and review the code changes from PR #123"
3. **Multi-branch work**: "Run the tests on main in a separate worktree"

## Current Architecture Context

### What the Agent Knows

An agent spawned by AgentConsole runs as a PTY process with:
- **Working directory**: The worktree path (e.g., `~/.agent-console/repositories/org/repo/worktrees/wt-003-ab12`)
- **Environment variables**: Parent process env (filtered), plus `__AGENT_PROMPT__` for the initial prompt
- **AgentConsole context** (Phase 1, implemented): `AGENT_CONSOLE_BASE_URL`, `AGENT_CONSOLE_SESSION_ID`, `AGENT_CONSOLE_WORKER_ID`, and `AGENT_CONSOLE_REPOSITORY_ID` (worktree sessions only)

### Relevant Existing API

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `POST /api/repositories/:id/worktrees` | POST | Create worktree (async, with `autoStartSession`) |
| `POST /api/sessions` | POST | Create session directly |
| `POST /api/sessions/:id/messages` | POST | Send message to worker |
| `GET /api/sessions/:id` | GET | Get session status |
| `GET /api/sessions` | GET | List all sessions |
| `WS /ws/session/:sessionId/worker/:workerId` | WS | Worker I/O stream |

### Key Flow: Worktree + Session Creation

The existing `POST /api/repositories/:id/worktrees` with `autoStartSession: true` and `mode: 'prompt'` already:
1. Generates branch name from prompt (via headless agent call)
2. Creates git worktree
3. Creates session with agent worker
4. Sends `initialPrompt` to the spawned agent
5. Broadcasts `worktree-creation-completed` via WebSocket

This is the primary flow to leverage.

## Design Decisions

### Decision 1: MCP as the integration mechanism

Provide MCP tools that the agent can use through Claude Code's native MCP tool interface.

**Why MCP over alternatives:**

| Approach | Pros | Cons |
|----------|------|------|
| **MCP** | Native tool integration, structured I/O, type-safe | Requires MCP endpoint implementation |
| **CLI tool** | Simple to implement | Parsing stdout, error handling awkward |
| **Direct curl** | Zero implementation | Fragile, hard to maintain, poor UX |
| **Claude Code hooks** | Event-driven | Not designed for agent-initiated actions; cannot return data |

### Decision 2: AgentConsole server itself as MCP server (Streamable HTTP transport)

AgentConsole server exposes an MCP-compatible endpoint directly at `/mcp`, using the **Streamable HTTP** transport. This is the current recommended MCP transport (SSE transport was deprecated in MCP Protocol version 2025-03-26).

**Alternatives considered and rejected:**

| Approach | Issue |
|----------|-------|
| **Separate MCP server process (stdio transport)** | Requires distributing a separate command binary (npm package, PATH setup, etc.). Unnecessary complexity. |
| **SSE transport** | Deprecated by MCP spec. Requires two endpoints (GET + POST), long-lived connections, and has HTTP/2 compatibility issues. |
| **Writing `.claude/settings.local.json` to worktree** | Pollutes the user's worktree with git diff noise. Fundamentally problematic. |
| **CLI flags on commandTemplate** | Depends on Claude Code supporting `--mcp-config` flag. Couples agent definition to MCP setup. |

**Why Streamable HTTP on AgentConsole server is best:**
- **No additional binary to distribute**: The AgentConsole server is already running
- **No worktree files modified**: Zero filesystem side effects
- **Direct access to internal state**: No need to call REST API from a child process; the MCP endpoint can access SessionManager, WorkerManager, etc. directly
- **Simple configuration**: Just a URL (`http://localhost:<port>/mcp`)
- **Single endpoint**: Streamable HTTP uses one endpoint for all communication (POST requests with JSON-RPC, responses as JSON or SSE stream)
- **Stateless-friendly**: No long-lived connections required; fits naturally into Hono's request-response model

#### Request handling: one server and one transport per HTTP request

Each `POST /mcp` creates its own `McpServer`, with all tools registered, and its own `WebStandardStreamableHTTPServerTransport` from the SDK (no session id generator, JSON responses). Both are closed when the request has been handled, also when handling throws.

**Why.** Request ids are chosen by each client, and both the SDK's server and its transport track pending requests by id. A server or transport shared between clients can therefore answer concurrent calls with the same id wrongly or not at all. The SDK's transport refuses to be reused in this mode.

**What follows from it:**

- The authentication gate and the caller identity wrap the whole handling, so a newly registered tool is covered without further wiring.
- State that must outlive one request is held outside the function that builds the server. Anything declared inside it is recreated for every request.
- There is no session. The route answers every method but `POST` that passes the authentication gate with `405` (`Allow: POST`), without building a server: a stream opened on a per-request server would end at once or leak.
- **A call cannot be cancelled.** A cancellation notice arrives at a new server that knows no other call, so it does nothing; the running tool finishes. No tool reads the abort signal or sends progress.
- A request whose `mcp-protocol-version` the SDK does not support is answered with `400`, as the MCP specification requires.

### Decision 3: Environment variables for agent self-awareness

Inject context into agent PTY processes via environment variables so the agent knows where it is running.

```typescript
// Added to processEnv in worker-manager.ts activateAgentWorkerPty()
const agentConsoleEnv = {
  AGENT_CONSOLE_BASE_URL: `http://localhost:${serverPort}`,
  AGENT_CONSOLE_SESSION_ID: sessionId,
  AGENT_CONSOLE_WORKER_ID: workerId,
  AGENT_CONSOLE_REPOSITORY_ID: repositoryId,          // For worktree sessions only
  AGENT_CONSOLE_PARENT_SESSION_ID: parentSessionId,    // For delegated sessions only
  AGENT_CONSOLE_PARENT_WORKER_ID: parentWorkerId,      // For delegated sessions only
};
```

These serve three purposes:
1. **MCP tool context**: The MCP endpoint can use these to identify the calling agent (e.g., `repositoryId` for `delegate_to_worktree` so the agent doesn't need to specify it)
2. **Agent self-awareness**: The agent can reference its own session context in prompts/logging
3. **Parent session context**: Delegated agents know their parent session/worker for callback reporting via `send_session_message`

### Decision 4: User registers MCP server URL in Claude Code settings

The user adds the AgentConsole MCP server to `~/.claude/settings.json` (user-level, one-time):

```json
{
  "mcpServers": {
    "agent-console": {
      "type": "http",
      "url": "http://localhost:3457/mcp"
    }
  }
}
```

Or via Claude Code CLI:
```bash
claude mcp add --transport http agent-console http://localhost:3457/mcp
```

**Notes:**
- One-time setup. Can be automated by an AgentConsole setup script.
- The port must match the AgentConsole server port. If the user changes the port, they update this URL accordingly.
- Multiple AgentConsole instances can coexist by registering multiple entries with different names:
  ```json
  {
    "mcpServers": {
      "agent-console": { "type": "http", "url": "http://localhost:3457/mcp" },
      "agent-console-2": { "type": "http", "url": "http://localhost:3458/mcp" }
    }
  }
  ```
- When Claude Code is launched **outside** AgentConsole (no `AGENT_CONSOLE_BASE_URL` env var), the MCP server endpoint simply returns no tools or appropriate error messages. This makes the configuration safe to leave in place globally.

## Architecture Overview

```
Agent (Claude Code in wt-002)
    │
    │ 1. Calls MCP tool: delegate_to_worktree
    │    (via Streamable HTTP to AgentConsole server)
    ▼
AgentConsole Server (/mcp endpoint)
    │
    │ 2. Creates worktree (wt-003)
    │ 3. Creates session + agent worker
    │ 4. Sends initialPrompt to new agent
    │ 5. Returns result to MCP caller
    ▼
New Agent (Claude Code in wt-003)
    │
    │ 6. Executes the delegated task
    ▼
Agent (wt-002) can poll status via MCP tool: get_session_status
```

## MCP Tools

### 1. `delegate_to_worktree`

Create a new worktree, start a session, and send a prompt to a new agent.

```typescript
// Input
{
  prompt: string,             // The task description for the new agent
  baseBranch?: string,        // Base branch (defaults to repository default)
  branch?: string,            // Explicit branch name (skips auto-generation)
  agentId?: string,           // Agent to use (defaults to claude-code-builtin)
  title?: string,             // Session title
  useRemote?: boolean,        // Branch from origin/<base> if true
}
// Note: repositoryId is derived from AGENT_CONSOLE_REPOSITORY_ID env var
// so the agent doesn't need to know or specify it.

// Output
{
  sessionId: string,
  workerId: string,
  worktreePath: string,
  branch: string,
}
```

**Internal implementation**: Calls the existing worktree creation flow (`POST /api/repositories/:id/worktrees` equivalent) with `mode: 'prompt'` (or `mode: 'custom'` if branch is specified) and `autoStartSession: true`. Since the MCP endpoint runs inside the server process, it can call the service layer directly instead of going through HTTP.

**Async handling**: Worktree creation is asynchronous (git operations, optional branch name generation). The MCP tool waits for the `worktree-creation-completed` internal event before returning the result to the agent. Timeout: 120 seconds.

### 2. `get_session_status`

Check the status of a delegated session.

```typescript
// Input
{
  sessionId: string,
}

// Output
{
  sessionId: string,
  status: 'active' | 'inactive',
  title?: string,
  worktreeId?: string,
  parentSessionId?: string,
  parentWorkerId?: string,
  workers: Array<{
    id: string,
    type: 'agent' | 'terminal' | 'git-diff',
    activityState: 'active' | 'idle' | 'asking' | 'unknown',
  }>,
}
```

### 3. `send_session_message`

Send a message to another session's worker via file-based messaging. Replaces the previous PTY-injection approach. See [Inter-Session Messaging](./inter-session-messaging.md) for full design.

```typescript
// Input
{
  toSessionId: string,
  toWorkerId?: string,       // Optional; defaults to primary agent worker
  content: string,
  fromSessionId?: string,    // Optional sender session ID (from AGENT_CONSOLE_SESSION_ID env var)
}

// Output
{
  messageId: string,
  path: string,
  delivery: 'delivered' | 'queued' | 'paused',
  note?: string,             // present for 'queued' and 'paused'
}
```

### 4. `list_sessions`

List active sessions (useful for discovering existing work).

```typescript
// Input
{}

// Output
{
  sessions: Array<{
    id: string,
    type: 'worktree' | 'quick',
    title?: string,
    worktreeId?: string,
    parentSessionId?: string,
    parentWorkerId?: string,
    createdBy?: string,              // owner's user id; omitted when the session has no recorded owner
    createdByUsername: string | null, // owner's resolved username; null when no owner or unresolvable
    status: 'active' | 'inactive',
    workers: Array<{
      id: string,
      type: 'agent' | 'terminal' | 'git-diff',
      activityState: 'active' | 'idle' | 'asking' | 'unknown',
    }>,
  }>,
}
```

## Implementation Plan

### Phase 1: Environment Variable Injection (Done)

1. ~~Inject `AGENT_CONSOLE_BASE_URL`, `AGENT_CONSOLE_SESSION_ID`, `AGENT_CONSOLE_WORKER_ID`, and `AGENT_CONSOLE_REPOSITORY_ID` into PTY process environment (`worker-manager.ts`)~~
2. ~~Verify no conflicts with existing env filtering (`env-filter.ts`)~~

Implemented in `worker-manager.ts` and `session-manager.ts`. Agent worker PTY processes now receive AgentConsole context. Terminal workers do not.

### Phase 2: MCP Endpoint on AgentConsole Server

1. Add `/mcp` Streamable HTTP endpoint to the Hono server
2. Implement MCP protocol using `@modelcontextprotocol/sdk` with Streamable HTTP transport
3. Implement tools: `delegate_to_worktree`, `get_session_status`, `send_session_message`, `list_sessions`
4. Direct service layer access (no internal HTTP calls)

### Phase 3: Enhanced Monitoring (Future)

1. **Output retrieval**: Tool to read recent output from delegated workers (leveraging existing worker output file system)
2. **Session lifecycle management**: Tools to pause/resume/stop delegated sessions
3. **Activity state subscription**: Real-time notification when delegated agent state changes

## Security Considerations

### API Access Control

- **Localhost only**: The MCP endpoint listens on the same server as the rest of AgentConsole (localhost only, no external exposure)
- **Session isolation**: An agent can only interact with sessions on the same AgentConsole instance
- **No credential leakage**: Environment variables contain only `localhost:<port>`, no secrets

### Prompt Injection Risks

- The delegated prompt goes through the existing `initialPrompt` flow, which uses environment variable injection (not shell metacharacters)
- The MCP endpoint validates inputs before passing to the service layer

### Resource Limits

- Consider limiting the number of concurrent delegated sessions per agent
- Worktree creation is already rate-limited by git operations

## Open Questions

1. **Authentication**: Should the MCP endpoint require token-based auth?
   - Recommendation: Not initially. Localhost-only is sufficient for a local development tool. Revisit if AgentConsole gains remote access features.

2. **Output forwarding**: Should the parent agent be able to read the delegated agent's terminal output?
   - Recommendation: Yes, in Phase 3. The worker output file system already supports offset-based reads.

3. **Recursive delegation**: Should a delegated agent be able to further delegate?
   - Recommendation: Yes, with a configurable depth limit (default: 2). The env vars propagate naturally.

4. **Completion notification**: How should the parent agent know the delegated work is done?
   - Resolved: File-based inter-session messaging. See [Inter-Session Messaging](./inter-session-messaging.md).

## Related Documents

- [Inter-Session Messaging](./inter-session-messaging.md) - File-based messaging between sessions (replaces PTY injection)
- [Custom Agent Design](./custom-agent-design.md) - Agent definition and management
- [Session-Worker Design](./session-worker-design.md) - Session and worker architecture
- [Inbound Integration](./integration-inbound.md) - External event routing (similar pattern)
- [Outbound Integration](./integration-outbound.md) - Notification infrastructure
- [WebSocket Protocol](./websocket-protocol.md) - Real-time event communication
