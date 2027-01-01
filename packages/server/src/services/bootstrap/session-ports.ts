/**
 * The real implementations of the ports the bootstrap's session pass uses (`BootstrapSessionDeps`):
 * the thin glue between the pass's rules and the server's session, repository, worktree, notification and
 * timer services. It holds no rule of its own.
 */
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { stat } from 'node:fs/promises';
import { canonicalPath } from '../../lib/canonical-path.js';
import { gitRefExists } from '../../lib/git.js';
import type { BootstrapBindingRepository } from '../../repositories/bootstrap-binding-repository.js';
import type { SessionRepository } from '../../repositories/session-repository.js';
import type { AgentDirectory } from '../agent-directory.js';
import type { InterSessionMessageService } from '../inter-session-message-service.js';
import { sendSessionMessage } from '../session-message.js';
import type { RepositoryManager } from '../repository-manager.js';
import type { SessionManager } from '../session-manager.js';
import type { UserMode } from '../user-mode.js';
import type { WorktreeService } from '../worktree-service.js';
import type { CreateWorktreeWithSessionFn } from '../worktree-creation-service.js';
import type { BootstrapSessionDeps, RestartNoticeCause } from './apply-sessions.js';

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether any session, running or paused, is located at `path` (compared by canonical path). */
async function sessionExistsAtPath(sessionManager: SessionManager, path: string): Promise<boolean> {
  const wanted = await canonicalPath(path);
  const sessions = [...sessionManager.getAllSessions(), ...(await sessionManager.getAllPausedSessions())];
  for (const session of sessions) {
    if ((await canonicalPath(session.locationPath)) === wanted) return true;
  }
  return false;
}

/** The summary of a restart prompt notice, by what caused it; the operator's text is its `prompt` field. */
const RESTART_PROMPT_SUMMARIES: Record<RestartNoticeCause, string> = {
  'server-restart':
    'Operator instruction from the bootstrap config (prompts.onRestart), sent because the server restarted. Carry out the instruction in prompt.',
  'agent-relaunch':
    'Operator instruction from the bootstrap config (prompts.onRestart), sent because the agent ended unexpectedly and was started again. Carry out the instruction in prompt.',
  'agent-recreate':
    "Operator instruction from the bootstrap config (prompts.onRestart), sent because the session's agent worker was deleted and created again. Carry out the instruction in prompt.",
};

/** The base branch used when neither the entry nor the repository names one (as `delegate_to_worktree`). */
const FALLBACK_BASE_BRANCH = 'main';

export interface BootstrapSessionPortsSource {
  bindings: BootstrapBindingRepository;
  sessionRepository: Pick<SessionRepository, 'findAllSessionRefs' | 'findSessionRefsByRepositoryId'>;
  sessionManager: SessionManager;
  interSessionMessageService: Pick<InterSessionMessageService, 'sendMessage'>;
  repositoryManager: Pick<RepositoryManager, 'getRepository' | 'addOrchestratorSession'>;
  agentDirectory: Pick<AgentDirectory, 'resolve'>;
  worktreeService: WorktreeService;
  userMode: Pick<UserMode, 'authenticate'>;
  timerManager: BootstrapSessionDeps['timers'];
  createWorktreeWithSession: CreateWorktreeWithSessionFn;
  now?: () => Date;
}

/** The restart notice port: it needs the session manager's notification delivery and nothing else. */
export function createRestartNotices(
  sessionManager: Pick<SessionManager, 'deliverWorkerNotification'>,
): BootstrapSessionDeps['notices'] {
  return {
    deliverRestartNotice: (sessionId, workerId, sessionKey, prompt, cause, onSubmitted) =>
      sessionManager.deliverWorkerNotification(
        sessionId,
        workerId,
        {
          kind: 'internal-restart-prompt',
          tag: 'internal:restart-prompt',
          fields: { source: 'bootstrap', summary: RESTART_PROMPT_SUMMARIES[cause], prompt },
          intent: 'inform',
        },
        // A prompt still waiting from an earlier start is replaced by this one.
        { sourceId: `bootstrap:onRestart:${sessionKey}`, replaceSourceId: true, onSubmitted },
      ),
  };
}

/** The session message port: the path `send_session_message` uses, for a live or a paused target. */
export function createSessionMessagePort(
  sessionManager: Pick<SessionManager, 'deliverWorkerNotification' | 'getPathResolverForSessionId' | 'resolvePausedMessageTarget'>,
  interSessionMessageService: Pick<InterSessionMessageService, 'sendMessage'>,
): BootstrapSessionDeps['sendSessionMessage'] {
  return async ({ from, toSessionId, toWorkerId, content, noReply }) => {
    const resolver =
      sessionManager.getPathResolverForSessionId(toSessionId) ??
      (await sessionManager.resolvePausedMessageTarget(toSessionId))?.resolver;
    if (resolver === undefined) {
      return { ok: false, error: 'No data path for the target session', reason: 'not-found' };
    }
    const sent = await sendSessionMessage(
      { sessionManager, interSessionMessageService },
      { from, toSessionId, toWorkerId, content, resolver, ...(noReply ? { noReply } : {}) },
    );
    return sent.delivery;
  };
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
      initialPromptAttached: (sessionId, workerId) => sessionManager.initialPromptAttached(sessionId, workerId),
      activateEmbeddedAgentWorker: (sessionId, workerId) => sessionManager.activateEmbeddedAgentWorker(sessionId, workerId),
      findSession: async (sessionId) =>
        sessionManager.getSession(sessionId) ?? (await sessionManager.getPersistedSession(sessionId)) ?? undefined,
      setParentLink: (sessionId, link) => sessionManager.setParentLink(sessionId, link),
    },
    sendSessionMessage: createSessionMessagePort(sessionManager, source.interSessionMessageService),
    notices: createRestartNotices(sessionManager),
    branchExists: (repoPath, branch) => gitRefExists(`refs/heads/${branch}`, repoPath),
    locateOldWork: async (repository, branch) => {
      // Registered worktrees only (agent-console's worktree table) plus the main one, with the branch git
      // reports for each. A listing that failed says nothing, so it is not read as "nothing there".
      const { worktrees, pathStatus } = await worktreeService.listWorktrees(repository.path, repository.id);
      if (pathStatus !== 'ok') return { kind: 'blocked' };
      const holders = worktrees.filter((worktree) => worktree.branch === branch);
      if (holders.length > 1) return { kind: 'blocked' };
      const holder = holders[0];
      if (holder !== undefined) {
        if (holder.isMain || !(await isDirectory(holder.path)) || (await sessionExistsAtPath(sessionManager, holder.path))) {
          return { kind: 'blocked' };
        }
        return { kind: 'worktree', path: holder.path };
      }
      return (await gitRefExists(`refs/heads/${branch}`, repository.path)) ? { kind: 'branch' } : { kind: 'none' };
    },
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
      if (input.reuseWorktreePath !== undefined) {
        // The same session request `POST /api/sessions` makes, on the worktree that is still there.
        try {
          const session = await sessionManager.createSession(
            {
              type: 'worktree',
              repositoryId: input.repositoryId,
              worktreeId: input.branch,
              locationPath: input.reuseWorktreePath,
              agentId: input.agentId,
              embeddedAgentId: input.embeddedAgentId,
              model: input.model,
              initialPrompt: input.initialPrompt,
              title: input.title,
              parentSessionId: input.parent?.sessionId,
              parentWorkerId: input.parent?.workerId,
            },
            { createdBy: owner.id },
          );
          return { ok: true, sessionId: session.id };
        } catch {
          return { ok: false };
        }
      }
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
