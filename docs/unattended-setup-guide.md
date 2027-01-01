# Running Agent Console unattended

This guide is for a server that nobody watches: agents declared in the [bootstrap config](./design/bootstrap-config.md) start with the server and must keep working without a person at the screen.

An agent that waits for an answer looks healthy: its process runs, and nothing fails. The server never answers for a person. So the questions that can be answered beforehand have to be answered before the first start. This guide lists them, says how to check the result, and names what it does not cover.

It describes Claude Code as a terminal agent (`claude-code-builtin`) with `AUTH_MODE=none`. Settings of Claude Code were read in its documentation on 2026-12-31; follow the links for the current state.

**Close the network first.** With `AUTH_MODE=none` there is no login: whoever reaches the port has a terminal on the host. The server listens on all interfaces unless `HOST` is set. Set `HOST=127.0.0.1`, or, where that is not possible (inside a container, for example), let only trusted machines reach the port. Never put it on the public internet.

## 1. Before the first start

Do all of this as the OS user that runs the agents.

| What can stop an agent | How to prevent it |
|---|---|
| First-run screens and sign-in | 1.1 |
| "Trust this repository?" | 1.2 |
| "Do you want to allow this command?" | 1.3 |
| Approval of MCP servers from a project's `.mcp.json` | 1.4 |
| Agent Console's own tools are missing | 1.4 |
| An update in the middle of work | 1.5 |
| A model that is refused after a few calls | 1.6 |

### 1.1 First run and sign-in

Start `claude` once in a terminal, finish the first screens and sign in, or set up the credentials your provider needs. If the home directory comes from an image, do not sign in or add credentials while building it: they would stay in the image. Copy only the files without credentials, and provide the credentials when starting.

### 1.2 Trust the repository once

Claude Code keeps the trust for the repository's root, and a worktree uses the root of its main checkout. Trust the main checkout once and every worktree the server creates later starts without the dialog. Trusting the folder above it is not enough.

- By hand: run `claude` in the main checkout and accept.
- Without a dialog: set `projects["<absolute path of the main checkout>"].hasTrustDialogAccepted` to `true` in `~/.claude.json`, and keep what is already in the file ([documentation](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust)).

A trusted repository can run commands through its hooks and settings. Read its `.claude/` folders and `.mcp.json` first.

### 1.3 Decide what is allowed, and refuse the rest

List what the agents may do, and let Claude Code refuse everything else instead of asking. A refused call does not stop the agent: it is told, and goes on.

```json
{
  "permissions": {
    "allow": [
      "Read",
      "mcp__agent-console__send_session_message",
      "mcp__agent-console__write_memo",
      "mcp__agent-console__create_todo"
    ],
    "denyInsteadOfPrompting": true
  }
}
```

- `denyInsteadOfPrompting` works only in `~/.claude/settings.json` or in managed settings, not in a repository's file, and needs Claude Code 2.1.319 or later ([documentation](https://code.claude.com/docs/en/settings-reference#permissions-denyinsteadofprompting)).
- With it, the agent has no tool to ask a person a question. Tell it in its prompt where to report instead, for example with `create_todo`.
- Name the tools of Agent Console one by one. `mcp__agent-console` alone would allow all of them, also `run_process`, which runs shell commands, and `remove_worktree`.
- Do not use a mode that skips every check to get rid of the questions.

The list above is an example, not a tested set. Build yours by letting the agent do its real job once while you watch, and add what it was refused and needs.

### 1.4 MCP servers

Terminal agents find Agent Console's tools through Claude Code's own configuration. Without this, sessions cannot send messages to each other or set timers.

```bash
claude mcp add --scope user --transport http agent-console http://localhost:6340/mcp
```

Use the port of your server. For a fixed set that users cannot change, Claude Code reads `managed-mcp.json` ([documentation](https://code.claude.com/docs/en/managed-mcp)); other servers that users add are then not loaded, so Agent Console has to be in that file too.

If a repository has a `.mcp.json`, Claude Code asks before it connects those servers, and `denyInsteadOfPrompting` does not cover that question. Approve the ones you need by name with `enabledMcpjsonServers` in `~/.claude/settings.json`.

The tools can be missing right after an agent has started. A first prompt that needs them should say to try again for about a minute.

### 1.5 Fix the version

Set `DISABLE_AUTOUPDATER` to `1` in the `env` of the settings, and update on purpose: a new version can bring a new question.

### 1.6 Check the model for longer than one call

Enable the models at your provider first. One successful call is not proof: access that is not fully enabled can work a few times and be refused minutes later. The agent's process stays alive then, so nothing in the log of Agent Console shows it. Let an agent work for about ten minutes before you rely on it.

## 2. Start

Set `AGENT_CONSOLE_BOOTSTRAP_FILE`. Run once with `AGENT_CONSOLE_BOOTSTRAP_DRY_RUN=1`: the log says what would be created, and the bootstrap writes nothing. The rest of the server starts as usual and can write to its data directory. Then remove that variable and start again.

In each session's prompts:

- `prompts.onCreate` is the first instruction, delivered once.
- `prompts.onRestart` is sent after each server restart to a session that is running, and after the server starts an ended agent again (section 4). A paused session does not get it, and a failed send is not repeated (section 3). Without this prompt, an agent that was in the middle of something waits for the next timer or message. It can arrive more than once, so write "if it is not done yet" where a repetition would hurt.

## 3. Check before you leave it alone

1. The log has `Bootstrap: start report` and `Bootstrap: sessions report`, and no `Bootstrap: config rejected`. Look for `Bootstrap: entry failed`, `Bootstrap: entry skipped` and `Bootstrap: entry deferred` too: both reports are written even when a part was not set up.
2. If a session has `orchestrator: true`, the log has neither `Bootstrap: orchestrator mark failed` nor `Bootstrap: orchestrator mark absent, not changed`. The mark is not tried again at a later start; let the agent of that session call `set_orchestrator_session`.
3. Every session has acted on its first prompt. A session shown as "asking" is waiting for a person: see section 1.
4. A message from one session to another arrives (section 1.4).
5. Stop the server normally and start it again: every session comes back and acts on `prompts.onRestart`. For one that does not, look for `Bootstrap: restart prompt skipped, session is not running` and `Bootstrap: restart prompt failed`.
6. A call that is not on your list is refused, and the agent goes on.

## 4. What to watch

Write the server's log to a place where a pattern can raise an alarm.

| In the log | Meaning |
|---|---|
| `Bootstrap: config rejected` | The config was not applied at all |
| `event: "agent_worker_exited"` | An agent ended although nobody stopped it. Match the `event` only: after a kill, `signal` is `null` and `exitCode` is 137. In a session of the config the server starts it again (see the next rows) |
| `event: "agent_worker_relaunched"` | The server started the ended agent of a config session again; `attempt` counts the starts of the series |
| `event: "agent_worker_relaunch_skipped"` | The server left an ended agent of a config session down because a person had typed into it just before (`reason: "recent-input"`) |
| `event: "agent_worker_relaunch_gave_up"` | It stays down: three starts did not keep it up (`reason: "limit"`), or its command cannot run (`reason: "cannot-run"`). Start it by hand |
| `event: "agent_worker_relaunch_still_given_up"` | An agent the server had given up on ran and ended again within ten minutes; it stays down |
| `event: "agent_worker_restart_notice"` | What happened to `prompts.onRestart` after a start by the server: `outcome` is `sent`, `queued` (a later line says `sent`), `skipped` or `failed` |
| `event: "agent_worker_waiting"` | An agent has been waiting for a person (a permission prompt or a question) for 5 minutes; the line repeats every further 5 minutes. Answer it in the session's terminal. `startupQuestion: true` marks a question asked at start-up. The line follows what the server reads on the screen, so an agent without prompt patterns, or one stopped for another reason such as an expired sign-in, does not give it |
| `event: "agent_worker_waiting_ended"` | A wait that was reported is over: `ended` says whether the agent's state changed (`state-changed`) or its terminal ended (`terminal-ended`). It is an info line, so the log level must include info |
| `event: "managed_worker_recreated"` | Someone had deleted the agent worker of a config session; the server created it again (within about a minute). It starts a new conversation and gets `prompts.onRestart` |
| `event: "managed_worker_recreate_gave_up"` | It stays deleted: three new workers in a row did not last (`reason: "limit"`), or the entry's agent no longer exists (`reason: "agent-unresolved"`) |
| `event: "managed_worker_recreate_skipped"` | It stays deleted for now: the entry's repository is not registered (`reason: "repository-not-registered"`). Logged once until that changes |
| `event: "managed_timer_recreated"` | A deleted timer of the config was created again. To stop a timer, remove it from the config and restart |
| `event: "managed_timer_recreate_failed"` | A timer of the config could not be created; `reason` says why. Logged once per change of reason |
| `event: "managed_session_recreated"` | Someone had deleted a session of the config, and the server created it again (`decision: "recreate"`, a new conversation with `prompts.onCreate`) or took over another session on its branch (`decision: "adopt"`). `decision: "create"` is the first creation of an entry that the server start could not complete. To keep one stopped, pause it; to remove it, remove it from the config, restart the server, then delete it |
| `event: "managed_session_recreate_gave_up"` | It stays deleted: the limit of two creations in 24 hours is reached (a creation counts when it made a session, or when that cannot be read). The server tries again once 24 hours have passed since the first of the two |
| `event: "managed_session_recreate_failed"` | It stays deleted for now: a creation made nothing (`errorName`). The server tries again after 1, 5 and 15 minutes, then every hour. Logged once per change of reason |
| `event: "managed_session_recreate_blocked"` | It stays deleted for now: something is in the way, and `reason` says what. The server tries again after 1, 5 and 15 minutes, then every hour. Logged once per change of reason |
| `event: "managed_session_recreate_skipped"` | It stays deleted for now: the entry's repository is not registered |
| `event: "managed_child_message_failed"` | A child session was linked to its parent's new session but could not be told |
| `event: "managed_child_link_not_updated"` | A child session still names another parent than its parent's new session; its reports may not arrive |
| `event: "session_paused_at_start"` | A session was not resumed at start, usually because its folder is not visible. The server resumes a session of the config itself once the folder is visible again (within about a minute) |
| `event: "managed_session_resumed"` | The server resumed a session of the config that it had paused |
| `event: "managed_session_resume_gave_up"` | It stays paused: three resumes in a row failed. Resume it in the UI, or restart the server |
| `event: "managed_session_folder_recreated"` | The worktree folder of a session of the config was removed and the server created it again from its branch. What was not committed is gone |
| `event: "managed_session_folder_not_recreated"` | A lost folder was not created again; `reason` says why, and the [design](design/bootstrap-config.md#a-lost-folder) says what to do |
| `event: "managed_session_folders_all_away"` | No folder of any session of the config can be seen, so none is created. Check the disk that holds the worktrees |
| `event: "agent_started_fresh_without_prompt"` | An agent started without its old conversation and without its first prompt |

`close_session`, `remove_worktree`, `pause_session` and `resume_session` refuse a session that the config declares once the start-up session pass has returned, while the REST routes are unchanged and do not tell an agent from a person (where else the refusal does not hold, such as for about a minute after a failed read in that pass: [known limits](design/bootstrap-config.md#10-known-limits)). A person still can, in the UI. To stop one for good, remove it from the config file, restart the server (which reads the file only at start-up), **and then** delete or pause it in the UI.

The log does not show an agent that runs without getting anywhere. For a job that repeats, let the agent send a sign to a place outside the server each time it has finished, and raise an alarm when the sign stays away.

### An agent that is stuck

When a child agent's process is alive but makes no progress, its parent session (or the repository's designated Orchestrator) can restart it with the MCP tool `restart_agent`. It continues its conversation if it had one; if it was still at its first prompt, send that again. It does not help in these cases:

- The agent is showing a question. The restart is refused; a person answers in the UI.
- The agent had its first prompt typed but had written no conversation yet. It starts fresh, without that prompt; send it again.
- A message sent to it shortly before the restart may not have been processed: send again what matters.
- The server does not confirm that the old process ended, and a restart does not reset a start that the server had given up on.

The full list is in [the design](design/session-worker-design.md#restarting-one-other-sessions-agent-restart_agent).

## 5. Restart, backup and restore

- Stop the server normally whenever you can.
- Take a copy of the data directory while the server is stopped and no other program has its database open, and copy all of it (`data.db` may have `-wal`, `-shm` or `-journal` files beside it). To put a copy back, the same applies, and side files left from before must go first: [restoring a backup](multi-user-setup-guide.md#restoring-a-backup).
- While the server is stopped, do not open its database under another account, not even to read: that can leave files the server cannot write, and it then does not start ([other processes](multi-user-setup-guide.md#other-processes)).
- Keep the worktrees and the data directory together. A session whose folder is not visible at start is paused, not deleted; attach the folder and resume it. A session of the config is resumed by the server once the folder is visible; one that a person or an agent paused stays paused.
- While the server runs, a removed worktree folder of a session of the config is created again from its branch, after about a minute. The session's terminals end and start again. The repository's pause and resume commands run only when the repair itself paused the running session; a session the server had already paused, or a repair continued after a server restart, runs no resume command. Uncommitted and ignored files are not brought back. Not measured: a real CLI finding its conversation in the folder created again, and multi-user mode.
- After starting from a copy in a new container or on a new machine, process ids stored in the copy are ignored.
- When the server gives up on a session of the config, cannot create one for 20 minutes, or an agent waits at a start-up question, look in the TODO list; the parent session, or an Orchestrator session of the repository, gets one message too ([what is told](design/bootstrap-config.md#telling-a-person)). Nothing leaves the server.

## 6. What this does not cover

- An agent that runs but gets nothing done, for example at a usage limit or when its model is refused, is not noticed (section 4).
- An expired sign-in needs a person.
- Agents other than Claude Code have their own first screens and permission settings.
