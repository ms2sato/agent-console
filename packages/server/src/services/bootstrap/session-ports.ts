/**
 * The real implementations of the ports the bootstrap's session pass uses (`BootstrapSessionDeps`):
 * the thin glue between the pass's rules and the server's session, repository, worktree and timer
 * services. It holds no rule of its own.
 */
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { gitRefExists } from '../../lib/git.js';
import type { BootstrapBindingRepository } from '../../repositories/bootstrap-binding-repository.js';
import type { SessionRepository } from '../../repositories/session-repository.js';
import type { AgentDirectory } from '../agent-directory.js';
import type { RepositoryManager } from '../repository-manager.js';
import type { SessionManager } from '../session-manager.js';
import type { UserMode } from '../user-mode.js';
import type { WorktreeService } from '../worktree-service.js';
import type { CreateWorktreeWithSessionFn } from '../worktree-creation-service.js';
import type { BootstrapSessionDeps } from './apply-sessions.js';

/** The base branch used when neither the entry nor the repository names one (as `delegate_to_worktree`). */
const FALLBACK_BASE_BRANCH = 'main';

export interface BootstrapSessionPortsSource {
  bindings: BootstrapBindingRepository;
  sessionRepository: Pick<SessionRepository, 'findAllSessionRefs' | 'findSessionRefsByRepositoryId'>;
  sessionManager: SessionManager;
  repositoryManager: Pick<RepositoryManager, 'getRepository' | 'addOrchestratorSession'>;
  agentDirectory: Pick<AgentDirectory, 'resolve'>;
  worktreeService: WorktreeService;
  userMode: Pick<UserMode, 'authenticate'>;
  timerManager: BootstrapSessionDeps['timers'];
  createWorktreeWithSession: CreateWorktreeWithSessionFn;
  now?: () => Date;
}

export function createBootstrapSessionDeps(source: BootstrapSessionPortsSource): BootstrapSessionDeps {
  const { sessionRepository, sessionManager, worktreeService } = source;

  return {
    bindings: source.bindings,
    repositories: {
      getRepository: (id) => source.repositoryManager.getRepository(id),
      addOrchestratorSession: (repositoryId, sessionId) =>
        source.repositoryManager.addOrchestratorSession(repositoryId, sessionId),
    },
    sessions: {
      // The row, not the in-memory session: a paused, orphaned or unreadable session still exists.
      sessionExists: async (sessionId) => (await sessionRepository.findAllSessionRefs()).some((ref) => ref.id === sessionId),
      findIdsByBranch: async (repositoryId, branch) =>
        (await sessionRepository.findSessionRefsByRepositoryId(repositoryId))
          .filter((ref) => ref.worktreeId === branch)
          .map((ref) => ref.id),
      getLiveSession: (sessionId) => sessionManager.getSession(sessionId),
    },
    branchExists: (repoPath, branch) => gitRefExists(`refs/heads/${branch}`, repoPath),
    resolveAgent: (agentId, repository) => {
      if (agentId === undefined) {
        return { ok: true, agentId: repository.defaultAgentId ?? CLAUDE_CODE_AGENT_ID };
      }
      const resolution = source.agentDirectory.resolve({ agentId });
      if (!resolution.ok) return { ok: false };
      return resolution.entry.kind === 'terminal'
        ? { ok: true, agentId: resolution.entry.agent.id }
        : { ok: true, embeddedAgentId: resolution.entry.agent.id };
    },
    createSession: async (input) => {
      // The session belongs to the server's own user (single-user mode only, B3).
      const owner = source.userMode.authenticate(() => undefined);
      if (owner === null) return { ok: false, reason: 'the server user could not be resolved' };
      // Reusing the old branch: no base branch at all (`git worktree add <path> <branch>`), so git cannot
      // create or move a branch, and no fetch. A new branch starts from the entry's, else the default one.
      const baseBranch = input.reuseBranch === true
        ? undefined
        : (input.baseBranch ?? (await worktreeService.getDefaultBranch(input.repoPath)) ?? FALLBACK_BASE_BRANCH);
      const result = await source.createWorktreeWithSession(
        {
          repoPath: input.repoPath,
          repoId: input.repositoryId,
          setupCommand: input.setupCommand,
          branch: input.branch,
          baseBranch,
          useRemote: input.reuseBranch !== true,
          agentId: input.agentId,
          embeddedAgentId: input.embeddedAgentId,
          model: input.model,
          initialPrompt: input.initialPrompt,
          title: input.title,
          autoStartSession: true,
          context: {
            createdBy: owner.id,
            ...(input.parent !== undefined
              ? { parentSessionId: input.parent.sessionId, parentWorkerId: input.parent.workerId }
              : {}),
          },
          requestUsername: owner.username,
        },
        sessionManager,
        worktreeService,
      );
      if (!result.success || result.session === undefined) return { ok: false };
      return { ok: true, sessionId: result.session.id };
    },
    timers: source.timerManager,
    now: source.now ?? (() => new Date()),
  };
}
