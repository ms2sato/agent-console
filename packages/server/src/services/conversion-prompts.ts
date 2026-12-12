/**
 * The built-in messages the ownership conversion sends to an agent. Not user
 * configurable (spec: docs/design/shared-orchestrator-session.md, "Messages to
 * the agent").
 */

/** Sent once, after a conversion that carried the conversation over. */
export function composeConversionCompleteMessage(sharedUsername: string): string {
  return `The conversion is complete. You now run as the repository's shared account ${sharedUsername}. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).`;
}

/**
 * Sent once, when a conversion the agent was asked to prepare for was rolled
 * back. It states the resulting state and never the cause.
 */
export function composeConversionRolledBackMessage(previousOwnerUsername: string): string {
  return `The move of this session to the shared account was not completed and has been undone. You are still running as ${previousOwnerUsername}, and this conversation is unchanged.`;
}
