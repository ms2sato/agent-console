---
name: security-labels
description: Project-specific values for labelling security PRs and Issues in agent-console. The procedure itself belongs to the security-labels plugin from ca-skills; this file adds which agent-console features reach many users at once, who confirms a severity, and how due dates are treated. Use when asked to add the security label or to pick a severity.
wrapper-of: security-labels@ca-skills
user_invocable: true
---

# Security labels (agent-console wrapper)

## Prerequisite: the plugin

```
/plugin marketplace add CircleAround/ca-skills
/plugin install security-labels@ca-skills
```

Read the plugin's `SKILL.md` first, then apply the project values below. Where the two disagree, this file wins, except that it never turns a due date into a deadline (people decide that).

## Features that reach many users at once

agent-console is a shared multi-user host: one server process acts for every user. A defect in any of these reaches every user on the host, not one person, so start from `sec:high` when such a path is reachable and weaken only with a stated reason.

| Feature | Where in agent-console | Why it reaches many users |
|---|---|---|
| Login and session authentication | `AUTH_MODE=multi-user` login, the session JWT, `UserMode.authenticate()` | Every request passes through it |
| Privilege elevation | `packages/server/src/services/privilege-elevation.ts` (`runAsUser` / `spawnAsUser`) and every caller | The server can act as any user on the host; a bypass is a takeover of every account |
| MCP endpoint authorization | `/mcp`, MCP tokens, per-caller tool filtering | Agents of every user call it; a gap lets one session act on another's |
| Inbound webhooks | inbound webhook routes and their signature check | Reachable from outside the host |
| Shared sessions and shared accounts | `shared-orchestrator-session.md`; sessions owned by a shared account | The whole team operates them; a process or file left by one identity affects everyone |
| App-wide broadcast | `/ws/app` | Every connected browser receives it |
| Repository hooks and setup commands | commands run on worktree creation, run elevated | Run as the session owner for every new worktree |

## Roles and handling

| Item | Value |
|---|---|
| Confirms a severity | The repository owner |
| Due dates | Guidance only, as in the plugin; the owner decides order and timing |
| Public repository | Yes: never write exploit steps in a body, comment or commit message |
| Labels created | 2026-12-12 (`security`, `sec:high`, `sec:medium`, `sec:low`) |

## Notes from this repository

- The team members on the host are trusted (owner, 2026-12-04). A path that needs a logged-in team member is therefore at most `sec:medium` unless it chains with something reachable from outside or crosses into the elevation path.
- First application: #2393 (a condition-check process of the previous owner can survive a session ownership conversion), `sec:medium`: only a logged-in owner of the session triggers it, and the effect stays in that session's worktree.
