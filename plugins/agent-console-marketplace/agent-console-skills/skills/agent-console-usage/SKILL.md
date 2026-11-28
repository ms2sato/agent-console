---
name: agent-console-usage
description: Use AgentConsole's own features (memo, todo, artifact, timer, message) instead of plain terminal output or loose files. Applies when you can see MCP tools named mcp__agent-console__*, or the AGENT_CONSOLE_SESSION_ID environment variable is set.
---

This is the uncapped version of the short rules the AgentConsole MCP server also sends every client at `initialize` (`packages/server/src/mcp/server-instructions.ts`). Read this skill for the full explanation; the `initialize` text is the same guidance, compressed.

## 1. Are you running on AgentConsole?

Check both; either alone is enough:

- **Your available tools.** If you can see MCP tools named `mcp__agent-console__*` (for example `list_sessions`, `write_memo`, `create_todo`), you are connected to AgentConsole's MCP server. This needs no shell command.
- **Your environment.** Run a shell check for `AGENT_CONSOLE_SESSION_ID` (and `AGENT_CONSOLE_WORKER_ID`). If set, that is your own session id / worker id -- the value a tool's `fromSessionId` / `toWorkerId` parameter wants when it asks for yours.

A kind of agent this skill is not for: an **embedded agent** (a worker that runs AgentConsole's own loop directly against an LLM API, not a Claude Code session) is told its session id directly in the first line of its own system prompt instead of checking anything, and never loads a Claude Code skill at all. If you are reading this skill, you are not that kind of agent.

## 2. Status a human should see at a glance: `write_memo`

One memo per session. Each call **replaces** the whole memo -- there is no append. The UI updates only through this tool call; editing the file at the path the tool returns does nothing (nothing watches that file).

Good use: before pausing or going idle with real progress, call `write_memo` with a short, current status a human can read without opening the log.

## 3. A question for a human, or an action a human must do: `create_todo`

Not the memo, not terminal output. When the action is a shell command you want the human to run, put it in the TODO body as a fenced block with the language `terminal`:

```terminal
git fetch origin && git log -1 origin/main
```

The in-session dialog renders this with a Run control, so the human does not have to retype it.

## 4. A page or report a human should look at: `create_html_artifact`

Use this instead of writing an HTML file to disk and telling the human its path.

## 5. Waiting, without polling

- A **condition**: `create_conditional_wakeup`.
- A **periodic** check (e.g. "has CI finished" every few minutes): `create_timer`.
- A `run_process` you started: its output arrives on its own; you do not need to poll it.

Do not write a shell loop that sleeps and checks.

## 6. A message from another session

An `[internal:message]` notification carries a file `path`. Read that file first, then answer with `send_session_message` -- the notification text is a pointer, not the message.

## 7. Your own identity

A terminal agent's own ids are in the environment: `AGENT_CONSOLE_SESSION_ID` and `AGENT_CONSOLE_WORKER_ID`. Source a tool's `fromSessionId` (or similar "this is me" parameter) from there.

## 8. What this skill does not cover

- Pausing or resuming another session, or tracking whether a delegate you started is still alive -- see the `agent-console-delegate-lifecycle` skill.
- Anything specific to one project (its own conventions, its own CLAUDE.md, its own rules).
