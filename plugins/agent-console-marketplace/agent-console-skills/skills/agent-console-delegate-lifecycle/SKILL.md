---
name: agent-console-delegate-lifecycle
description: Pause and resume delegates you started on AgentConsole with delegate_to_worktree, so an idle delegate holds no memory or process while it waits on a human, a review, or CI.
---

This skill assumes `agent-console-usage` -- read that one first if you have not. This skill is for a session that started one or more delegates with `delegate_to_worktree` and is tracking them.

## 1. When to pause a delegate

Pause when the next move is on a human's side: waiting for a merge, a decision, a production step, or work scheduled for later. Do not pause a delegate that is still working, or one waiting on an answer from you -- `pause_session` interrupts a turn in progress, so pausing a working delegate throws its own turn away.

## 2. Before you pause: check for an unanswered question

Read the delegate's last message to you before pausing it. If it contains a question for you, answer it first -- otherwise the delegate is paused mid-conversation, waiting for an answer that never comes.

## 3. What wakes a delegate back up

Nothing wakes a paused delegate automatically. You decide when to call `resume_session`, typically on one of: a PR review comment or requested change, a CI failure, or a reply from a human. A webhook event addressed to a paused delegate is still saved (delivered as a digest on the next resume) -- it does not resume the delegate by itself.

## 4. The order: send, then resume

When you have work for a paused delegate, call `send_session_message` first, then `resume_session`. In that order, the message arrives in the resume digest, which already waits for the delegate to be ready. Reversed, the message can race the delegate reaching its prompt.

## 5. Seeing paused delegates in your list

Rebuild your list with `list_sessions { includePaused: true }` rather than relying on a summary of the conversation so far or your own memory of who is still running. This also shows a delegate a human paused from the UI.

## 6. Current limit: removing a paused delegate

As of this writing, `remove_worktree` and `close_session` do not reach a paused session -- resume it first, then remove it. (Delete this section once AgentConsole's own tools reach a paused session directly; do not leave it as a stale note.)
