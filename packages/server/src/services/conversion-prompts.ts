/**
 * The built-in messages the ownership conversion sends to an agent. Not user
 * configurable (spec: docs/design/shared-orchestrator-session.md, "Messages to
 * the agent").
 */

/** Sent once, after a conversion that carried the conversation over. */
export function composeConversionCompleteMessage(sharedUsername: string): string {
  return `The conversion is complete. You now run as the repository's shared account ${sharedUsername}. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).`;
}

/** Sent once, when a prepare starts. */
export const CONVERSION_PREPARE_MESSAGE = `A conversion to a shared session may happen, but it can still be cancelled or rolled back at any point — nothing is final yet. Please prepare reversibly:
1. For each background process you plan to stop (dev servers, long-running commands, subagents), first note in the memo how to restart it, then stop it. Only stop processes — do not delete files, data, branches, or uncommitted work, and do not run anything destructive or irreversible.
2. For each conditional wakeup you plan to delete, first note its full parameters in the memo, then delete it using your own tool calls.
3. If something cannot be stopped reversibly, leave it running and say so — in your reply and in the memo.

You do not need to write a full summary — your conversation continues either way, whether this proceeds, is cancelled, or has to roll back. Just keep enough of a record in the memo to restart or recreate exactly what you stopped or deleted.

When you are done, always reply in full, even if there was nothing to do:
1. What you stopped or deleted, one line each, or 'Nothing was stopped or deleted.'
2. What you left running and why, or 'Nothing was left running.' Put these records in the memo under the heading 'Stopped and deleted (for restart)'.
End your reply with this line on its own: Ready for the conversion.`;

/** Sent each time a person asks again during a prepare. The server never reads the reply. */
export const CONVERSION_REMINDER_MESSAGE =
  'Please reply now to the prepare request in the form it asked for, in full, ending with the line: Ready for the conversion.';

/** Sent once, when a prepare is cancelled. */
export const CONVERSION_CANCELLED_MESSAGE =
  'The conversion was cancelled. Restart what you stopped before preparing to convert, and recreate any conditional wakeups that were deleted for it.';

/**
 * Sent once, when the agent was asked to prepare and the conversion did not
 * complete after the pause. It states the resulting state and never the cause.
 */
export function composeConversionNotCompletedMessage(previousOwnerUsername: string): string {
  return `The move of this session to the shared account was not completed. You are still running as ${previousOwnerUsername}. Restart what you stopped while preparing for it, and recreate any conditional wakeups you deleted for it (see 'Stopped and deleted (for restart)' in the memo), then continue the work.`;
}
