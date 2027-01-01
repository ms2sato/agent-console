import { useSessionDataContext } from '../../contexts/root-contexts';

export const MANAGED_SESSION_DELETE_NOTICE =
  "This session is declared in the server's config file, so the server creates it again shortly after it is deleted, with a new conversation (at most twice in 24 hours). To stop it for now, pause it. To remove it for good, remove it from the config file, restart the server, then delete it.";

/**
 * Shown wherever a person can delete a session (or its worktree). Renders
 * nothing unless the session is declared in the server's config.
 */
export function ManagedSessionNotice({ managedByConfig }: { managedByConfig: boolean | undefined }) {
  if (!managedByConfig) return null;
  return <p className="my-3 text-left text-sm text-yellow-400">{MANAGED_SESSION_DELETE_NOTICE}</p>;
}

/** Deleting a worktree deletes every session at its path, so any one of them counts. */
export function useHasManagedSessionAt(worktreePath: string): boolean {
  const { sessions } = useSessionDataContext();
  return sessions.some((s) => s.locationPath === worktreePath && s.managedByConfig);
}
