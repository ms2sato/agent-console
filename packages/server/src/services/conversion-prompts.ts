/**
 * The built-in messages the ownership conversion sends to an agent. Not user
 * configurable (spec: docs/design/shared-orchestrator-session.md, "Messages to
 * the agent").
 */

/** Sent once, after a conversion that carried the conversation over. */
export function composeConversionCompleteMessage(sharedUsername: string): string {
  return `The conversion is complete. You now run as the repository's shared account ${sharedUsername}. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).`;
}

/** Sent once, when a conversion the agent was asked to prepare for was rolled back. */
export const CONVERSION_ROLLED_BACK_MESSAGE =
  'The conversion could not be completed — the conversation could not be safely carried over, so it has been rolled back. You are still running as the previous owner. Restart what you stopped before preparing to convert, and recreate any conditional wakeups that were deleted for it.';
