import type { UserRepository } from '../repositories/user-repository.js';
import { resolveRequestUsername } from '../services/resolve-spawn-username.js';

/**
 * The account that runs git in a session's directory for a REST request: the
 * session's account, or the requester when the session has no resolvable one.
 * See docs/design/multi-user-shared-setup.md "Who Runs git in a Session's
 * Directory".
 */
export async function resolveSessionGitUsername(
  session: { id: string; createdBy?: string },
  userRepository: UserRepository | null,
  requesterUsername: string,
  toolName: string,
): Promise<string> {
  const sessionUsername = await resolveRequestUsername(session.createdBy, userRepository, {
    toolName,
    sessionId: session.id,
  });
  return sessionUsername ?? requesterUsername;
}
