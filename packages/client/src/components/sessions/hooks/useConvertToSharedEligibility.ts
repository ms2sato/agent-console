import { useQuery } from '@tanstack/react-query';
import type { Session } from '@agent-console/shared';
import { fetchRepositories } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { repositoryKeys } from '../../../lib/query-keys';
import { canConvertToShared } from '../convertToShared';

/** Whether the viewer is offered the conversion of this session, and to which account. */
export function useConvertToSharedEligibility(session: Session | undefined, repositoryId: string) {
  const { currentUser } = useAuth();

  // Only look the repository up when the cheap conditions already hold. The
  // query is the one the sidebar and dashboard share, so it is usually cached.
  const isOwnPersonalWorktreeSession =
    session?.type === 'worktree' && !session.isShared && !!currentUser && session.createdBy === currentUser.id;
  const { data: repositoriesData } = useQuery({
    queryKey: repositoryKeys.all(),
    queryFn: fetchRepositories,
    enabled: isOwnPersonalWorktreeSession,
  });
  const sharedAccountUsername =
    repositoriesData?.repositories.find((r) => r.id === repositoryId)?.sharedAccountUsername ?? null;
  const canConvert = canConvertToShared({
    session,
    currentUserId: currentUser?.id,
    repositorySharedAccountUsername: sharedAccountUsername,
  });

  return { canConvert, sharedAccountUsername };
}
