/**
 * Where the settings findings behind a refused repository hook command are
 * recorded. A hook command knows the OS account it runs as and, sometimes, the
 * session that asked for it, so the account is mapped back to its user here.
 */
import type { UserRepository } from '../repositories/user-repository.js';
import type { SandboxSettingsCheck } from './sandbox-settings-check.js';
import type { HookRefusalReporter } from './worktree-service.js';

export function hookRefusalReporter(
  check: Pick<SandboxSettingsCheck, 'reportRefusal'>,
  userRepository: Pick<UserRepository, 'findByUsername'>,
): HookRefusalReporter {
  return (findings, { originSessionId, username }) =>
    check.reportRefusal(
      'other',
      async () => {
        const userId = (await userRepository.findByUsername(username))?.id ?? null;
        return { username, sessionId: originSessionId, sessionOwnerUserId: userId, actingUserId: userId };
      },
      findings,
    );
}
