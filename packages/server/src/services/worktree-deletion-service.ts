import { resolve as resolvePath, sep as pathSep } from 'node:path';
import type { HookCommandResult, Session } from '@agent-console/shared';
import { getRepositoriesDir } from '../lib/config.js';
import { git } from '../lib/git.js';
import { serverConfig } from '../lib/server-config.js';
import { SessionPausingError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { resolveRepoTemplateName } from '../lib/repository-hook-name.js';
import type { WorktreeService } from './worktree-service.js';
import { hookCallerContextFromOriginSession } from './caller-command-execution.js';

/** Narrow subset of WorktreeService methods needed by the deletion service. */
type DeleteWorktreeServiceDeps = Pick<
  WorktreeService,
  'isWorktreeOf' | 'listWorktrees' | 'executeHookCommand' | 'removeWorktree' | 'removeOrphanedWorktree'
>;
import type { SessionManager } from './session-manager.js';

const logger = createLogger('worktree-deletion-service');

// Guard against concurrent deletion of the same worktree
const deletionsInProgress = new Set<string>();

/** Get the deletion guard set. Exported for testing only. */
export function _getDeletionsInProgress(): Set<string> {
  return deletionsInProgress;
}

/**
 * Check if a deletion is already in progress for the given worktree path.
 */
export function isDeletionInProgress(worktreePath: string): boolean {
  return deletionsInProgress.has(worktreePath);
}

function markDeletionInProgress(worktreePath: string): boolean {
  if (deletionsInProgress.has(worktreePath)) return false;
  deletionsInProgress.add(worktreePath);
  return true;
}

function clearDeletionInProgress(worktreePath: string): void {
  deletionsInProgress.delete(worktreePath);
}

// ---------- Session lookup ----------

/**
 * Every session at the path, live or paused. A paused session is not in
 * `getAllSessions()` (removed from memory while it waits), so it has its own
 * lookup. A resume or a pause can move a session between the two while that
 * lookup is awaited, so the live sessions are read both before and after it.
 */
export async function findSessionsAtPath(sessionManager: SessionManager, worktreePath: string): Promise<Session[]> {
  const readLive = () =>
    sessionManager.getAllSessions().filter((session: Session) => session.locationPath === worktreePath);
  const liveBefore = readLive();
  const paused = (await sessionManager.getAllPausedSessions()).filter(
    (session: Session) => session.type === 'worktree' && session.locationPath === worktreePath,
  );
  const found = [...liveBefore, ...paused, ...readLive()];
  return [...new Map(found.map((session) => [session.id, session])).values()];
}

// ---------- Session locking ----------

const SESSION_BUSY_ERROR =
  'A session of this worktree is being resumed or converted; nothing was removed. Retry once that finishes.';

/**
 * Take the deletion lock of every session, all or none. Returns the release
 * function, or the refusal message (holding nothing) when any session is busy
 * or pausing. Taken before the worktree is touched, so a refusal always leaves
 * it in place.
 */
function lockSessionsForDeletion(
  sessionManager: SessionManager,
  sessionIds: string[],
): { release: () => void } | { refusal: string } {
  const held: string[] = [];
  const release = () => {
    for (const sid of held) sessionManager.releaseSessionDeletionLock(sid);
  };
  try {
    for (const sid of sessionIds) {
      if (!sessionManager.acquireSessionDeletionLock(sid)) {
        release();
        return { refusal: SESSION_BUSY_ERROR };
      }
      held.push(sid);
    }
  } catch (error) {
    release();
    if (error instanceof SessionPausingError) return { refusal: error.message };
    throw error;
  }
  return { release };
}

/**
 * Delete the sessions of a removed worktree while their deletion locks are
 * held. Every session goes through the force deletion, which tries memory and
 * then the persisted row, so it covers live and paused sessions alike. Returns
 * the joined failures, if any.
 */
async function deleteLockedSessions(
  sessionManager: SessionManager,
  sessionIds: string[],
  logContext: { repoId: string; worktreePath: string },
): Promise<string | undefined> {
  const errors: string[] = [];
  for (const sid of sessionIds) {
    try {
      await sessionManager.forceDeleteSessionAsDeletionLockHolder(sid);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error({ ...logContext, sessionId: sid, error }, 'Failed to delete session after worktree removal');
      errors.push(`${sid}: ${msg}`);
    }
  }
  return errors.length > 0 ? errors.join('; ') : undefined;
}

// ---------- Internal validation ----------

/**
 * Validate that a worktree path is within the managed repositories directory
 * and belongs to the specified repository.
 *
 * @returns null if valid, or an error message string if invalid.
 */
async function validateWorktreePath(
  worktreeService: DeleteWorktreeServiceDeps,
  repoPath: string,
  worktreePath: string,
  repoId: string,
): Promise<string | null> {
  const canonicalPath = resolvePath(worktreePath);

  // SECURITY: Explicit boundary check — resolve both sides to absolute paths
  const repositoriesDir = resolvePath(getRepositoriesDir());
  if (!canonicalPath.startsWith(repositoriesDir + pathSep)) {
    return 'Worktree path is outside managed directory';
  }

  // "canonical" here means path.resolve'd, NOT realpath'd -- unlike lib/canonical-path.ts; the DB stores resolved paths.
  if (!await worktreeService.isWorktreeOf(repoPath, canonicalPath, repoId)) {
    return 'Invalid worktree path for this repository';
  }

  return null;
}

/**
 * Execute the repository's cleanup command if configured.
 * Looks up the worktree in git listing to resolve template variables.
 */
async function executeCleanupCommandIfConfigured(
  worktreeService: DeleteWorktreeServiceDeps,
  repo: { path: string; cleanupCommand?: string | null },
  repoId: string,
  worktreePath: string,
  requestUsername: string | null | undefined,
  callerSessionId: string | null | undefined,
): Promise<HookCommandResult | undefined> {
  if (!repo.cleanupCommand) return undefined;

  const { worktrees } = await worktreeService.listWorktrees(repo.path, repoId);
  const targetWorktree = worktrees.find(wt => wt.path === worktreePath);
  if (!targetWorktree || targetWorktree.index === undefined) {
    return { success: false, error: 'Cleanup command skipped: worktree not found in git listing' };
  }

  return worktreeService.executeHookCommand(
    repo.cleanupCommand,
    worktreePath,
    {
      worktreeNum: targetWorktree.index,
      branch: targetWorktree.branch,
      repo: resolveRepoTemplateName(repo.path),
    },
    // `callerSessionId` carries the MCP caller's own session id when one is
    // live in the call stack (`remove_worktree`); call sites with no live
    // caller (REST-triggered delete / async delete job) resolve through
    // the same `requestUsername` + `worktreePath` identity.
    await hookCallerContextFromOriginSession(callerSessionId ?? null, requestUsername, worktreePath),
    requestUsername,
  );
}

// ---------- Dependencies ----------

export interface DeleteWorktreeDeps {
  worktreeService: DeleteWorktreeServiceDeps;
  sessionManager: SessionManager;
  repositoryManager: {
    getRepository(id: string): { name: string; path: string; cleanupCommand?: string | null } | undefined;
  };
  findOpenPullRequest: (
    branch: string,
    cwd: string,
    requestUsername: string | null,
  ) => Promise<{ number: number; title: string } | null>;
  getCurrentBranch: (cwd: string, requestUser?: string | null) => Promise<string>;
}

// ---------- Result ----------

export interface DeleteWorktreeResult {
  success: boolean;
  error?: string;
  /** Helps handlers map to appropriate HTTP status codes */
  errorType?: 'not-found' | 'validation' | 'conflict' | 'open-pr' | 'precheck-failed';
  gitStatus?: string;
  cleanupCommandResult?: HookCommandResult;
  sessionDeleteError?: string;
  /** Per-session PTY kill errors (non-blocking — deletion proceeded despite these) */
  killErrors?: Array<{ sessionId: string; error: string }>;
  /** Session IDs that were cleaned up (for WebSocket broadcast) */
  sessionIds?: string[];
  /**
   * How the open-PR precheck resolved, set on every successful path.
   * Never silently skipped: `'skipped-force'` / `'skipped-detached-head'`
   * / `'skipped-orphan-cleanup'` make an intentional skip explicit
   * instead of indistinguishable from "the check ran and found nothing".
   */
  openPrCheck?: 'passed' | 'skipped-force' | 'skipped-detached-head' | 'skipped-orphan-cleanup';
}

/**
 * Build the error message/result for a precheck that could not run --
 * single writer so the two call sites (a thrown gh error, and
 * `getCurrentBranch` resolving to a sentinel instead of throwing) stay in
 * sync. `requestUsername` null has no identity to "fix gh auth for"; the
 * actionable remedy there is different (REST's `?? authUser.username`
 * fallback makes the web UI run the check as the requester).
 */
function buildPrecheckFailedResult(
  requestUsername: string | null | undefined,
  branchLabel: string,
  detail: string,
): DeleteWorktreeResult {
  const identity = requestUsername ?? 'the server user';
  const ending = requestUsername
    ? `fix gh auth for ${requestUsername}, or pass force to skip the check.`
    : 'this session has no resolvable owner; delete the worktree from the web UI, where the check runs as you, or pass force.';
  return {
    success: false,
    error: `Could not verify open PRs for branch '${branchLabel}' as ${identity} -- the check did not run (${detail}). This is an infrastructure failure, not an open PR; ${ending}`,
    errorType: 'precheck-failed',
  };
}

// ---------- Orphan recovery ----------

/**
 * Clean up an orphaned worktree whose repository row is no longer registered
 * in memory.
 *
 * Same shape as the main `deleteWorktree` path but git-less: no cleanup
 * command (the repository row is gone, so there is no `cleanupCommand` to
 * read), no open-PR check (no repo means no `gh` context), no main-worktree
 * check based on the registry (we rely on the per-session invariant).
 *
 * Security boundary still applies: the worktreePath must resolve under
 * `getRepositoriesDir()`. The main-worktree invariant still applies via the
 * matching sessions' `isMainWorktree` flag. The concurrency guard still
 * applies via `markDeletionInProgress`.
 *
 * `force` is intentionally not a parameter here: with no repository row,
 * there is no data to protect, so unconditional cleanup is the correct
 * default per #815.
 */
async function cleanupOrphanedWorktree(
  params: { repoId: string; worktreePath: string; requestUsername?: string | null },
  deps: DeleteWorktreeDeps,
): Promise<DeleteWorktreeResult> {
  const { repoId, worktreePath, requestUsername } = params;
  const { worktreeService, sessionManager } = deps;

  // 1. Security boundary check — same as validateWorktreePath, but without
  //    the repo-bound `isWorktreeOf` step (no registered repo to bind to).
  const canonicalPath = resolvePath(worktreePath);
  const repositoriesDir = resolvePath(getRepositoriesDir());
  if (!canonicalPath.startsWith(repositoriesDir + pathSep)) {
    return { success: false, error: 'Worktree path is outside managed directory', errorType: 'validation' };
  }

  // 2. Find matching sessions (same lookup as the registered path), live
  //    and paused.
  const sessions = await findSessionsAtPath(sessionManager, worktreePath);
  const allSessionIds = sessions.map(s => s.id);

  // 2a. Main-worktree protection: even on the orphan path, do not allow
  //     removing the main worktree of a registered worktree-session (live
  //     or paused).
  for (const session of sessions) {
    if (session.type === 'worktree' && session.isMainWorktree) {
      return {
        success: false,
        error: 'Cannot remove the main worktree. Only added worktrees can be removed.',
        errorType: 'validation',
      };
    }
  }

  // 3. Concurrency guard.
  if (!markDeletionInProgress(worktreePath)) {
    return { success: false, error: 'Deletion already in progress', errorType: 'conflict' };
  }

  let releaseLocks: (() => void) | null = null;
  try {
    const locks = lockSessionsForDeletion(sessionManager, allSessionIds);
    if ('refusal' in locks) {
      return { success: false, error: locks.refusal, errorType: 'conflict' };
    }
    releaseLocks = locks.release;
    // Which of them are live is read again under the lock: the lists above may be stale.
    const sessionIds = allSessionIds.filter((sid) => sessionManager.getSession(sid));

    // 4. Kill PTYs — best-effort, do not fail the deletion on these errors.
    const killResults = await Promise.allSettled(
      sessionIds.map((sid) => sessionManager.killSessionWorkers(sid)),
    );
    const killErrors: Array<{ sessionId: string; error: string }> = [];
    for (let i = 0; i < killResults.length; i++) {
      const result = killResults[i];
      if (result.status === 'rejected') {
        const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        logger.warn({ sessionId: sessionIds[i], error: msg }, 'PTY kill failed, proceeding with orphan cleanup');
        killErrors.push({ sessionId: sessionIds[i], error: msg });
      }
    }

    // 5. Remove the worktree dir + DB row via the git-less helper.
    //    Idempotent — fs.rm with force does not throw on missing paths,
    //    and deleteByPath does not throw on missing rows. In multi-user mode
    //    the requestUsername threads through so the elevated `rm -rf` runs
    //    as the worktree-owning user.
    try {
      await worktreeService.removeOrphanedWorktree(canonicalPath, requestUsername);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        { repoId, worktreePath, requestUsername, err: error },
        'Failed to remove orphaned worktree directory',
      );
      return { success: false, error: message, sessionIds };
    }

    // 6. Delete the sessions, live and paused.
    const sessionDeleteError = await deleteLockedSessions(sessionManager, allSessionIds, { repoId, worktreePath });

    logger.info(
      { repoId, worktreePath, sessionIds: allSessionIds },
      'Orphaned worktree cleaned up (repository row unregistered)',
    );
    return {
      success: true,
      ...(killErrors.length > 0 ? { killErrors } : {}),
      sessionDeleteError,
      sessionIds: allSessionIds,
      openPrCheck: 'skipped-orphan-cleanup',
    };
  } finally {
    releaseLocks?.();
    clearDeletionInProgress(worktreePath);
  }
}

// ---------- Main entry point ----------

export interface DeleteWorktreeParams {
  repoId: string;
  worktreePath: string;
  force: boolean;
  /**
   * Requesting OS username — when provided and `AUTH_MODE=multi-user`, threads
   * through to two distinct elevation points:
   * - `git worktree remove` / fallback `rm -rf` route through `runAsUser` so
   *   they execute as the worktree-owning user, fixing the `Permission denied`
   *   failure when the server user (`agentconsole`) tries to delete files
   *   owned by a delegated user.
   * - `findOpenPullRequest`'s `gh pr list` invocation runs under the
   *   requesting user's gh auth token instead of the server user's.
   *
   * Optional / null / undefined / single-user mode — both elevation points
   * bypass `sudo` and the existing direct-spawn behaviour is preserved.
   */
  requestUsername?: string | null;
  /**
   * The MCP caller's own session id (caller-command provenance, logged
   * only), when one is known. Set by `remove_worktree`, which has a live
   * MCP caller; left unset by the REST delete route and the async
   * `WORKTREE_DELETE` job, which have none.
   */
  callerSessionId?: string;
}

/**
 * Orchestrate worktree deletion end-to-end:
 * 1. Look up repository
 * 2. Validate worktree path
 * 3. Find all matching sessions, check main worktree protection
 * 4. Check for open PRs (unless force)
 * 5. Acquire concurrency guard
 * 6. Execute cleanup command, kill workers, remove worktree, delete sessions
 */
export type DeleteWorktreeFn = typeof deleteWorktree;

export async function deleteWorktree(
  params: DeleteWorktreeParams,
  deps: DeleteWorktreeDeps,
): Promise<DeleteWorktreeResult> {
  const { repoId, worktreePath, force, requestUsername, callerSessionId } = params;
  const { worktreeService, sessionManager, repositoryManager, findOpenPullRequest, getCurrentBranch } = deps;

  // 1. Look up repository.
  //
  // If the repository row is not in memory the worktree has lost its anchor:
  // RepositoryManager.initialize() skips missing repository directories at
  // startup, but persisted sessions and worktree DB rows referencing the
  // missing repo can still load. Returning "not-found" here would leave the
  // orphaned rows un-removable from the UI (see #815). Instead, route into
  // the git-less orphan cleanup path — "if the underlying data doesn't
  // exist, just clean up nicely rather than giving up partway".
  const repo = repositoryManager.getRepository(repoId);
  if (!repo) {
    return cleanupOrphanedWorktree({ repoId, worktreePath, requestUsername }, deps);
  }

  // 2. Validate worktree path
  const validationError = await validateWorktreePath(worktreeService, repo.path, worktreePath, repoId);
  if (validationError) {
    return { success: false, error: validationError, errorType: 'validation' };
  }

  // 3. Find all matching sessions, live and paused.
  const sessions = await findSessionsAtPath(sessionManager, worktreePath);
  const allSessionIds = sessions.map(s => s.id);

  // 3a. Main worktree protection: check if any matching session (live or
  // paused) is the main worktree
  for (const session of sessions) {
    if (session.type === 'worktree' && session.isMainWorktree) {
      return {
        success: false,
        error: 'Cannot remove the main worktree. Only added worktrees can be removed.',
        errorType: 'validation',
      };
    }
  }

  // 4. Check for open PRs (unless force). `openPrCheck` records how the
  // precheck resolved so a later `force: true` / detached-head skip is
  // reported explicitly rather than looking identical to "passed".
  let openPrCheck: DeleteWorktreeResult['openPrCheck'] = 'skipped-force';
  let branch: string | undefined;
  if (!force) {
    try {
      branch = await getCurrentBranch(worktreePath, requestUsername);
      // `getCurrentBranch` converts a git failure to the `'(unknown)'`
      // sentinel instead of throwing (same for an empty branch, which
      // should not occur but is treated the same way defensively) -- that
      // is itself "the check could not run", not a real detached HEAD, so
      // it must fail closed via the same precheck-failed path the catch
      // block below uses, not silently skip to deletion.
      if (!branch || branch === '(unknown)') {
        return buildPrecheckFailedResult(requestUsername, branch || '(unknown)', 'could not determine the current branch');
      }
      if (branch === '(detached)') {
        openPrCheck = 'skipped-detached-head';
      } else {
        const openPr = await findOpenPullRequest(branch, repo.path, requestUsername ?? null);
        if (openPr) {
          return {
            success: false,
            error: `WARNING: Cannot remove worktree. Branch '${branch}' has open PR #${openPr.number}. Merge or close the PR first, then retry.`,
            errorType: 'open-pr',
          };
        }
        openPrCheck = 'passed';
      }
    } catch (error) {
      // Distinguish "the check could not run" (infra/auth failure) from
      // "the check ran and found an open PR" (above): the former is not a
      // reason to treat `force` as the only path forward.
      const message = error instanceof Error ? error.message : String(error);
      return buildPrecheckFailedResult(requestUsername, branch || '(unresolved)', message);
    }
  }

  // 5. Acquire concurrency guard
  if (!markDeletionInProgress(worktreePath)) {
    return { success: false, error: 'Deletion already in progress', errorType: 'conflict' };
  }

  let releaseLocks: (() => void) | null = null;
  try {
    // 5a. Refuse, with the worktree untouched, while any of its sessions is
    //     being paused, resumed or converted; hold the locks until they are deleted.
    const locks = lockSessionsForDeletion(sessionManager, allSessionIds);
    if ('refusal' in locks) {
      return { success: false, error: locks.refusal, errorType: 'conflict' };
    }
    releaseLocks = locks.release;
    // Which of them are live is read again under the lock: the lists above may be stale.
    const sessionIds = allSessionIds.filter((sid) => sessionManager.getSession(sid));

    // 6a. Execute cleanup command if configured
    const cleanupCommandResult = await executeCleanupCommandIfConfigured(
      worktreeService,
      { path: repo.path, cleanupCommand: repo.cleanupCommand },
      repoId,
      worktreePath,
      requestUsername,
      callerSessionId,
    );

    // 6b. Kill PTY processes to release directory handles (await exit before worktree remove)
    const killResults = await Promise.allSettled(
      sessionIds.map((sid) => sessionManager.killSessionWorkers(sid)),
    );
    const killErrors: Array<{ sessionId: string; error: string }> = [];
    for (let i = 0; i < killResults.length; i++) {
      const result = killResults[i];
      if (result.status === 'rejected') {
        const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        logger.warn({ sessionId: sessionIds[i], error: msg }, 'PTY kill failed, proceeding with deletion');
        killErrors.push({ sessionId: sessionIds[i], error: msg });
      }
    }

    // 6c. Remove worktree via git. `requestUsername` threads down so that in
    //     multi-user mode the `git worktree remove` / fallback `rm -rf` run
    //     as the worktree-owning user; null in single-user mode preserves
    //     the historical direct-spawn path.
    const result = await worktreeService.removeWorktree(repo.path, worktreePath, force, requestUsername);

    if (!result.success) {
      // Capture git status for diagnostics, as the requester. In multi-user
      // mode with no requester there is no account to read it as, so skip it.
      let gitStatus: string | undefined;
      if (requestUsername != null || serverConfig.AUTH_MODE !== 'multi-user') {
        try {
          gitStatus = await git(['status'], worktreePath, undefined, requestUsername);
        } catch {
          // If git status fails, just omit the field
        }
      }

      logger.error({ repoId, worktreePath, error: result.error }, 'Worktree removal failed');
      // Do NOT delete sessions — preserve for retry
      return { success: false, error: result.error || 'Failed to remove worktree', gitStatus, sessionIds, openPrCheck };
    }

    // 6d. Delete sessions, live and paused, after successful worktree
    //     removal. A removal failure above never reaches here, so no session
    //     is deleted when removal fails.
    const sessionDeleteError = await deleteLockedSessions(sessionManager, allSessionIds, { repoId, worktreePath });

    logger.info({ repoId, worktreePath, sessionIds: allSessionIds }, 'Worktree deletion completed');
    return {
      success: true,
      cleanupCommandResult,
      ...(killErrors.length > 0 ? { killErrors } : {}),
      sessionDeleteError,
      sessionIds: allSessionIds,
      openPrCheck,
    };
  } finally {
    releaseLocks?.();
    clearDeletionInProgress(worktreePath);
  }
}
