/**
 * The bootstrap's session pass: make the listed sessions, their child sessions and their timers exist, and
 * send each running session that already existed its restart prompt.
 * Spec: docs/design/bootstrap-config.md (rules R1-R9, B3, and the PR 2 decisions of section 9).
 *
 * It runs after the repositories and endpoints pass, from `index.ts` once the server is listening (a
 * new agent calls the MCP server), and never throws. Nothing here updates an existing resource (R2),
 * except a child's link to a parent session that no longer exists (`relink-child.ts`); a failed entry is reported and skipped with what depends on it (R7). Under `dryRun` every decision is
 * computed from reads only (R8): no worktree, no row, no agent process.
 *
 * Every reason in a report is a fixed phrase naming keys at most (R9): a prompt, an action or the
 * details of a git error never reach a log line from here.
 */
import { nullIfSuperseded } from '../worker-manager.js';
import { canReceiveNotifications } from '@agent-console/shared';
import type { Repository, Session } from '@agent-console/shared';
import { createLogger } from '../../lib/logger.js';
import { toDeliveryStatus } from '../../lib/notification-delivery-status.js';
import type { WorkerNotificationResult } from '../session-manager.js';
import type { BootstrapBindingRepository } from '../../repositories/bootstrap-binding-repository.js';
import { buildMessageCallbackPrompt } from '../message-callback-prompt.js';
import {
  MAX_INTERVAL_SECONDS,
  MAX_TIMERS_PER_SESSION,
  MIN_INTERVAL_SECONDS,
  type TimerManager,
  type TimerSaveOutcome,
} from '../timer-manager.js';
import type { BootstrapHandoff, BootstrapRepositoryResult } from './apply.js';
import type {
  BootstrapChildSessionEntry,
  BootstrapSessionEntry,
  BootstrapTimerEntry,
} from './config.js';
import type { PassRecord } from './managed-session-keeper.js';
import { PARENT_WITHOUT_WORKER_REASON, findDeadParentLink, relinkChild } from './relink-child.js';
import {
  SESSIONS_REPORT_MESSAGE,
  buildBootstrapReport,
  logBootstrapReport,
  type BootstrapDecision,
  type BootstrapEntryResult,
  type BootstrapLogger,
  type BootstrapNotInConfig,
} from './report.js';

const defaultLogger = createLogger('bootstrap');

/** A first-time entry whose branch is already there: the operator's to delete, never the bootstrap's. */
const LEFTOVER_BRANCH_REASON =
  'a branch with this name already exists and no session uses it; delete the leftover branch and restart';
/** git refused to attach a worktree to the old branch (for example it is checked out elsewhere). */
const REUSE_REFUSED_REASON = 'the existing branch could not be attached to a new worktree';
/** The old worktree or branch is in a state that is not this entry's to reuse: nothing was changed. */
const REUSE_BLOCKED_REASON =
  'the old worktree or branch cannot be reused (checked out elsewhere, not recorded here, or a session already uses it)';
/** The session was made on its old worktree but the request failed. */
const WORKTREE_REUSE_REFUSED_REASON = 'a session could not be created on the old worktree';

/** What `createSession` is asked to make: one worktree session with its first prompt. */
export interface BootstrapCreateSessionInput {
  repositoryId: string;
  repoPath: string;
  setupCommand?: string | null;
  branch: string;
  baseBranch?: string;
  title?: string;
  agentId?: string;
  embeddedAgentId?: string;
  model?: string;
  initialPrompt?: string;
  /**
   * Attach the new worktree to the branch that already exists (`git worktree add <path> <branch>`):
   * never a new branch, never a reset, no base branch and no remote fetch. Set only when a re-created
   * session's old branch is still there.
   */
  reuseBranch?: boolean;
  /**
   * Create the session on this existing worktree (the old one, kept when its session was ended) instead
   * of making a worktree: the same session request `POST /api/sessions` makes, no git call, no setup
   * command.
   */
  reuseWorktreePath?: string;
  /** Set for a child session: the parent's session and agent worker. */
  parent?: { sessionId: string; workerId: string };
}

/**
 * Where the old session's work is, for an entry whose binding exists and whose session is gone (R4),
 * looked at in this order: a worktree that can take a new session, a local branch that nothing has
 * checked out, no branch at all, or something that cannot be reused.
 */
export type BootstrapOldWork =
  | { kind: 'worktree'; path: string }
  | { kind: 'branch' }
  | { kind: 'none' }
  | { kind: 'blocked' };

export type BootstrapResolvedAgent =
  | { ok: true; agentId?: string; embeddedAgentId?: string }
  | { ok: false };

/** What makes the restart prompt be sent: the server started again, or the keeper started or re-created an agent. */
export type RestartNoticeCause = 'server-restart' | 'agent-relaunch' | 'agent-recreate';

/** A running session as the pass needs to see it. */
export type BootstrapLiveSession = Pick<Session, 'id' | 'workers'>;

/** The parts of the server the session pass uses; the real ones are built in `session-ports.ts`. */
export interface BootstrapSessionDeps {
  bindings: BootstrapBindingRepository;
  repositories: {
    getRepository(id: string): Repository | undefined;
    addOrchestratorSession(repositoryId: string, sessionId: string): Promise<unknown>;
  };
  sessions: {
    /** Whether a session row exists in any state (running, paused, orphaned, unreadable). */
    sessionExists(sessionId: string): Promise<boolean>;
    /** The ids of the sessions of a repository whose worktree id is `branch`. */
    findIdsByBranch(repositoryId: string, branch: string): Promise<string[]>;
    /** The session when it is running, undefined when it is paused, orphaned or gone. */
    getLiveSession(sessionId: string): BootstrapLiveSession | undefined;
    /** Whether the current activation of the worker attached the session's initial prompt. */
    initialPromptAttached(sessionId: string, workerId: string): boolean;
    /** Starts the embedded agent of a new session (the entry point `delegate_to_worktree` uses). */
    activateEmbeddedAgentWorker(sessionId: string, workerId: string): Promise<void>;
    /** The session whether it is running or not; undefined when it cannot be read as a session. */
    findSession(sessionId: string): Promise<Session | undefined>;
    /** Writes a session's parent link, stored row first; false when it was not written. */
    setParentLink(sessionId: string, link: { parentSessionId: string; parentWorkerId: string }): Promise<boolean>;
  };
  /** A session message (`send_session_message`'s path) from one session to another's worker. */
  sendSessionMessage(params: {
    from: Session;
    toSessionId: string;
    toWorkerId: string;
    content: string;
    /** No reply instructions are given with the message. */
    noReply?: true;
  }): Promise<WorkerNotificationResult>;
  /** The carrier of a restart prompt: a notice to the worker that holds the text itself. */
  notices: {
    /**
     * Notifies the worker of the restart prompt, replacing one of the same session key that is still
     * waiting; `ok: false` when the notice is refused. `onSubmitted`: an agent worker's Enter was written.
     */
    deliverRestartNotice(
      sessionId: string,
      workerId: string,
      sessionKey: string,
      prompt: string,
      cause: RestartNoticeCause,
      onSubmitted?: () => void,
    ): Promise<WorkerNotificationResult>;
  };
  /** Whether a local branch of that name exists in the repository (a read). */
  branchExists(repoPath: string, branch: string): Promise<boolean>;
  /** R4: what is left of a deleted session's work (reads only). */
  locateOldWork(repository: Repository, branch: string): Promise<BootstrapOldWork>;
  resolveAgent(agentId: string | undefined, repository: Repository): BootstrapResolvedAgent;
  /** Create the worktree and the session; `ok: false` after the creation step's own rollback. */
  createSession(
    input: BootstrapCreateSessionInput,
  ): Promise<{ ok: true; sessionId: string } | { ok: false; reason?: string }>;
  timers: Pick<
    TimerManager,
    'getTimer' | 'listTimers' | 'createIntervalTimerWithSave' | 'deleteTimer' | 'deleteTimerAwaitingRow'
  >;
  now: () => Date;
}

/** A parent or a child session with its repository key resolved. */
export interface SessionNode {
  key: string;
  repository: string;
  entry: BootstrapSessionEntry | BootstrapChildSessionEntry;
  orchestrator: boolean;
}

export type SessionOutcome = BootstrapEntryResult & { kind: 'session' };

/** What the timer step needs: the pass's context, and the periodic check's for one entry. */
export interface TimerStepContext {
  deps: Pick<BootstrapSessionDeps, 'bindings' | 'timers' | 'now'> & {
    sessions: Pick<BootstrapSessionDeps['sessions'], 'getLiveSession'>;
  };
  dryRun: boolean;
  logger: BootstrapLogger;
  /** May the session still be added to? Asked right before a creation; absent means yes. */
  mayStillAddTo?: (sessionId: string) => boolean;
}

/** What deciding one entry's session needs. */
export interface SessionStepContext extends TimerStepContext {
  deps: BootstrapSessionDeps;
}

interface PassContext extends SessionStepContext {
  repositories: Map<string, BootstrapRepositoryResult>;
  entries: BootstrapEntryResult[];
  managed: PassRecord[];
}

interface EntryExtra {
  resourceId?: string;
  reason?: string;
  branchReused?: boolean;
  worktreeReused?: boolean;
  orchestratorMarkFailed?: boolean;
  embeddedActivationFailed?: boolean;
  restartPromptSent?: boolean;
  restartPromptQueued?: boolean;
  restartPromptSkipped?: boolean;
  restartPromptFailed?: boolean;
  parentLinkUpdated?: boolean;
  parentLinkWouldChange?: boolean;
  previousParentSessionId?: string;
  parentSessionId?: string;
  parentLinkFailed?: boolean;
  parentMessageFailed?: boolean;
}

function result(
  kind: 'session' | 'timer',
  key: string,
  decision: BootstrapDecision,
  extra: EntryExtra = {},
): BootstrapEntryResult {
  return {
    kind,
    key,
    decision,
    ...(extra.resourceId !== undefined ? { resourceId: extra.resourceId } : {}),
    ...(extra.branchReused === true ? { branchReused: true } : {}),
    ...(extra.worktreeReused === true ? { worktreeReused: true } : {}),
    ...(extra.orchestratorMarkFailed === true ? { orchestratorMarkFailed: true } : {}),
    ...(extra.embeddedActivationFailed === true ? { embeddedActivationFailed: true } : {}),
    ...(extra.restartPromptSent === true ? { restartPromptSent: true } : {}),
    ...(extra.restartPromptQueued === true ? { restartPromptQueued: true } : {}),
    ...(extra.restartPromptSkipped === true ? { restartPromptSkipped: true } : {}),
    ...(extra.restartPromptFailed === true ? { restartPromptFailed: true } : {}),
    ...(extra.parentLinkUpdated === true ? { parentLinkUpdated: true } : {}),
    ...(extra.parentLinkWouldChange === true ? { parentLinkWouldChange: true } : {}),
    ...(extra.previousParentSessionId !== undefined ? { previousParentSessionId: extra.previousParentSessionId } : {}),
    ...(extra.parentSessionId !== undefined ? { parentSessionId: extra.parentSessionId } : {}),
    ...(extra.parentLinkFailed === true ? { parentLinkFailed: true } : {}),
    ...(extra.parentMessageFailed === true ? { parentMessageFailed: true } : {}),
    ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
  };
}

function sessionResult(
  key: string,
  decision: BootstrapDecision,
  extra: EntryExtra = {},
): SessionOutcome {
  return { ...result('session', key, decision, extra), kind: 'session' };
}

/** The decisions that leave the entry with a session of its own. */
const MANAGED_DECISIONS: ReadonlySet<BootstrapDecision> = new Set(['create', 'recreate', 'adopt', 'exists']);

/** A parent that did not end well: its dependants are skipped (R7). */
function isFailedOrSkipped(decision: BootstrapDecision): boolean {
  return decision === 'failed' || decision === 'skipped';
}

function unexpected(kind: 'session' | 'timer', key: string, error: unknown): BootstrapEntryResult {
  const name = error instanceof Error ? error.name : 'unknown';
  return result(kind, key, 'failed', { reason: `unexpected error (${name})` });
}

/**
 * Write a session's or timer's binding. For a stale one (its resource is gone) the binding is pointed
 * at the new resource; when it has vanished in the meantime a new one is created instead. A failure is
 * logged by error name only (R9) and reported as `false`.
 */
async function writeBinding(
  ctx: TimerStepContext,
  kind: 'session' | 'timer',
  key: string,
  resourceId: string,
  stale: boolean,
): Promise<boolean> {
  const { deps } = ctx;
  try {
    const repointed = stale && (await deps.bindings.repoint(kind, key, resourceId));
    if (!repointed) await deps.bindings.create({ kind, key, resourceId, now: deps.now().toISOString() });
    return true;
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown';
    ctx.logger.warn({ kind, key, errorName }, 'Bootstrap: binding could not be written');
    return false;
  }
}

/** The mark is applied at creation only: an existing or adopted session that lacks it is left as it is, and said so. */
function noteAbsentMark(ctx: SessionStepContext, node: SessionNode, repositoryId: string | undefined, sessionId: string): void {
  if (!node.orchestrator || repositoryId === undefined) return;
  const marked = (ctx.deps.repositories.getRepository(repositoryId)?.orchestratorSessionIds ?? []).includes(sessionId);
  if (!marked) {
    ctx.logger.info({ kind: 'session', key: node.key, resourceId: sessionId }, 'Bootstrap: orchestrator mark absent, not changed');
  }
}

type RestartPromptFlags = Pick<
  EntryExtra,
  'restartPromptSent' | 'restartPromptQueued' | 'restartPromptSkipped' | 'restartPromptFailed'
>;

/**
 * Send the entry's restart prompt to its session, which existed before this start. A session that is not
 * running is left as it is. Never throws, so that the entry's decision and its dependants are unaffected;
 * a failure is logged by a fixed reason or an error name only (R9), and is not retried.
 */
async function sendRestartPrompt(node: SessionNode, sessionId: string, ctx: PassContext): Promise<RestartPromptFlags> {
  const { sessions, notices } = ctx.deps;
  const content = node.entry.prompts?.onRestart;
  if (content === undefined || content.trim() === '') return {};
  const fields = { kind: 'session', key: node.key, resourceId: sessionId };
  const failed = (why: { reason: string } | { errorName: string }): RestartPromptFlags => {
    ctx.logger.warn({ ...fields, ...why }, 'Bootstrap: restart prompt failed');
    return { restartPromptFailed: true };
  };

  try {
    const live = sessions.getLiveSession(sessionId);
    if (live === undefined) {
      ctx.logger.info(fields, 'Bootstrap: restart prompt skipped, session is not running');
      return { restartPromptSkipped: true };
    }
    const worker = live.workers.find(canReceiveNotifications);
    if (worker === undefined) return failed({ reason: 'session has no agent worker' });
    if (sessions.initialPromptAttached(sessionId, worker.id)) {
      ctx.logger.info(fields, 'Bootstrap: restart prompt skipped, this start delivered the initial prompt');
      return { restartPromptSkipped: true };
    }
    const delivered = await notices.deliverRestartNotice(sessionId, worker.id, node.key, content, 'server-restart');
    const status = toDeliveryStatus(delivered);
    if (!status.ok) return failed({ reason: 'the notice was refused' });
    // Recorded and delivered later: not yet something the worker took.
    return status.answer.delivery === 'delivered' ? { restartPromptSent: true } : { restartPromptQueued: true };
  } catch (error) {
    return failed({ errorName: error instanceof Error ? error.name : 'unknown' });
  }
}

type ParentLinkFlags = Pick<
  EntryExtra,
  | 'parentLinkUpdated'
  | 'parentLinkWouldChange'
  | 'previousParentSessionId'
  | 'parentSessionId'
  | 'parentLinkFailed'
  | 'parentMessageFailed'
>;

/**
 * Point a child session that existed before this start at its parent's current session, when the session
 * it is linked to is gone. Never throws, so that the entry's decision and its restart prompt are
 * unaffected. A dry run only reads.
 */
async function relinkStep(
  node: SessionNode,
  childId: string,
  parent: SessionOutcome | undefined,
  ctx: PassContext,
): Promise<ParentLinkFlags> {
  if (parent === undefined) return {};
  const { sessions, sendSessionMessage } = ctx.deps;
  const fields = { kind: 'session', key: node.key, resourceId: childId };
  const failed = (why: { reason: string } | { errorName: string }): ParentLinkFlags => {
    ctx.logger.warn({ ...fields, ...why }, 'Bootstrap: parent link not updated');
    return { parentLinkFailed: true };
  };

  try {
    const child = await sessions.findSession(childId);
    if (child === undefined) return failed({ reason: 'session could not be read' });
    const dead = await findDeadParentLink(child, parent.resourceId, sessions.sessionExists);
    if (dead === null) return {};
    if (ctx.dryRun) {
      // A parent that exists is checked as the real run checks it; one that would be created has no id yet.
      if (parent.resourceId !== undefined) {
        const current = await sessions.findSession(parent.resourceId);
        if (current === undefined) return failed({ reason: 'parent session could not be read' });
        if (!current.workers.some(canReceiveNotifications)) return failed({ reason: PARENT_WITHOUT_WORKER_REASON });
      }
      return {
        parentLinkWouldChange: true,
        previousParentSessionId: dead,
        ...(parent.resourceId !== undefined ? { parentSessionId: parent.resourceId } : {}),
      };
    }
    const parentSession = parent.resourceId === undefined ? undefined : await sessions.findSession(parent.resourceId);
    if (parentSession === undefined) return failed({ reason: 'parent session could not be read' });

    const outcome = await relinkChild(child, parentSession, {
      sessionExists: sessions.sessionExists,
      setParentLink: sessions.setParentLink,
      sendSessionMessage,
    });
    switch (outcome.kind) {
      case 'unchanged':
        return {};
      case 'failed':
        return failed(outcome.why);
      case 'relinked': {
        const written = {
          parentLinkUpdated: true,
          previousParentSessionId: outcome.previousParentSessionId,
          parentSessionId: parentSession.id,
        };
        if (outcome.messageFailure === undefined) return written;
        ctx.logger.warn(
          { ...fields, parentSessionId: parentSession.id, ...outcome.messageFailure },
          'Bootstrap: parent message not sent',
        );
        return { ...written, parentMessageFailed: true };
      }
      default: {
        const _exhaustive: never = outcome;
        throw new Error(`Unhandled relink outcome: ${JSON.stringify(_exhaustive)}`);
      }
    }
  } catch (error) {
    return failed({ errorName: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * One entry of the start-up pass: the entry's session is decided by {@link ensureEntrySession}; what only
 * a server start does to a session that was already there (the link of a child, the restart prompt) follows.
 */
async function applySession(node: SessionNode, parent: SessionOutcome | undefined, ctx: PassContext): Promise<SessionOutcome> {
  const { key } = node;

  const repositoryResult = ctx.repositories.get(node.repository);
  if (repositoryResult === undefined || isFailedOrSkipped(repositoryResult.decision)) {
    return sessionResult(key, 'skipped', { reason: `repository "${node.repository}" failed` });
  }
  if (parent !== undefined && isFailedOrSkipped(parent.decision)) {
    return sessionResult(key, 'skipped', { reason: `parent session "${parent.key}" failed` });
  }

  const outcome = await ensureEntrySession(node, parent, repositoryResult.resourceId, ctx);
  const sessionId = outcome.resourceId;
  if (sessionId === undefined || (outcome.decision !== 'exists' && outcome.decision !== 'adopt')) return outcome;

  // R2: a bound session that exists is left as it is, except for what follows.
  if (outcome.decision === 'exists') noteAbsentMark(ctx, node, repositoryResult.resourceId, sessionId);
  // The link first, so that the child is told before it gets its restart prompt.
  const parentLinkFlags = await relinkStep(node, sessionId, parent, ctx);
  const restartPrompt = outcome.decision === 'exists' && !ctx.dryRun ? await sendRestartPrompt(node, sessionId, ctx) : {};
  return sessionResult(key, outcome.decision, { resourceId: sessionId, ...parentLinkFlags, ...restartPrompt });
}

/** What a caller of {@link ensureEntrySession} is asked and told around the one creation it may make. */
export interface CreationHooks {
  /** Asked right before a session is created; false refuses it and the entry is `deferred`. */
  beforeCreate?(input: { reuseWorktreePath?: string }): boolean;
  /** Called as soon as a session is made, before anything else is done for it. */
  created?(sessionId: string): void;
}

/**
 * The decision for one entry's session: a bound session that exists is `exists`, else a session on the
 * branch is adopted, else one is created on the old worktree, the old branch or `baseBranch`, with its
 * binding, its Orchestrator mark and its embedded agent. The start-up pass and the session keeper both
 * call this; there is no second copy of the rule.
 */
export async function ensureEntrySession(
  node: SessionNode,
  parent: Pick<SessionOutcome, 'key' | 'resourceId'> | undefined,
  repositoryId: string | undefined,
  ctx: SessionStepContext,
  hooks: CreationHooks = {},
): Promise<SessionOutcome> {
  const { deps } = ctx;
  const { key, entry } = node;

  // R2: a bound session that exists in any state is left exactly as it is.
  const binding = await deps.bindings.find('session', key);
  if (binding !== null && (await deps.sessions.sessionExists(binding.resourceId))) {
    return sessionResult(key, 'exists', { resourceId: binding.resourceId });
  }
  // R4: a binding whose session is gone is handled like no binding, except for the decision name.
  const stale = binding !== null;

  if (repositoryId === undefined) {
    // Only a dry run gets here with a usable repository: it would be created, so no session of it exists yet.
    return ctx.dryRun
      ? sessionResult(key, stale ? 'recreate' : 'create')
      : sessionResult(key, 'failed', { reason: 'repository has no id' });
  }
  const repository = deps.repositories.getRepository(repositoryId);
  if (repository === undefined) {
    return sessionResult(key, 'failed', { reason: 'repository is no longer registered' });
  }

  const sameBranch = await deps.sessions.findIdsByBranch(repositoryId, entry.branch);
  if (sameBranch.length > 1) {
    return sessionResult(key, 'failed', { reason: 'more than one session uses this branch' });
  }
  if (sameBranch.length === 1) {
    const existingId = sameBranch[0]!;
    const holder = await deps.bindings.findByResource('session', existingId);
    if (holder !== null && holder.key !== key) {
      return sessionResult(key, 'failed', { reason: `already bound to session "${holder.key}"` });
    }
    const decision = 'adopt';
    if (ctx.dryRun) return sessionResult(key, decision, { resourceId: existingId });
    if (!(await writeBinding(ctx, 'session', key, existingId, stale))) {
      return sessionResult(key, 'failed', { reason: 'binding could not be written' });
    }
    noteAbsentMark(ctx, node, repositoryId, existingId);
    return sessionResult(key, decision, { resourceId: existingId });
  }

  const decision = stale ? 'recreate' : 'create';

  const agent = deps.resolveAgent(entry.agent, repository);
  if (!agent.ok) return sessionResult(key, 'failed', { reason: 'agent not found' });

  // No session uses the branch. With no binding, a branch that exists is somebody else's (R6): the entry
  // fails and the branch is untouched. With a binding (R4) the old work is reused, in this order: the
  // old worktree (its session was only ended), else the old branch (its worktree was deleted), else the
  // entry starts from `baseBranch` as the first time. Anything else is not this entry's to touch.
  let reuseBranch = false;
  let reuseWorktreePath: string | undefined;
  if (!stale) {
    if (await deps.branchExists(repository.path, entry.branch)) {
      return sessionResult(key, 'failed', { reason: LEFTOVER_BRANCH_REASON });
    }
  } else {
    const oldWork = await deps.locateOldWork(repository, entry.branch);
    if (oldWork.kind === 'blocked') return sessionResult(key, 'failed', { reason: REUSE_BLOCKED_REASON });
    if (oldWork.kind === 'worktree') reuseWorktreePath = oldWork.path;
    if (oldWork.kind === 'branch') reuseBranch = true;
  }
  const reuseExtra = { branchReused: reuseBranch, worktreeReused: reuseWorktreePath !== undefined };

  let parentLink: { sessionId: string; workerId: string } | undefined;
  if (parent !== undefined && parent.resourceId !== undefined) {
    const live = deps.sessions.getLiveSession(parent.resourceId);
    if (live === undefined) {
      return sessionResult(key, 'deferred', { reason: 'parent session is not running' });
    }
    const agentWorker = live.workers.find(canReceiveNotifications);
    if (agentWorker === undefined) {
      return sessionResult(key, 'failed', { reason: 'parent session has no agent worker' });
    }
    parentLink = { sessionId: live.id, workerId: agentWorker.id };
  }

  if (ctx.dryRun) return sessionResult(key, decision, reuseExtra);

  const onCreate = entry.prompts?.onCreate;
  const initialPrompt =
    parentLink === undefined
      ? onCreate
      : buildMessageCallbackPrompt(onCreate ?? '', parentLink.sessionId, parentLink.workerId);
  if (hooks.beforeCreate?.(reuseWorktreePath === undefined ? {} : { reuseWorktreePath }) === false) {
    return sessionResult(key, 'deferred', { reason: 'the creation was refused' });
  }
  const created = await deps.createSession({
    repositoryId,
    repoPath: repository.path,
    setupCommand: repository.setupCommand,
    branch: entry.branch,
    ...(entry.baseBranch !== undefined ? { baseBranch: entry.baseBranch } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(agent.agentId !== undefined ? { agentId: agent.agentId } : {}),
    ...(agent.embeddedAgentId !== undefined ? { embeddedAgentId: agent.embeddedAgentId } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(reuseBranch ? { reuseBranch: true } : {}),
    ...(reuseWorktreePath !== undefined ? { reuseWorktreePath } : {}),
    ...(initialPrompt !== undefined ? { initialPrompt } : {}),
    ...(parentLink !== undefined ? { parent: parentLink } : {}),
  });
  if (!created.ok) {
    return sessionResult(key, 'failed', {
      reason:
        created.reason ??
        (reuseWorktreePath !== undefined
          ? WORKTREE_REUSE_REFUSED_REASON
          : reuseBranch
            ? REUSE_REFUSED_REASON
            : 'worktree creation failed'),
    });
  }

  hooks.created?.(created.sessionId);

  // The binding comes first, straight after the creation: nothing that can fail after this point (the
  // mark, the timers, the children) can leave a running session without it.
  if (!(await writeBinding(ctx, 'session', key, created.sessionId, stale))) {
    // The session is complete and running; the next start finds it by repository and branch (adopt). An
    // adopted session is not marked, so the mark of this one is not applied.
    return sessionResult(key, 'failed', {
      resourceId: created.sessionId,
      reason: 'session created, but the binding could not be written',
    });
  }

  // The mark is applied once, here. A failure keeps the session and its binding and does not stop the
  // rest of the entry; it is not retried.
  let orchestratorMarkFailed = false;
  if (node.orchestrator) {
    try {
      await deps.repositories.addOrchestratorSession(repositoryId, created.sessionId);
    } catch {
      orchestratorMarkFailed = true;
      ctx.logger.warn({ kind: 'session', key, resourceId: created.sessionId }, 'Bootstrap: orchestrator mark failed');
    }
  }

  // A terminal agent starts with its session; an embedded agent is started here, through the entry point
  // `delegate_to_worktree` uses. A failure keeps the session and its binding and does not stop the rest.
  let embeddedActivationFailed = false;
  if (agent.embeddedAgentId !== undefined) {
    try {
      const worker = deps.sessions.getLiveSession(created.sessionId)?.workers.find((w) => w.type === 'embedded-agent');
      if (worker === undefined) throw new Error('no embedded agent worker');
      await nullIfSuperseded(deps.sessions.activateEmbeddedAgentWorker(created.sessionId, worker.id));
    } catch (error) {
      embeddedActivationFailed = true;
      ctx.logger.warn(
        { kind: 'session', key, resourceId: created.sessionId, errorName: error instanceof Error ? error.name : 'unknown' },
        'Bootstrap: embedded agent activation failed',
      );
    }
  }
  return sessionResult(key, decision, {
    resourceId: created.sessionId,
    ...reuseExtra,
    orchestratorMarkFailed,
    embeddedActivationFailed,
  });
}

/**
 * Make one config timer exist for its session, or say why not. Under `dryRun` it only reads, which is how
 * the keeper's periodic check looks at a timer.
 */
export async function applyTimer(
  session: Pick<SessionNode, 'key'>,
  sessionOutcome: Pick<SessionOutcome, 'decision' | 'resourceId'>,
  timer: BootstrapTimerEntry,
  ctx: TimerStepContext,
): Promise<BootstrapEntryResult> {
  const { deps } = ctx;
  const key = `${session.key}/${timer.key}`;

  if (isFailedOrSkipped(sessionOutcome.decision)) {
    return result('timer', key, 'skipped', { reason: `session "${session.key}" failed` });
  }
  if (sessionOutcome.decision === 'deferred') {
    return result('timer', key, 'deferred', { reason: `session "${session.key}" is not created yet` });
  }

  // R2: a bound timer that is still there is untouched, whatever the file now says.
  // A bound timer that belongs to another session (the session was re-created) is gone for this one.
  const binding = await deps.bindings.find('timer', key);
  const bound = binding === null ? undefined : deps.timers.getTimer(binding.resourceId);
  if (binding !== null && bound !== undefined && bound.sessionId === sessionOutcome.resourceId) {
    return result('timer', key, 'exists', { resourceId: binding.resourceId });
  }
  const stale = binding !== null;
  const decision = stale ? 'recreate' : 'create';

  if (timer.intervalSeconds < MIN_INTERVAL_SECONDS || timer.intervalSeconds > MAX_INTERVAL_SECONDS) {
    return result('timer', key, 'failed', { reason: 'interval is out of range' });
  }

  const sessionId = sessionOutcome.resourceId;
  if (sessionId === undefined) {
    // A dry run whose session would be created: nothing exists yet to conflict with.
    return ctx.dryRun ? result('timer', key, decision) : result('timer', key, 'failed', { reason: 'session has no id' });
  }

  const live = deps.sessions.getLiveSession(sessionId);
  if (live === undefined) {
    return result('timer', key, 'deferred', { reason: 'session is not running' });
  }
  const agentWorker = live.workers.find(canReceiveNotifications);
  if (agentWorker === undefined) {
    return result('timer', key, 'failed', { reason: 'session has no agent worker' });
  }
  if (deps.timers.listTimers(sessionId).length >= MAX_TIMERS_PER_SESSION) {
    return result('timer', key, 'failed', { reason: 'session already has the maximum number of timers' });
  }

  if (ctx.dryRun) return result('timer', key, decision);
  // No await between this question and the creation: a pause suspends only the timers that exist when
  // it begins, so one created after that would stay armed.
  if (ctx.mayStillAddTo?.(sessionId) === false) {
    return result('timer', key, 'deferred', { reason: 'session may not be added to now' });
  }

  let created: { timer: { id: string }; saved: Promise<TimerSaveOutcome> };
  try {
    created = deps.timers.createIntervalTimerWithSave({
      sessionId,
      workerId: agentWorker.id,
      intervalSeconds: timer.intervalSeconds,
      action: timer.action,
    });
  } catch {
    return result('timer', key, 'failed', { reason: 'timer could not be created' });
  }
  const timerId = created.timer.id;
  // The outcome of the save `createIntervalTimerWithSave` itself started, so there is no later moment at
  // which it could be unknown: only a row that was written is bound.
  if ((await created.saved) !== 'saved') {
    deps.timers.deleteTimer(timerId);
    return result('timer', key, 'failed', { reason: 'timer could not be saved' });
  }
  if (!(await writeBinding(ctx, 'timer', key, timerId, stale))) {
    // A durable timer with no binding would be found again next start and created a second time.
    if (!(await deps.timers.deleteTimerAwaitingRow(timerId))) {
      return result('timer', key, 'failed', {
        reason: 'timer created, the binding could not be written, and the timer could not be removed',
      });
    }
    return result('timer', key, 'failed', { reason: 'timer created, but the binding could not be written' });
  }
  return result('timer', key, decision, { resourceId: timerId });
}

/** Where a session's files are; undefined when it cannot be read. The keeper waits for a deletion of it. */
export async function sessionFolder(
  deps: Pick<BootstrapSessionDeps, 'sessions'>,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return (await deps.sessions.findSession(sessionId))?.locationPath;
  } catch {
    return undefined;
  }
}

/** One session, then its timers, then each child with the same treatment. */
async function applyTree(
  node: SessionNode,
  parent: SessionOutcome | undefined,
  timers: BootstrapTimerEntry[],
  children: BootstrapChildSessionEntry[],
  ctx: PassContext,
): Promise<void> {
  let outcome: SessionOutcome;
  try {
    outcome = await applySession(node, parent, ctx);
  } catch (error) {
    outcome = { ...unexpected('session', node.key, error), kind: 'session' };
  }
  ctx.entries.push(outcome);
  // Every entry gets a record; one the pass did not end with a session is completed by the keeper.
  const sessionId = MANAGED_DECISIONS.has(outcome.decision) ? outcome.resourceId : undefined;
  const onRestart = node.entry.prompts?.onRestart;
  const folder = sessionId === undefined ? undefined : await sessionFolder(ctx.deps, sessionId);
  const unlinked = outcome.parentLinkFailed === true ? parent?.resourceId : undefined;
  ctx.managed.push({
    key: node.key,
    ...(unlinked !== undefined ? { unlinkedParentSessionId: unlinked } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(onRestart !== undefined ? { onRestart } : {}),
    ...(folder !== undefined ? { folder } : {}),
  });

  for (const timer of timers) {
    try {
      ctx.entries.push(await applyTimer(node, outcome, timer, ctx));
    } catch (error) {
      ctx.entries.push(unexpected('timer', `${node.key}/${timer.key}`, error));
    }
  }

  for (const child of children) {
    const childNode: SessionNode = {
      key: child.key,
      repository: child.repository ?? node.repository,
      entry: child,
      orchestrator: false,
    };
    await applyTree(childNode, outcome, child.timers ?? [], [], ctx);
  }
}

/** What the config says about one entry, for the repairs made while the server runs. */
export interface BootstrapEntryPlan extends SessionNode {
  /** The key of the parent entry of a child. */
  parentKey?: string;
  /** The repository as the start-up pass resolved it; a session's creation reads the binding again. */
  repositoryId: string | undefined;
}

/** Every session and child entry by key, with its repository resolved as the pass resolves it. */
export function bootstrapEntryPlans(handoff: BootstrapHandoff): Map<string, BootstrapEntryPlan> {
  const plans = new Map<string, BootstrapEntryPlan>();
  const add = (
    entry: BootstrapSessionEntry | BootstrapChildSessionEntry,
    repository: string,
    orchestrator: boolean,
    parentKey?: string,
  ) => {
    plans.set(entry.key, {
      key: entry.key,
      repository,
      entry,
      orchestrator,
      ...(parentKey !== undefined ? { parentKey } : {}),
      repositoryId: handoff.repositories.get(repository)?.resourceId,
    });
  };
  for (const session of handoff.config.sessions) {
    add(session, session.repository, session.orchestrator === true);
    for (const child of session.children ?? []) add(child, child.repository ?? session.repository, false, session.key);
  }
  return plans;
}

function listConfiguredKeys(sessions: BootstrapSessionEntry[]): { sessions: Set<string>; timers: Set<string> } {
  const sessionKeys = new Set<string>();
  const timerKeys = new Set<string>();
  const addTimers = (sessionKey: string, timers: BootstrapTimerEntry[] | undefined) => {
    for (const timer of timers ?? []) timerKeys.add(`${sessionKey}/${timer.key}`);
  };
  for (const session of sessions) {
    sessionKeys.add(session.key);
    addTimers(session.key, session.timers);
    for (const child of session.children ?? []) {
      sessionKeys.add(child.key);
      addTimers(child.key, child.timers);
    }
  }
  return { sessions: sessionKeys, timers: timerKeys };
}

export interface RunBootstrapSessionsOptions {
  /** What the repositories pass handed over; null when it had nothing (feature off, rejected config). */
  handoff: BootstrapHandoff | null;
  /** `AUTH_MODE=multi-user`: sessions are refused (B3). */
  multiUser: boolean;
  /** The ports, or a function building them: building them can fail, and then it happens inside the pass's try. */
  deps: BootstrapSessionDeps | (() => BootstrapSessionDeps);
  logger?: BootstrapLogger;
}

/**
 * The session pass. Nothing handed over: nothing runs. A multi-user instance with sessions in the
 * config logs one error and creates nothing (B3). Never throws.
 *
 * Resolves with the managed sessions, or null when no sessions were applied (nothing handed over, a dry
 * run, multi-user mode, or a failed pass).
 */
export async function runBootstrapSessions(
  options: RunBootstrapSessionsOptions,
): Promise<PassRecord[] | null> {
  const { handoff } = options;
  if (handoff === null) return null;
  const logger = options.logger ?? defaultLogger;
  try {
    const { config, dryRun } = handoff;
    if (options.multiUser && config.sessions.length > 0) {
      logger.error({ dryRun }, 'Bootstrap: sessions are not supported in multi-user mode, none were applied');
      return null;
    }

    const deps = typeof options.deps === 'function' ? options.deps() : options.deps;
    const ctx: PassContext = { deps, repositories: handoff.repositories, dryRun, logger, entries: [], managed: [] };
    for (const session of config.sessions) {
      const node: SessionNode = { key: session.key, repository: session.repository, entry: session, orchestrator: session.orchestrator === true };
      await applyTree(
        node,
        undefined,
        session.timers ?? [],
        session.children ?? [],
        ctx,
      );
    }

    // R5. The listing is an extra: when it fails the entry results and the report still go out.
    const configured = listConfiguredKeys(config.sessions);
    let notInConfig: BootstrapNotInConfig[] = [];
    try {
      const sessionBindings = await deps.bindings.list('session');
      const timerBindings = await deps.bindings.list('timer');
      notInConfig = [
        ...sessionBindings
          .filter((b) => !configured.sessions.has(b.key))
          .map((b) => ({ kind: 'session' as const, key: b.key, resourceId: b.resourceId })),
        ...timerBindings
          .filter((b) => !configured.timers.has(b.key))
          .map((b) => ({ kind: 'timer' as const, key: b.key, resourceId: b.resourceId })),
      ];
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      logger.warn({ errorName: name }, 'Bootstrap: removed-key notices unavailable');
    }

    // An empty `sessions` section with nothing bound is "nothing to do": no line at all.
    if (ctx.entries.length > 0 || notInConfig.length > 0) {
      logBootstrapReport(logger, buildBootstrapReport(dryRun, ctx.entries, notInConfig), SESSIONS_REPORT_MESSAGE);
    }
    // Multi-user mode keeps nothing, also when the config lists no session.
    return dryRun || options.multiUser ? null : ctx.managed;
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logger.error({ errorName: name }, 'Bootstrap: sessions failed unexpectedly');
    return null;
  }
}
