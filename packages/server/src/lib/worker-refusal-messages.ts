/**
 * The refusal returned by every entry that takes an explicit notification
 * target which `canReceiveNotifications` rejects.
 */
export function notificationTargetRefusal(workerId: string, sessionId: string): string {
  return `Worker ${workerId} in session ${sessionId} cannot receive notifications: requires an agent or embedded-agent worker`;
}
