import * as os from 'os';
import * as fs from 'fs';
import { access, lstat, stat } from 'fs/promises';
import * as path from 'path';
import type { Kysely } from 'kysely';
import type { CleanupRepositoryPayload, Repository } from '@agent-console/shared';
import { getConfigDir, getRepositoryDir, getSourceReposDir } from '../lib/config.js';
import { isUnderSourceReposDir } from '../lib/repository-remote.js';
import { assertOriginFetchRefspec, deriveRepositorySlug, resolveGitDir } from '../lib/git.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { createLogger } from '../lib/logger.js';
import { RepositoryNotFoundError } from '../lib/errors.js';
import { initializeDatabase } from '../database/connection.js';
import type { Database } from '../database/schema.js';
import type { RepositoryRepository, RepositoryUpdates } from '../repositories/repository-repository.js';
import { SqliteRepositoryRepository } from '../repositories/sqlite-repository-repository.js';
import { JOB_TYPES, type JobQueue } from '../jobs/index.js';
import { isMultiUserAuthMode, runAsUser, shellEscape } from './privilege-elevation.js';
import { writeAccountGitConfig } from './account-git-config.js';
import { buildSessionDataCleanupTargets } from './session-data-cleanup-candidates.js';
import { findClaimedRepositoryDirs, isProtectedByClaim, repositoryDirFromWorktreePath } from './repository-dir-claims.js';
import type { WorktreeRepository } from '../repositories/worktree-repository.js';
import { SqliteWorktreeRepository } from '../repositories/sqlite-worktree-repository.js';
import { listSessionDataScopeSlugs as readSessionDataScopeSlugs } from '../repositories/sqlite-session-repository.js';

const logger = createLogger('service:repository-manager');

/**
 * Default shared group used by the multi-user bootstrap
 * (`scripts/setup-multiuser-for-ubuntu.sh`). Overridable via
 * `AGENT_CONSOLE_SERVICE_GROUP` so deployments that customized the group
 * during bootstrap pick up the same name here at runtime.
 */
const DEFAULT_SHARED_GROUP = 'agent-console-users';

/**
 * Timeout for the multi-user git-directory config apply. The chain is local-only
 * (no network, no remote fetch); 30s is generous even for a very large
 * `.git/` tree.
 */
const SHARED_REPO_APPLY_TIMEOUT_MS = 30000;

/**
 * Timeout for the server-side `safe.directory` bootstrap. Short -- the
 * command is a pure local gitconfig write with no network or fs traversal.
 * Mirrors `SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS` in `worktree-service.ts`, which
 * implements the per-user side of the same idempotent bootstrap pattern.
 */
const SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS = 10000;

/**
 * Type of the privilege-elevation helper, exposed for dependency injection
 * in tests. Production code uses the real `runAsUser` import.
 * @internal Exported for testing.
 */
export type RunAsUserFn = typeof runAsUser;

function getSharedGroupName(): string {
  return process.env.AGENT_CONSOLE_SERVICE_GROUP || DEFAULT_SHARED_GROUP;
}

/**
 * Build the manual remediation commands documented in
 * `docs/multi-user-setup-guide.md` "Source Repo Group-Writability" as the
 * fallback when the auto-apply step cannot complete. Embedded in the WARN
 * log so an operator can copy-paste them, and exported so tests can assert
 * the exact shape without depending on log capture.
 *
 * @internal Exported for testing.
 */
export function buildManualFallbackCommands(
  repoPath: string,
  gitDir: string,
  sharedGroup: string,
): string[] {
  // Both paths derive from the user-supplied repository root (for a bare source
  // `gitDir` is that root itself), so each is quoted as the apply chain quotes it.
  const escapedRepo = shellEscape(repoPath);
  const escapedGitDir = shellEscape(gitDir);
  return [
    `sudo -u agentconsole git -C ${escapedRepo} config core.sharedRepository group`,
    `sudo find ${escapedGitDir} -type d -exec chmod g+rwxs {} +`,
    `sudo chmod -R g+rw ${escapedGitDir}`,
    `sudo chgrp -R ${sharedGroup} ${escapedGitDir}`,
  ];
}

/**
 * The refusal message for a bare repository that has an `origin` URL but no
 * `remote.origin.fetch`: quotes the commands the repository's owner runs.
 *
 * @internal Exported for testing.
 */
export function buildMissingRefspecMessage(repoPath: string): string {
  return (
    `Bare repository has no remote.origin.fetch refspec: ${repoPath}. ` +
    `Run these as the repository's owner, then register again: ` +
    `git -C ${shellEscape(repoPath)} config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*' ; ` +
    `git -C ${shellEscape(repoPath)} fetch origin ; ` +
    `git -C ${shellEscape(repoPath)} remote set-head origin -a`
  );
}

/**
 * Callbacks for resolving dependencies without circular imports.
 * Injected by index.ts after both SessionManager and RepositoryManager are initialized.
 */
export interface RepositoryDependencyCallbacks {
  getSessionsUsingRepository: (repositoryId: string) => { id: string; title?: string }[];
  /**
   * Every persisted session row that references the repository and is not
   * currently active in memory — paused sessions, plus any zombie row that
   * is neither active nor cleanly paused, INCLUDING a row that cannot be
   * hydrated (read from its claim columns only, no hydration). Single
   * writer: `SessionManager.getInactiveSessionsUsingRepository`.
   */
  getInactiveSessionsUsingRepository: (repositoryId: string) => Promise<{ id: string; title?: string }[]>;
}

/**
 * Thrown by {@link RepositoryManager.assertRepositoryNotInUse} when a
 * repository has active and/or inactive (paused) sessions attached to it.
 * The inactive half counts every persisted session row that references the
 * repository, including one that cannot be hydrated — see
 * `SessionManager.getInactiveSessionsUsingRepository`. Mirrors
 * `CloneNameConflictError` (`repository-clone-service.ts`) so route handlers
 * can map it to a `409 Conflict` via a single `instanceof` check.
 */
export class RepositoryInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryInUseError';
  }
}

export interface RepositoryLifecycleCallbacks {
  onRepositoryCreated: (repository: Repository) => void | Promise<void>;
  onRepositoryUpdated: (repository: Repository) => void | Promise<void>;
  onRepositoryDeleted: (repositoryId: string) => void;
  /**
   * Fired AFTER `onRepositoryUpdated`, and only when an update changed the
   * stored display `name` (never for an omitted or same-value name). Each live
   * session carries a `repositoryName` computed at conversion time, so the
   * owner of that projection re-broadcasts the repository's sessions here.
   */
  onRepositoryNameChanged: (repository: Repository) => void | Promise<void>;
  /**
   * Fired specifically when the repository's designated-Orchestrator SET
   * changes (one session added or removed) via
   * `addOrchestratorSession`/`removeOrchestratorSession` (see docs/design/shared-orchestrator-session.md, "Designation in multi-user").
   * This is an ADDITIONAL, lighter-weight signal alongside
   * `onRepositoryUpdated` (which also fires, since the Repository object's
   * `orchestratorSessionIds` field genuinely changed) -- a flag-focused UI
   * can react to this without waiting on a full repository refetch.
   * `orchestratorSessionIds` is the full re-read set after the change (never
   * derived from the call's argument -- see the callers' comments);
   * `changedSessionId` is the single session whose add/remove caused this
   * broadcast, and `action` says which.
   */
  onOrchestratorDesignationChanged: (
    repositoryId: string,
    orchestratorSessionIds: string[],
    changedSessionId: string,
    action: 'added' | 'removed'
  ) => void | Promise<void>;
}

const JOB_QUEUE_UNAVAILABLE_FOR_CLEANUP =
  'JobQueue not available for repository cleanup. Ensure RepositoryManager.create() was called with jobQueue.';

export class RepositoryManager {
  private repositories: Map<string, Repository> = new Map();
  private repository: RepositoryRepository;
  private lifecycleCallbacks: RepositoryLifecycleCallbacks | null = null;
  private dependencyCallbacks: RepositoryDependencyCallbacks | null = null;
  private jobQueue: JobQueue | null = null;
  /**
   * The connection `repository` and `jobQueue` were built on, injected like
   * `jobQueue`. `unregisterRepository` opens its transaction on it so the
   * cleanup-job enqueue and the row delete commit together. Null when a caller
   * did not inject it (the pre-transaction sequence runs, with a warning).
   */
  private db: Kysely<Database> | null = null;
  /**
   * Source of `worktrees` rows read at unregister to record which directories
   * the repository's worktrees were placed under. Null when no `db` was
   * injected: no rows are read and the removal set is today's.
   */
  private worktreeRepository: WorktreeRepository | null = null;
  /**
   * Source of the data-scope slugs other repositories' sessions were frozen
   * under, read from the claim columns only (no hydration). Returns no rows
   * when no `db` was injected: the claim set is then today's. A throw aborts
   * the unregister before any removal (fail-closed).
   */
  private listSessionDataScopeSlugs: () => Promise<Array<{ repositoryId: string; slug: string }>>;
  /**
   * Indirection so tests can capture / fake the privilege-elevation helper
   * used by the multi-user shared-repo apply step. Production defaults to
   * the real `runAsUser`.
   */
  private readonly _runAsUser: RunAsUserFn;

  /**
   * Per-repository-id FIFO queue backing {@link withRepositoryLock}. Keyed by
   * `repositoryId`; an absent key means "no in-flight locked call for this
   * id". Different ids never block each other.
   */
  private readonly locks = new Map<string, Promise<unknown>>();

  /**
   * Serialize the multi-step "write -> read-back -> in-memory cache update
   * -> lifecycle callback(s)" sequence used by `updateRepository`,
   * `addOrchestratorSession`, `removeOrchestratorSession`, and
   * `unregisterRepository`, per repository id.
   *
   * Why an in-process lock and not a DB transaction: the race
   * this closes spans multiple steps across TWO AWAITED JS callback
   * invocations -- DB write -> DB read-back -> `this.repositories.set`/
   * `delete` (the in-memory cache) -> `onRepositoryUpdated` ->
   * `onOrchestratorDesignationChanged` / `onRepositoryDeleted`. A single DB
   * transaction wrapping only the write+read-back pair would still let a
   * second call's write interleave between THIS call's read-back and its
   * cache update / callback dispatch, because the cache and the callbacks
   * are JS-side state a DB transaction cannot see or hold. Each caller's
   * lifecycle callback must observe the state produced by ITS OWN write,
   * not a later write from a call that raced past it -- that invariant
   * lives entirely in the JS call stack, so the lock has to live there too.
   *
   * FIFO per id: a call's work only starts after every earlier call queued
   * for the same id has settled (success or failure); a rejecting `fn`
   * never poisons the queue for later callers (the `.catch(() => {})`
   * below). Different ids never share a queue entry, so they never wait on
   * each other. The map entry for an id is removed once its tail settles,
   * guarded by an identity check so a later caller's freshly-queued entry is
   * never removed by an earlier caller's stale `finally`.
   *
   * Call-site audit (every `this.repositories.set`/`delete` and every
   * `this.repository.<write>` call in this class). Re-verify with:
   *   grep -rn "repositories.set\|repositories.delete" repository-manager.ts
   *
   * - `initialize()`              `this.repositories.set`                    no contention: runs
   *                                                                             once at startup,
   *                                                                             before `create()`
   *                                                                             returns the manager
   *                                                                             to any caller.
   * - `registerRepository()`      `this.repositories.set`,                   no contention: mints
   *                                `this.repository.save`                      a brand new
   *                                                                             `crypto.randomUUID()`,
   *                                                                             so no other in-flight
   *                                                                             call can already
   *                                                                             hold this id.
   * - `unregisterRepository()`    `this.repositories.delete`,                locked
   *                                `this.repository.delete`
   * - `updateRepository()`        `this.repositories.set`,                   locked
   *                                `this.repository.update`
   * - `addOrchestratorSession()`  `this.repositories.set`,                   locked
   *                                `this.repository.addOrchestratorSession`
   * - `removeOrchestratorSession()` `this.repositories.set`,                 locked
   *                                `this.repository.removeOrchestratorSession`
   * - `withRegisteredRepository()` no write: reads `this.repositories`        locked,
   *                                under the lock, then runs the caller's      read-then-create
   *                                creation step (session creation)
   *
   * Session creation and unregister serialize on this lock. Unregister
   * runs its in-use check, its cleanup enqueue and its row deletion inside
   * it, so a creation that starts in that interval waits, then finds the
   * row gone and fails with `RepositoryNotFoundError`; a creation that gets
   * the lock first has its in-memory session visible to the in-use check.
   * The repository row's absence after unregister is the durable
   * "unregister in progress" marker: it outlives a restart, as does the
   * queued cleanup job.
   */
  private async withRepositoryLock<T>(repositoryId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repositoryId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.locks.set(repositoryId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(repositoryId) === run) {
        this.locks.delete(repositoryId);
      }
    }
  }

  /**
   * Run `fn` with the repository's row read UNDER the per-repository lock,
   * so a concurrent `unregisterRepository` cannot be between its in-use
   * check and its row deletion while `fn` starts. Throws
   * `RepositoryNotFoundError` when the row is absent (never registered, or
   * already unregistered). The lock is deliberately not exposed on its own:
   * callers get the re-read for free.
   *
   * Hold `fn` to the minimal check-then-register step (resolve the slug,
   * make the session visible to the in-use check); it blocks unregister and
   * the other locked mutations of this repository for its whole duration.
   */
  async withRegisteredRepository<T>(id: string, fn: (repo: Repository) => Promise<T>): Promise<T> {
    return this.withRepositoryLock(id, async () => {
      const repo = this.repositories.get(id);
      if (!repo) throw new RepositoryNotFoundError(id);
      return fn(repo);
    });
  }

  /**
   * Create a RepositoryManager instance with async initialization.
   * This is the preferred way to create a RepositoryManager.
   */
  static async create(options?: {
    repository?: RepositoryRepository;
    jobQueue?: JobQueue | null;
    /** The connection `repository` and `jobQueue` share; see the field of the same name. */
    db?: Kysely<Database>;
    /**
     * Test-only injection point for `runAsUser`. Production omits this and
     * the real helper is used.
     */
    runAsUserImpl?: RunAsUserFn;
    /** Defaults to a SQLite-backed repository on `db` when `db` is given. */
    worktreeRepository?: WorktreeRepository;
    /** Defaults to the claim-column reader on `db` when `db` is given, else no rows. */
    listSessionDataScopeSlugs?: () => Promise<Array<{ repositoryId: string; slug: string }>>;
  }): Promise<RepositoryManager> {
    const repo = options?.repository ?? new SqliteRepositoryRepository(await initializeDatabase());
    const db = options?.db;
    const manager = new RepositoryManager(
      repo,
      options?.jobQueue ?? null,
      options?.runAsUserImpl ?? runAsUser,
      options?.db ?? null,
      options?.worktreeRepository ?? (options?.db ? new SqliteWorktreeRepository(options.db) : null),
      options?.listSessionDataScopeSlugs ??
        (db ? () => readSessionDataScopeSlugs(db) : async () => []),
    );
    await manager.initialize();
    return manager;
  }

  /**
   * Private constructor - use RepositoryManager.create() for async initialization.
   */
  private constructor(
    repository: RepositoryRepository,
    jobQueue: JobQueue | null = null,
    runAsUserImpl: RunAsUserFn = runAsUser,
    db: Kysely<Database> | null = null,
    worktreeRepository: WorktreeRepository | null = null,
    listSessionDataScopeSlugs: () => Promise<Array<{ repositoryId: string; slug: string }>> = async () => [],
  ) {
    this.worktreeRepository = worktreeRepository;
    this.listSessionDataScopeSlugs = listSessionDataScopeSlugs;
    this.repository = repository;
    this.jobQueue = jobQueue;
    this.db = db;
    this._runAsUser = runAsUserImpl;
  }

  /**
   * Set the job queue for background task processing.
   * @internal For testing only. In production, pass jobQueue to RepositoryManager.create().
   */
  setJobQueue(jobQueue: JobQueue): void {
    this.jobQueue = jobQueue;
  }

  /**
   * Set callbacks for repository lifecycle events (for WebSocket broadcasting)
   */
  setLifecycleCallbacks(callbacks: RepositoryLifecycleCallbacks): void {
    this.lifecycleCallbacks = callbacks;
  }

  /**
   * Set callbacks for resolving dependencies without circular imports.
   * Must be called after both SessionManager and RepositoryManager are initialized.
   */
  setDependencyCallbacks(callbacks: RepositoryDependencyCallbacks): void {
    this.dependencyCallbacks = callbacks;
  }

  /**
   * Initialize by loading repositories from the database.
   */
  private async initialize(): Promise<void> {
    const persisted = await this.repository.findAll();
    for (const repo of persisted) {
      // Validate that the path still exists
      if (fs.existsSync(repo.path)) {
        this.repositories.set(repo.id, repo);
        logger.info({ repositoryId: repo.id, name: repo.name }, 'Loaded repository');
      } else {
        logger.warn({ repositoryId: repo.id, name: repo.name, path: repo.path }, 'Skipped missing repository');
      }
    }
  }

  async registerRepository(repoPath: string, options?: { description?: string }): Promise<Repository> {
    // No `withRepositoryLock` here: this method mints a brand new
    // `crypto.randomUUID()` for the repository id below, so no concurrent
    // call can already be racing against this same id -- the contention
    // `withRepositoryLock` exists to close is structurally absent here.
    // Resolve to absolute path
    const absolutePath = path.resolve(repoPath);

    // Check if path exists
    try {
      await access(absolutePath);
    } catch {
      throw new Error(`Path does not exist: ${absolutePath}`);
    }

    // Cheap read-only shape check BEFORE anything is trusted: a path that is not
    // even shaped like a repository must not be appended to the server's global
    // `safe.directory` list below (pure fs, no git call, no `runAsUser`).
    if (!(await this.hasGitRepositoryShape(absolutePath))) {
      throw new Error(`Not a git repository: ${absolutePath}`);
    }

    // In multi-user mode, bootstrap `safe.directory` into the SERVER's own
    // gitconfig, so every server-run git call that follows (the
    // `resolveGitDir` probe, the shared-config `git config` probe, later
    // `listWorktrees` / `fetch` ...) against a source repo cloned by a different
    // OS user does not hit `dubious ownership`. This is the server's own
    // per-path trust list (idempotent, warn-only), the only server-side write
    // registration makes; it never writes into the repository itself. Mirror of
    // `bootstrapSafeDirectoryForUser` in worktree-service.ts but with
    // `username: null` (run as the server itself, writing the server's
    // gitconfig).
    await this.bootstrapSafeDirectoryForServer(absolutePath);

    // Check if it's a git repository. `resolveGitDir` is the single writer of
    // "where is the git directory": `<path>/.git` for a non-bare repository,
    // the path itself for a bare one (which has no `.git` entry).
    const resolved = await resolveGitDir(absolutePath);
    if (resolved === null) {
      throw new Error(`Not a git repository: ${absolutePath}`);
    }

    // Check if already registered. Compared canonically so a symlink alias of
    // an already-registered repository is refused too. The STORED path stays
    // `path.resolve`d: `clonedSourceRepoPath` and the source-repo cleanup guard
    // are string-prefix checks against the (never realpath'd) source-repos dir.
    const canonicalAbsolutePath = await canonicalPath(absolutePath);
    for (const repo of this.repositories.values()) {
      if (await canonicalPath(repo.path) === canonicalAbsolutePath) {
        throw new Error(`Repository already registered: ${absolutePath}`);
      }
    }

    // In multi-user mode, ensure the source repo's git directory is configured so
    // the requesting user (running `git worktree add` via `runAsUser`) can
    // write refs / lock files. Idempotent; failure logs a warning but does
    // not block registration (the operator can still apply the documented
    // manual fallback).
    await this.applyMultiUserSharedRepoConfig(absolutePath, resolved.gitDir);

    // A bare clone carries no `remote.origin.fetch` (and no tracking refs),
    // which the ref-only helpers (`listRemoteBranches`, `refreshDefaultBranch`,
    // `getCommitsBehind` ...) need. Registration never writes into the
    // repository: it only checks, and refuses with the owner-run commands. The
    // server has no requesting user to run a write as, and must not write into
    // another user's repository.
    if (resolved.bare) {
      const refspec = await assertOriginFetchRefspec(absolutePath);
      if (refspec === 'missing') {
        throw new Error(buildMissingRefspecMessage(absolutePath));
      }
    }

    const id = crypto.randomUUID();
    const name = path.basename(absolutePath);

    const repository: Repository = {
      id,
      name,
      path: absolutePath,
      createdAt: new Date().toISOString(),
      description: options?.description ?? null,
      defaultAgentId: null,
      orchestratorSessionIds: [],
      // Derived at serving time via `withRepositoryRemote`. The in-memory
      // copy carries `null` so the type contract is satisfied; the REST / WS
      // layer recomputes against `getSourceReposDir()` per request.
      clonedSourceRepoPath: null,
    };

    this.repositories.set(id, repository);
    await this.repository.save(repository);
    logger.info({ repositoryId: id, name }, 'Repository registered');

    // Callback fires after successful save - clients will receive state update
    // only after database write is confirmed
    await this.lifecycleCallbacks?.onRepositoryCreated(repository);

    return repository;
  }

  /**
   * Whether `absolutePath` is shaped like a git repository: a non-bare
   * checkout has a `.git` entry (directory, or file for a linked worktree); a
   * bare repository has a `HEAD` file AND an `objects` directory at its root.
   * Pure filesystem, deliberately NOT a git invocation: it gates the
   * server-side `safe.directory` bootstrap, which must not run for an
   * arbitrary existing path. `resolveGitDir` still has the final say.
   */
  private async hasGitRepositoryShape(absolutePath: string): Promise<boolean> {
    try {
      await access(path.join(absolutePath, '.git'));
      return true;
    } catch {
      // not a non-bare checkout; fall through to the bare shape
    }
    try {
      const [head, objects] = await Promise.all([
        stat(path.join(absolutePath, 'HEAD')),
        stat(path.join(absolutePath, 'objects')),
      ]);
      return head.isFile() && objects.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Throw {@link RepositoryInUseError} when a repository has any active
   * (in-memory) or inactive (persisted, e.g. paused) worktree session
   * attached to it. The inactive half is read from its claim columns only,
   * without hydration (`SessionRepository.findSessionRefsByRepositoryId`),
   * so a session row that cannot be hydrated still counts as in-use rather
   * than being invisible to this gate. Single writer for this gate — the
   * `DELETE /api/repositories/:id` route previously duplicated this exact
   * logic inline; it now calls this method instead.
   *
   * Race safety: `SessionPauseResumeService.pauseSession` persists the DB
   * row (`sessionRepository.save`) BEFORE removing the session from the
   * in-memory map (`deleteSession`) — see `session-pause-resume-service.ts`.
   * So at every instant of the pause transition, the session is counted by
   * exactly one of the two callbacks (in-memory while still active,
   * persisted-and-deduped-out-of-active once removed from memory) — no gap,
   * no double-count.
   *
   * Known gap: this check is point-in-time only. No lock is held between
   * this read and the `CLEANUP_REPOSITORY` job's execution (which runs
   * asynchronously via the job queue and can outlive the request that
   * enqueued it). A worktree session created or resumed for this repository
   * after this check passes but before the cleanup job runs will have its
   * directories removed once the job executes.
   */
  async assertRepositoryNotInUse(repositoryId: string): Promise<void> {
    const activeSessions = this.dependencyCallbacks?.getSessionsUsingRepository(repositoryId) ?? [];
    const inactiveSessions = (await this.dependencyCallbacks?.getInactiveSessionsUsingRepository(repositoryId)) ?? [];
    const totalCount = activeSessions.length + inactiveSessions.length;
    if (totalCount === 0) return;
    const activeNames = activeSessions.map((s) => s.title || s.id);
    const inactiveNames = inactiveSessions.map((s) => s.title || s.id);
    const allNames = [...activeNames, ...inactiveNames].join(', ');
    const details =
      activeSessions.length > 0 && inactiveSessions.length > 0
        ? ` (${activeSessions.length} active, ${inactiveSessions.length} inactive)`
        : activeSessions.length > 0
          ? ' (active)'
          : ' (inactive)';
    throw new RepositoryInUseError(`Repository is in use by ${totalCount} session(s)${details}: ${allNames}`);
  }

  /**
   * Unregister a repository, deleting its data subtree and DB row.
   *
   * @param id Repository ID to unregister.
   * @param requestUsername OS username of the operator triggering the
   *   unregister. Threaded into the CLEANUP_REPOSITORY job so the handler can
   *   elevate the recursive `fs.rm` to that user when the worktree subtree is
   *   user-owned (`AUTH_MODE=multi-user`). Pass `null` for the historical
   *   direct `fs.rm` path (single-user mode, or non-route callers).
   * @param opts Optional flags. `removeSourceRepo` requests that the cleanup
   *   job also remove the source-repo clone when `repo.path` lives under
   *   `getSourceReposDir()`. The path-guard is applied in
   *   `buildCleanupRepositoryPayload`; out-of-prefix paths are silently skipped.
   */
  async unregisterRepository(
    id: string,
    requestUsername: string | null = null,
    opts: { removeSourceRepo?: boolean } = {},
  ): Promise<boolean> {
    // Locked from the cache check onward: the check itself
    // runs inside the lock, rather than before it, so a concurrent
    // designation change cannot resurrect this id's cache row in the window
    // between an unlocked check and acquiring the lock. See
    // `withRepositoryLock`'s own doc comment for why this is cheap enough to
    // apply unconditionally -- including to ids that turn out not to exist.
    return this.withRepositoryLock(id, async () => {
      const repo = this.repositories.get(id);
      if (!repo) return false;

      // Check if any active or inactive (paused) sessions are using this
      // repository. Uses callbacks to avoid circular dependency with
      // SessionManager. Throws RepositoryInUseError when in use.
      await this.assertRepositoryNotInUse(id);

      // Compute the cleanup job's payload (reads the filesystem, so it stays
      // outside the transaction below).
      const cleanupPayload = await this.buildCleanupRepositoryPayload(repo, requestUsername, opts);
      const jobQueue = this.jobQueue;
      if (!jobQueue) {
        throw new Error(JOB_QUEUE_UNAVAILABLE_FOR_CLEANUP);
      }

      if (this.db) {
        // The job deletes the repository's directory tree; the row delete is
        // what makes that deletion legitimate. Commit them together so a
        // failed delete can never leave a registered repository whose data is
        // being removed. The body is exactly these two statements: no fs, git
        // or other await inside a transaction (it holds the only connection).
        await this.db.transaction().execute(async (trx) => {
          await jobQueue.enqueue(JOB_TYPES.CLEANUP_REPOSITORY, cleanupPayload, { executor: trx });
          await this.repository.delete(id, trx);
        });
        // Cache entry goes only after the commit, so a rolled-back delete
        // leaves cache and table agreeing. The enqueue did not wake the
        // queue (its row was uncommitted); wake it now.
        this.repositories.delete(id);
        jobQueue.wake();
      } else {
        logger.warn(
          { repositoryId: id },
          'RepositoryManager has no injected db; unregister enqueues the cleanup job and deletes the row as separate writes',
        );
        await jobQueue.enqueue(JOB_TYPES.CLEANUP_REPOSITORY, cleanupPayload);
        this.repositories.delete(id);
        await this.repository.delete(id);
      }
      logger.info({ repositoryId: id, name: repo.name }, 'Repository unregistered');

      // Callback fires after successful delete - clients will receive state update
      // only after database write is confirmed
      this.lifecycleCallbacks?.onRepositoryDeleted(id);

      return true;
    });
  }

  /**
   * Update a repository's settings.
   * @param id - Repository ID to update
   * @param updates - Fields to update
   * @returns Updated repository if found, null otherwise
   */
  async updateRepository(id: string, updates: RepositoryUpdates): Promise<Repository | null> {
    // Locked, including when `id` is not in `this.repositories`
    // -- the cache check runs INSIDE the lock rather than before it, closing
    // the window where an unlocked check could pass and then race a
    // concurrent delete/designation-change before the lock was acquired.
    // Always locking is cheap (an uncontended `Promise.resolve()` chain), so
    // there's no reason to special-case the "id doesn't exist" path.
    //
    // `updates` being `{}` is unaffected by this change -- whatever
    // `this.repository.update(id, {})` returned before (today's behavior)
    // is still exactly what it returns now; the lock only serializes access,
    // it does not alter what gets passed through.
    return this.withRepositoryLock(id, async () => {
      const repo = this.repositories.get(id);
      if (!repo) return null;

      const updated = await this.repository.update(id, updates);
      if (!updated) return null;

      this.repositories.set(id, updated);
      logger.info({ repositoryId: id }, 'Repository updated');

      // Callback fires after successful update - clients will receive state update
      // only after database write is confirmed
      await this.lifecycleCallbacks?.onRepositoryUpdated(updated);

      // Compare the persisted values (read back), not the request: a trimmed or
      // same-value name must not re-broadcast every live session.
      if (updated.name !== repo.name) {
        await this.lifecycleCallbacks?.onRepositoryNameChanged(updated);
      }

      return updated;
    });
  }

  /**
   * Add `sessionId` to this repository's designated-Orchestrator SET
   * (see docs/design/shared-orchestrator-session.md, "Designation in multi-user"). No holder check: any eligible session may add itself,
   * and nobody's designation is changed by anyone else's add. Idempotent --
   * adding an already-present pair fires no callback.
   * @returns the re-read repository, or null if the repository doesn't exist
   */
  async addOrchestratorSession(repositoryId: string, sessionId: string): Promise<Repository | null> {
    // Locked: see `withRepositoryLock`'s doc comment. The
    // INSERT and its follow-up `findById` are two separate statements; the
    // lock is what actually prevents "interleave between them" from
    // happening in the first place, rather than merely reading around it.
    return this.withRepositoryLock(repositoryId, async () => {
      const repo = this.repositories.get(repositoryId);
      if (!repo) return null;

      const result = await this.repository.addOrchestratorSession(repositoryId, sessionId);
      if (!result.repository) return null;

      this.repositories.set(repositoryId, result.repository);

      if (result.added) {
        logger.info({ repositoryId, sessionId }, 'Orchestrator session designation added');

        await this.lifecycleCallbacks?.onRepositoryUpdated(result.repository);
        // Broadcast the just-re-read persisted set, not a value derived from
        // the request argument -- `addOrchestratorSession`'s INSERT and its
        // follow-up `findById` are two separate statements, so a concurrent
        // designation change on the same repository could interleave between
        // them. Reading `result.repository` keeps the broadcast honest about
        // what is actually persisted even if that happens.
        await this.lifecycleCallbacks?.onOrchestratorDesignationChanged(
          repositoryId,
          result.repository.orchestratorSessionIds,
          sessionId,
          'added'
        );
      }

      return result.repository;
    });
  }

  /**
   * Remove `sessionId` from this repository's designated-Orchestrator SET.
   * No holder check: any eligible session may remove itself, and nobody's
   * designation is changed by anyone else's remove. Idempotent -- removing
   * an absent pair fires no callback.
   * @returns whether the remove happened, and the resulting repository (or
   *   null if the repository doesn't exist)
   */
  async removeOrchestratorSession(
    repositoryId: string,
    sessionId: string
  ): Promise<{ removed: boolean; repository: Repository | null }> {
    // Locked: same rationale as `addOrchestratorSession`.
    return this.withRepositoryLock(repositoryId, async () => {
      const repo = this.repositories.get(repositoryId);
      if (!repo) return { removed: false, repository: null };

      const result = await this.repository.removeOrchestratorSession(repositoryId, sessionId);
      if (result.repository) {
        this.repositories.set(repositoryId, result.repository);
      }

      if (result.removed && result.repository) {
        logger.info({ repositoryId, sessionId }, 'Orchestrator session designation removed');
        await this.lifecycleCallbacks?.onRepositoryUpdated(result.repository);
        // Same principle as addOrchestratorSession: broadcast the re-read
        // persisted set (`result.repository`, already null-checked above)
        // rather than a value assumed from the call site.
        await this.lifecycleCallbacks?.onOrchestratorDesignationChanged(
          repositoryId,
          result.repository.orchestratorSessionIds,
          sessionId,
          'removed'
        );
      }

      return result;
    });
  }

  /**
   * In `AUTH_MODE=multi-user`, configure the source repo's git directory (its
   * `.git/`, or the repository root itself when bare) so members
   * of the shared group (`agent-console-users`) can write refs and lock files
   * when `git worktree add` runs as the requesting user via `runAsUser`.
   * The configuration is the same one previously documented as a manual
   * operator step in `docs/multi-user-setup-guide.md` "Source Repo
   * Group-Writability":
   *
   *   git -C <repo> config core.sharedRepository group
   *   find <git-dir> -type d -exec chmod g+rwxs {} +
   *   chmod -R g+rw <git-dir>
   *   chgrp -R <shared-group> <git-dir>
   *
   * Idempotent: skips when the git directory already has the shared group + group-write
   * + setgid AND `git config --local --get core.sharedRepository` returns
   * `group`. Failure to apply (typically because the server does not own the
   * repo and is not in its group) logs a warning with the manual fallback
   * commands so the operator can resolve it, then proceeds with registration
   * — the worktree-creation step will surface a clearer error later if the
   * warning was actionable. In `AUTH_MODE=none` (or unset), no-op.
   */
  private async applyMultiUserSharedRepoConfig(absolutePath: string, gitDir: string): Promise<void> {
    if (!isMultiUserAuthMode()) {
      return;
    }

    const sharedGroup = getSharedGroupName();

    // Cheap idempotent-skip probe: when the git directory already has the shared
    // group's gid + the group-write + setgid mode bits, AND
    // `core.sharedRepository` is 'group', skip the apply chain. Both halves
    // of the probe are needed -- mode / group can drift independently of
    // the git-config setting.
    //
    // The shared group's gid is resolved at probe time via `getent group
    // <name>`. The service user is a SUPPLEMENTARY member of the shared
    // group (see `scripts/setup-multiuser-for-ubuntu.sh:346`'s
    // `usermod -aG`), so `process.getgid()` (the service user's PRIMARY
    // group) does NOT equal the shared group's gid after a real apply.
    // Without `getent`, the lstat short-circuit would always miss and the
    // documented idempotent-skip optimization would be dead in production.
    const sharedGid = await this.resolveSharedGroupGid(sharedGroup);
    let alreadyConfigured = false;
    try {
      const stat = await lstat(gitDir);
      const mode = stat.mode & 0o7777;
      const hasGroupWrite = (mode & 0o020) === 0o020;
      const hasSetgid = (mode & 0o2000) === 0o2000;
      const gidMatches = sharedGid !== null && stat.gid === sharedGid;
      if (gidMatches && hasGroupWrite && hasSetgid) {
        // Mode/group look right -- confirm git config to be sure.
        const probe = await this._runAsUser({
          username: null,
          command: `git -C ${shellEscape(absolutePath)} config --local --get core.sharedRepository`,
          timeoutMs: SHARED_REPO_APPLY_TIMEOUT_MS,
        });
        if (probe.exitCode === 0 && probe.stdout.trim() === 'group') {
          alreadyConfigured = true;
        }
      }
    } catch (err) {
      // `lstat` failure is not a hard error here -- the apply step will hit
      // the same problem and report it. Log at debug for visibility.
      logger.debug(
        { err, gitDir },
        'multi-user shared-repo probe lstat failed; proceeding to apply',
      );
    }

    if (alreadyConfigured) {
      logger.info(
        { repoPath: absolutePath, sharedGroup },
        'Multi-user shared-repo config already applied; skipping',
      );
      return;
    }

    const escapedRepo = shellEscape(absolutePath);
    const escapedGitDir = shellEscape(gitDir);
    const escapedGroup = shellEscape(sharedGroup);
    // Single shell command so a single `runAsUser` spawn covers all four
    // steps. `&&` chaining means later steps only run when earlier ones
    // succeed; the failing step's stderr surfaces in the captured stderr.
    const command =
      `git -C ${escapedRepo} config core.sharedRepository group` +
      ` && find ${escapedGitDir} -type d -exec chmod g+rwxs {} +` +
      ` && chmod -R g+rw ${escapedGitDir}` +
      ` && chgrp -R ${escapedGroup} ${escapedGitDir}`;

    let result;
    try {
      result = await this._runAsUser({
        username: null, // run as the server process user
        command,
        timeoutMs: SHARED_REPO_APPLY_TIMEOUT_MS,
      });
    } catch (err) {
      logger.warn(
        {
          err,
          repoPath: absolutePath,
          sharedGroup,
          manualFallback: buildManualFallbackCommands(absolutePath, gitDir, sharedGroup),
        },
        'Multi-user shared-repo config spawn failed; continuing with registration. ' +
          'Apply the manualFallback commands as an operator if worktree creation later fails.',
      );
      return;
    }

    if (result.timedOut || result.exitCode !== 0) {
      logger.warn(
        {
          repoPath: absolutePath,
          sharedGroup,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stderr: result.stderr.trim(),
          manualFallback: buildManualFallbackCommands(absolutePath, gitDir, sharedGroup),
        },
        'Multi-user shared-repo config returned non-zero; continuing with registration. ' +
          'Apply the manualFallback commands as an operator if worktree creation later fails.',
      );
      return;
    }

    logger.info(
      { repoPath: absolutePath, sharedGroup },
      'Multi-user shared-repo config applied',
    );
  }

  /**
   * Append `<repoPath>` to the SERVER user's `safe.directory` list when not
   * already present. Required because, in multi-user mode, an operator may
   * have cloned the source repo as their own OS user. git's CVE-2022-24765
   * owner check then refuses any server-initiated git operation against
   * that repo with `fatal: detected dubious ownership`. The previous
   * `applyMultiUserSharedRepoConfig` step targets filesystem mode + group
   * ownership but does NOT change file OWNER uid, so safe.directory is the
   * minimum-trust-expansion mitigation. Mirror of
   * `bootstrapSafeDirectoryForUser` in worktree-service.ts, but with
   * `username: null` so the bootstrap writes the SERVER's gitconfig rather
   * than a user's.
   *
   * Idempotent -- checks `git config --get-all safe.directory` first and only
   * adds the entry when this exact `repoPath` is missing. Failure is logged
   * but not thrown, so a misconfigured gitconfig does not block registration;
   * subsequent server-initiated git operations will surface a clearer
   * `dubious ownership` error if the bootstrap was actually needed. In
   * `AUTH_MODE=none` (or unset), no-op.
   */
  private async bootstrapSafeDirectoryForServer(repoPath: string): Promise<void> {
    if (!isMultiUserAuthMode()) {
      return;
    }

    const escapedPath = shellEscape(repoPath);
    // `--get-all` returns one line per entry, exit 0 even if none match the
    // value. We post-filter rather than relying on `--get` (which would only
    // return the first match and could mis-report when the server has
    // multiple entries).
    const command = `if ! git config --global --get-all safe.directory 2>/dev/null | grep -Fxq ${escapedPath}; then LC_ALL=C git config --global --add safe.directory ${escapedPath}; fi`;

    let result;
    try {
      // The turn is keyed by the account the file belongs to, here the server's own.
      result = await writeAccountGitConfig(os.userInfo().username, () =>
        this._runAsUser({
          username: null, // run as the server process user (e.g. agentconsole)
          command,
          timeoutMs: SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS,
        }),
      );
    } catch (err) {
      logger.warn(
        { err, repoPath },
        'server-side safe.directory bootstrap spawn failed; continuing with registration',
      );
      return;
    }

    if (result.timedOut || result.exitCode !== 0) {
      logger.warn(
        {
          repoPath,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stderr: result.stderr.trim(),
        },
        'server-side safe.directory bootstrap returned non-zero; continuing with registration',
      );
      return;
    }

    logger.info({ repoPath }, 'server-side safe.directory bootstrap completed');
  }

  /**
   * Resolve the shared group's numeric gid via `getent group <name>`.
   * Returns null when the group is not configured or `getent` exits
   * non-zero -- in that case the caller skips the lstat short-circuit and
   * applies the chain unconditionally (the chgrp leg will surface a
   * clearer error if the group truly does not exist).
   *
   * The `getent group` output format is: `<name>:<password>:<gid>:<member1>,...`
   */
  private async resolveSharedGroupGid(sharedGroup: string): Promise<number | null> {
    try {
      const result = await this._runAsUser({
        username: null,
        command: `getent group ${shellEscape(sharedGroup)}`,
        timeoutMs: SHARED_REPO_APPLY_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) {
        return null;
      }
      // Output: `name:password:gid:members`. Split on `:` and take field 3.
      const parts = result.stdout.trim().split(':');
      if (parts.length < 3) {
        return null;
      }
      const gid = Number.parseInt(parts[2], 10);
      return Number.isFinite(gid) ? gid : null;
    } catch (err) {
      logger.debug(
        { err, sharedGroup },
        'getent group resolution failed; skipping idempotent-skip probe',
      );
      return null;
    }
  }

  /**
   * Clean up repository data directory (worktrees and templates), plus the
   * repository's session-data trees (outputs/messages/memos).
   * @param repo The repository being unregistered. `repo.path` resolves the
   *   worktree/templates data dir under
   *   `<AGENT_CONSOLE_HOME>/repositories/<org/repo>`; the session-data cleanup
   *   candidates come from the canonical slug and `basename(repo.path)` (the
   *   display `name` never does); `repo.id` is used only in the invalid-slug
   *   warning.
   * @param requestUsername OS username threaded into the CLEANUP_REPOSITORY
   *   payload so the handler can elevate the recursive `rm` to that user
   *   under `AUTH_MODE=multi-user` when the worktree subtree is user-owned.
   *   `null` keeps the historical direct `fs.rm` path.
   * @param opts.removeSourceRepo When `true`, additionally remove the source
   *   repo clone at `repo.path` itself. Only honoured when `repo.path` lives
   *   under `getSourceReposDir()`; out-of-prefix paths are silently skipped
   *   with a debug log.
   * @throws Error if jobQueue is not available
   */
  private async buildCleanupRepositoryPayload(
    repo: Repository,
    requestUsername: string | null,
    opts: { removeSourceRepo?: boolean } = {},
  ): Promise<CleanupRepositoryPayload> {
    if (!this.jobQueue) {
      throw new Error(JOB_QUEUE_UNAVAILABLE_FOR_CLEANUP);
    }

    const orgRepo = await deriveRepositorySlug(repo.path, path.basename(repo.path));
    const canonicalRepoDir = getRepositoryDir(orgRepo);

    // When the unregister request opts in to source-repo removal, verify the
    // registered path actually lives under the shared source-repos directory
    // before forwarding it as `extraDir`. The frontend gates the checkbox on
    // `clonedSourceRepoPath`, but the server applies the same path-prefix
    // check as a defensive guard against a tampered request body that
    // toggles the flag on a path outside the source-repos prefix.
    let extraDir: string | null = null;
    if (opts.removeSourceRepo === true) {
      const sourceReposDir = getSourceReposDir();
      if (isUnderSourceReposDir(repo.path, sourceReposDir)) {
        extraDir = repo.path;
      } else {
        logger.debug(
          { repoPath: repo.path, sourceReposDir },
          'removeSourceRepo requested but registered path is outside source-repos dir; skipping extra cleanup',
        );
      }
    }

    // Session-data trees (outputs/messages/memos) live under the same
    // `deriveRepositorySlug`-derived slug as `repoDir` above, plus the
    // closed legacy-flat candidate set for pre-existing sessions. Thread the
    // already-computed `orgRepo` through the builder's `deriveSlug`
    // injection point instead of letting it re-derive independently -- two
    // separate derivations of the same value is exactly the two-writer
    // defect this Issue exists to fix, surviving inside the fix if git
    // state changes between the two reads. Build the candidate set of base
    // dirs to remove alongside `repoDir`.
    //
    // Another registered repository may own a directory these candidates
    // address (a shared flat basename, an identical remote, a worktree row of
    // its own under it). Those directories are skipped; see
    // docs/design/session-data-path.md section 9.
    const listWorktreePaths = async (repositoryId: string): Promise<string[]> =>
      this.worktreeRepository
        ? (await this.worktreeRepository.findByRepositoryId(repositoryId)).map((row) => row.path)
        : [];
    // One read of the session rows per unregister, grouped by repository id.
    // Null and empty slugs (quick scope, legacy rows) record nothing; a
    // non-null invalid slug is passed through so the claim step warns on it.
    const sessionSlugsByRepository = new Map<string, string[]>();
    for (const { repositoryId, slug } of await this.listSessionDataScopeSlugs()) {
      if (slug === '') continue;
      const slugs = sessionSlugsByRepository.get(repositoryId) ?? [];
      slugs.push(slug);
      sessionSlugsByRepository.set(repositoryId, slugs);
    }
    const claimedDirs = await findClaimedRepositoryDirs({
      repo,
      registeredRepositories: await this.repository.findAll(),
      listWorktreePaths,
      listSessionDataSlugs: async (repositoryId) => sessionSlugsByRepository.get(repositoryId) ?? [],
      deriveSlug: deriveRepositorySlug,
    });

    // Another registered repository claims the canonical directory (e.g. the
    // same remote registered twice): removing it would delete that
    // repository's data, so the payload carries null and the handler removes
    // nothing for it.
    let repoDir: string | null = canonicalRepoDir;
    if (isProtectedByClaim(canonicalRepoDir, claimedDirs)) {
      logger.info(
        { repositoryId: repo.id, orgRepo, dir: canonicalRepoDir },
        'Skipping canonical repository directory claimed by another registered repository',
      );
      repoDir = null;
    }

    // Directories recorded by this repository's own worktree rows: worktrees
    // are placed under the slug current at creation, which a later remote
    // change can leave different from `orgRepo`. Read before the row delete
    // (the rows cascade away with it). They contain user-owned worktrees, so
    // the handler removes them through the same routine as `repoDir`.
    const extraRepoDirs: string[] = [];
    for (const worktreePath of await listWorktreePaths(repo.id)) {
      const dir = repositoryDirFromWorktreePath(worktreePath);
      if (dir === null || dir === canonicalRepoDir || extraRepoDirs.includes(dir)) continue;
      if (isProtectedByClaim(dir, claimedDirs)) {
        logger.info(
          { repositoryId: repo.id, dir },
          'Skipping recorded worktree directory claimed by another registered repository',
        );
        continue;
      }
      extraRepoDirs.push(dir);
    }

    const sessionDataCandidates = await buildSessionDataCleanupTargets({
      configDir: getConfigDir(),
      repositoryId: repo.id,
      repoPath: repo.path,
      deriveSlug: () => Promise.resolve(orgRepo),
      claimedDirs,
    });
    // One removal per directory: an old-slug directory that is also the
    // basename candidate is removed once, through the repoDir routine.
    const sessionDataDirs = sessionDataCandidates.filter((dir) => !extraRepoDirs.includes(dir));

    // The caller enqueues this as the CLEANUP_REPOSITORY job payload.
    return {
      repoDir,
      requestUsername,
      extraDir,
      sessionDataDirs,
      ...(extraRepoDirs.length > 0 ? { extraRepoDirs } : {}),
    };
  }

  getRepository(id: string): Repository | undefined {
    return this.repositories.get(id);
  }

  /**
   * Direct pass-through to the repository layer's raw shared-account-id
   * read (`RepositoryRepository.getSharedAccountUserId`) -- deliberately NOT
   * served from `this.repositories` (the in-memory `Repository` cache),
   * which only ever carries the resolved `sharedAccountUsername`, never the
   * raw `users.id` this method needs. See
   * docs/design/shared-orchestrator-session.md §UI/UX for why the raw id
   * never reaches the wire-shaped `Repository` type.
   */
  getSharedAccountUserId(id: string): Promise<string | null | undefined> {
    return this.repository.getSharedAccountUserId(id);
  }

  /**
   * Resolve the canonical `org/repo` slug frozen into a new session's
   * `dataScopeSlug` at creation time (see `SessionManager.createSession`).
   * Delegates to `deriveRepositorySlug`, which returns
   * `org/repo` when the repository's remote resolves to a valid slug, and
   * falls back to `path.basename(repo.path)` otherwise (no remote, an
   * unparseable remote URL, or a parsed value that fails slug validation).
   *
   * Kept distinct from `getRepository` so callers that only need
   * path-purposes data can depend on the narrow `RepositoryLookup`
   * interface. Async because the derivation reads the repository's git
   * remote. Returns undefined if the repository is not registered — this is
   * a real "repository not found" signal callers must not paper over.
   */
  async getRepositorySlug(id: string): Promise<string | undefined> {
    const repo = this.repositories.get(id);
    if (!repo) return undefined;
    return deriveRepositorySlug(repo.path, path.basename(repo.path));
  }

  getAllRepositories(): Repository[] {
    return Array.from(this.repositories.values());
  }
}
