/**
 * The bootstrap's session pass: make the listed sessions, their child sessions and their timers exist.
 * Spec: docs/design/bootstrap-config.md (rules R1-R9, B3, and the PR 2 decisions of section 8).
 *
 * It runs after the repositories and endpoints pass, from `index.ts` once the server is listening (a
 * new agent calls the MCP server), and never throws. Nothing here updates an existing resource (R2);
 * a failed entry is reported and skipped with what depends on it (R7). Under `dryRun` every decision is
 * computed from reads only (R8): no worktree, no row, no agent process.
 *
 * Every reason in a report is a fixed phrase naming keys at most (R9): a prompt, an action or the
 * details of a git error never reach a log line from here.
 */
import { canReceiveSessionMessages } from '@agent-console/shared';
import type { Repository, Session } from '@agent-console/shared';
import { createLogger } from '../../lib/logger.js';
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
  /** Set for a child session: the parent's session and agent worker. */
  parent?: { sessionId: string; workerId: string };
}

export type BootstrapResolvedAgent =
  | { ok: true; agentId?: string; embeddedAgentId?: string }
  | { ok: false };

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
  };
  /** Whether a local branch of that name exists in the repository (a read). */
  branchExists(repoPath: string, branch: string): Promise<boolean>;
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
interface SessionNode {
  key: string;
  repository: string;
  entry: BootstrapSessionEntry | BootstrapChildSessionEntry;
  orchestrator: boolean;
}

type SessionOutcome = BootstrapEntryResult & { kind: 'session' };

interface PassContext {
  deps: BootstrapSessionDeps;
  repositories: Map<string, BootstrapRepositoryResult>;
  dryRun: boolean;
  logger: BootstrapLogger;
  entries: BootstrapEntryResult[];
}

function result(
  kind: 'session' | 'timer',
  key: string,
  decision: BootstrapDecision,
  extra: { resourceId?: string; reason?: string; branchReused?: boolean } = {},
): BootstrapEntryResult {
  return {
    kind,
    key,
    decision,
    ...(extra.resourceId !== undefined ? { resourceId: extra.resourceId } : {}),
    ...(extra.branchReused === true ? { branchReused: true } : {}),
    ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
  };
}

function sessionResult(
  key: string,
  decision: BootstrapDecision,
  extra: { resourceId?: string; reason?: string; branchReused?: boolean } = {},
): SessionOutcome {
  return { ...result('session', key, decision, extra), kind: 'session' };
}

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
  ctx: PassContext,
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

async function applySession(node: SessionNode, parent: SessionOutcome | undefined, ctx: PassContext): Promise<SessionOutcome> {
  const { deps } = ctx;
  const { key, entry } = node;

  const repositoryResult = ctx.repositories.get(node.repository);
  if (repositoryResult === undefined || isFailedOrSkipped(repositoryResult.decision)) {
    return sessionResult(key, 'skipped', { reason: `repository "${node.repository}" failed` });
  }
  if (parent !== undefined && isFailedOrSkipped(parent.decision)) {
    return sessionResult(key, 'skipped', { reason: `parent session "${parent.key}" failed` });
  }

  // R2: a bound session that exists in any state is left exactly as it is.
  const binding = await deps.bindings.find('session', key);
  if (binding !== null && (await deps.sessions.sessionExists(binding.resourceId))) {
    return sessionResult(key, 'exists', { resourceId: binding.resourceId });
  }
  // R4: a binding whose session is gone is handled like no binding, except for the decision name.
  const stale = binding !== null;

  const repositoryId = repositoryResult.resourceId;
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
    const decision = stale ? 'recreate' : 'adopt';
    if (ctx.dryRun) return sessionResult(key, decision, { resourceId: existingId });
    if (!(await writeBinding(ctx, 'session', key, existingId, stale))) {
      return sessionResult(key, 'failed', { reason: 'binding could not be written' });
    }
    return sessionResult(key, decision, { resourceId: existingId });
  }

  const decision = stale ? 'recreate' : 'create';

  const agent = deps.resolveAgent(entry.agent, repository);
  if (!agent.ok) return sessionResult(key, 'failed', { reason: 'agent not found' });

  // No session uses the branch. A branch that exists is a leftover. With no binding it is somebody
  // else's (R6): the entry fails and the branch is untouched. With a binding (R4) it is this entry's own
  // old branch, and the new worktree is attached to it, so the work continues from its tip.
  const branchIsThere = await deps.branchExists(repository.path, entry.branch);
  if (branchIsThere && !stale) {
    return sessionResult(key, 'failed', { reason: LEFTOVER_BRANCH_REASON });
  }
  const reuseBranch = branchIsThere;

  let parentLink: { sessionId: string; workerId: string } | undefined;
  if (parent !== undefined && parent.resourceId !== undefined) {
    const live = deps.sessions.getLiveSession(parent.resourceId);
    if (live === undefined) {
      return sessionResult(key, 'deferred', { reason: 'parent session is not running' });
    }
    const agentWorker = live.workers.find(canReceiveSessionMessages);
    if (agentWorker === undefined) {
      return sessionResult(key, 'failed', { reason: 'parent session has no agent worker' });
    }
    parentLink = { sessionId: live.id, workerId: agentWorker.id };
  }

  if (ctx.dryRun) return sessionResult(key, decision, { branchReused: reuseBranch });

  const onCreate = entry.prompts?.onCreate;
  const initialPrompt =
    parentLink === undefined
      ? onCreate
      : buildMessageCallbackPrompt(onCreate ?? '', parentLink.sessionId, parentLink.workerId);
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
    ...(initialPrompt !== undefined ? { initialPrompt } : {}),
    ...(parentLink !== undefined ? { parent: parentLink } : {}),
  });
  if (!created.ok) {
    return sessionResult(key, 'failed', {
      reason: created.reason ?? (reuseBranch ? REUSE_REFUSED_REASON : 'worktree creation failed'),
    });
  }

  // The mark comes before the binding: when the binding write fails, the next start adopts this session
  // without marking it, so a mark applied after that point would be lost.
  if (node.orchestrator) {
    try {
      await deps.repositories.addOrchestratorSession(repositoryId, created.sessionId);
    } catch {
      ctx.logger.warn({ kind: 'session', key, resourceId: created.sessionId }, 'Bootstrap: orchestrator mark failed');
    }
  }

  if (!(await writeBinding(ctx, 'session', key, created.sessionId, stale))) {
    // The session is complete and running; the next start finds it by repository and branch (adopt).
    return sessionResult(key, 'failed', {
      resourceId: created.sessionId,
      reason: 'session created, but the binding could not be written',
    });
  }
  return sessionResult(key, decision, { resourceId: created.sessionId, branchReused: reuseBranch });
}

async function applyTimer(
  session: SessionNode,
  sessionOutcome: SessionOutcome,
  timer: BootstrapTimerEntry,
  ctx: PassContext,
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
  const agentWorker = live.workers.find(canReceiveSessionMessages);
  if (agentWorker === undefined) {
    return result('timer', key, 'failed', { reason: 'session has no agent worker' });
  }
  if (deps.timers.listTimers(sessionId).length >= MAX_TIMERS_PER_SESSION) {
    return result('timer', key, 'failed', { reason: 'session already has the maximum number of timers' });
  }

  if (ctx.dryRun) return result('timer', key, decision);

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
 */
export async function runBootstrapSessions(options: RunBootstrapSessionsOptions): Promise<void> {
  const { handoff } = options;
  if (handoff === null) return;
  const logger = options.logger ?? defaultLogger;
  try {
    const { config, dryRun } = handoff;
    if (options.multiUser && config.sessions.length > 0) {
      logger.error({ dryRun }, 'Bootstrap: sessions are not supported in multi-user mode, none were applied');
      return;
    }

    const deps = typeof options.deps === 'function' ? options.deps() : options.deps;
    const ctx: PassContext = { deps, repositories: handoff.repositories, dryRun, logger, entries: [] };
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
    if (ctx.entries.length === 0 && notInConfig.length === 0) return;
    logBootstrapReport(logger, buildBootstrapReport(dryRun, ctx.entries, notInConfig), SESSIONS_REPORT_MESSAGE);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logger.error({ errorName: name }, 'Bootstrap: sessions failed unexpectedly');
  }
}
