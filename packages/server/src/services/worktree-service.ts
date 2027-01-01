import { constants as fsConstants, promises as fsPromises } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Worktree, HookCommandResult, SandboxSettingsFinding } from '@agent-console/shared';
import { getConfigDir, getRepositoryDir } from '../lib/config.js';
import { ensureTrustedDirChain, resolveAncestorContract } from '../lib/trusted-dir.js';
import {
  git,
  deriveRepositorySlug,
  listWorktrees as gitListWorktrees,
  removeWorktree as gitRemoveWorktree,
  removeWorktreeWithFallback,
  listLocalBranches,
  listRemoteBranches,
  getDefaultBranch as gitGetDefaultBranch,
  refreshDefaultBranch as gitRefreshDefaultBranch,
  GitError,
  GIT_UNSET_LOCATION_ENV,
  resolveGitDir,
  resolveSourceReadRef,
  exportRepoTreeAtRef,
  type WorktreeRemovalRunner,
} from '../lib/git.js';
// listLocalBranches, listRemoteBranches, getDefaultBranch, refreshDefaultBranch
// are thin pass-throughs: lib/git.ts accepts requestUser directly so
// multi-user mode runs git as the worktree-owning user (picking up that
// user's PATH, gitconfig, and SSH_AUTH_SOCK via sudo -i).
import { augmentWorktreeAddPermissionError } from '../lib/git-error-hints.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { classifyRepositoryPath, type RepositoryPathStatus } from '../lib/repository-path-status.js';
import { createLogger } from '../lib/logger.js';
import { InternalError } from '../lib/errors.js';
import { substituteVariables } from '../lib/template-variables.js';
import { isErrnoException } from '../lib/type-guards.js';
import {
  isMultiUserAuthMode,
  runAsUser,
  rmRecursiveAsUser,
  shellEscape,
  shouldElevateForUser,
  type RunAsUserResult,
} from './privilege-elevation.js';
import { writeAccountGitConfig } from './account-git-config.js';
import {
  runCallerHookCommand,
  resolveEffectiveSpawnUsername,
  type CallerCommandContext,
} from './caller-command-execution.js';
import type { Kysely } from 'kysely';
import type { Database } from '../database/schema.js';
import type { WorktreeRepository, WorktreeRecord } from '../repositories/worktree-repository.js';
import { SqliteWorktreeRepository } from '../repositories/sqlite-worktree-repository.js';
import { checkFolder, classifyFsError, isFolderMissing } from '../lib/folder-check.js';
import type { WorktreeObstacle } from './bootstrap/managed-session-keeper.js';

const logger = createLogger('worktree-service');

/** What git exits with when it refuses or gives up (`die`). */
const GIT_FATAL_EXIT_CODE = 128;

/**
 * Actionable, user-facing message returned when the source repository has
 * no commits yet (unborn HEAD). The `git worktree add <path> main` call in
 * `createWorktree` would otherwise surface as `fatal: invalid reference:
 * main`, which does not tell the user what to do. Exported so tests can
 * assert on the exact string.
 */
export const EMPTY_REPOSITORY_ERROR_MESSAGE =
  'The source repository has no commits yet. Create at least one commit (an empty commit is fine: git commit --allow-empty -m "initial commit") in the source repo before creating a worktree.';

/**
 * Domain error thrown by {@link WorktreeService.ensureRepoHasCommits} when
 * the source repo has no commits (unborn HEAD). Callers surface
 * `error.message` verbatim to the user; the message is always
 * {@link EMPTY_REPOSITORY_ERROR_MESSAGE}.
 */
export class EmptyRepositoryError extends Error {
  constructor(message: string = EMPTY_REPOSITORY_ERROR_MESSAGE) {
    super(message);
    this.name = 'EmptyRepositoryError';
  }
}

/**
 * Timeout for `git worktree add` invocations that route through `runAsUser`.
 * Mirrors `HEAVY_GIT_TIMEOUT_MS` from `lib/git.ts` so the multi-user path has
 * the same wall-clock budget as the direct-spawn single-user path.
 */
const WORKTREE_ADD_TIMEOUT_MS = 120000;

/**
 * Timeout for `git worktree remove` (and the fallback `rm -rf` / `git
 * worktree prune` shell invocations) that route through `runAsUser` when
 * the worktree is user-owned. Same wall-clock budget as the add path.
 */
const WORKTREE_REMOVE_TIMEOUT_MS = 120000;

/** Printed by the bootstrap when it wrote the entry rather than finding it. */
const SAFE_DIRECTORY_ADDED_MARKER = 'AC_SAFE_DIRECTORY_ADDED';

/**
 * Timeout for the per-user `safe.directory` bootstrap. Short — the command is
 * a pure local gitconfig write with no network or fs traversal.
 */
const SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS = 10000;
/**
 * Timeout for each template file materialization step (one `mkdir -p` or
 * `cat > <dst>` invocation) when the worktree is user-owned (elevated
 * branch). Local fs only, short content -- 10s is generous.
 */
const TEMPLATE_MATERIALIZE_TIMEOUT_MS = 10000;

/**
 * Generate a random alphanumeric suffix
 */
function generateRandomSuffix(length: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let suffix = '';
  for (let i = 0; i < length; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return suffix;
}

/**
 * A resolved templates directory plus the release of anything materialized to
 * provide it (a temp export on a bare repository; a no-op otherwise).
 */
interface TemplatesDir {
  dir: string;
  cleanup: () => Promise<void>;
}

const noopCleanup = async (): Promise<void> => {};

/**
 * Find templates directory for a repository
 * Priority: 1. .agent-console/ in repo root  2. $AGENT_CONSOLE_HOME/repositories/<owner>/<repo>/templates/
 *
 * A bare repository has no working tree, so its `.agent-console/` is exported
 * from the object store at the source read ref into a temp directory. A path
 * absent at the ref falls through to the global templates exactly like a
 * missing directory does; any other export failure propagates, so the
 * repository's own settings are never skipped silently.
 */
async function findTemplatesDir(repoPath: string, orgRepo: string): Promise<TemplatesDir | null> {
  if ((await resolveGitDir(repoPath))?.bare) {
    const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'agent-console-templates-'));
    const cleanup = async (): Promise<void> => {
      try {
        await fsPromises.rm(tempDir, { recursive: true, force: true });
      } catch (error) {
        logger.warn({ err: error, tempDir }, 'Failed to remove temporary templates directory');
      }
    };
    try {
      const exported = await exportRepoTreeAtRef(
        repoPath,
        await resolveSourceReadRef(repoPath),
        '.agent-console',
        tempDir,
      );
      if (exported !== null && (await fsPromises.stat(exported)).isDirectory()) {
        return { dir: exported, cleanup };
      }
    } catch (error) {
      await cleanup();
      throw error;
    }
    await cleanup();
  } else {
    // Check repo-local templates
    const localTemplates = path.join(repoPath, '.agent-console');
    try {
      const stat = await fsPromises.stat(localTemplates);
      if (stat.isDirectory()) {
        return { dir: localTemplates, cleanup: noopCleanup };
      }
    } catch {
      // Directory doesn't exist, continue to global templates
    }
  }

  // Check global templates in $AGENT_CONSOLE_HOME/repositories/<org>/<repo>/templates/
  const globalTemplates = path.join(getRepositoryDir(orgRepo), 'templates');
  try {
    const stat = await fsPromises.stat(globalTemplates);
    if (stat.isDirectory()) {
      return { dir: globalTemplates, cleanup: noopCleanup };
    }
  } catch {
    // Directory doesn't exist
  }

  return null;
}

export type RecreateWorktreeResult =
  | { outcome: 'created' | 'not-lost' | 'failed' }
  | { outcome: 'obstacle'; obstacle: WorktreeObstacle };

type GitRunner = (args: string[]) => Promise<RunAsUserResult>;

interface WorktreeRegistration {
  path: string;
  /** Absent for a detached or bare entry. */
  branch?: string;
  locked: boolean;
}

function parseWorktreeRegistrations(porcelain: string): WorktreeRegistration[] {
  const registrations: WorktreeRegistration[] = [];
  for (const line of porcelain.split('\n')) {
    const current = registrations.at(-1);
    if (line.startsWith('worktree ')) registrations.push({ path: line.slice('worktree '.length), locked: false });
    else if (current && line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length);
    else if (current && (line === 'locked' || line.startsWith('locked '))) current.locked = true;
  }
  return registrations;
}

/** Why the registration of a lost folder may not be removed and replaced by one on `branch`. */
function registrationObstacle(own: WorktreeRegistration, branch: string): WorktreeObstacle | null {
  if (own.locked) return 'worktree-locked';
  return own.branch === branch ? null : 'path-taken';
}

/** Whether anything is at the path, a link that leads nowhere included. */
async function entryAt(target: string): Promise<'present' | 'absent' | 'unknown'> {
  try {
    await fsPromises.lstat(target);
    return 'present';
  } catch (error) {
    return classifyFsError(error).outcome === 'missing' ? 'absent' : 'unknown';
  }
}

function assertGit(result: RunAsUserResult): void {
  if (result.exitCode === 0 && !result.timedOut) return;
  throw new GitError(`git worktree failed: exit code ${result.exitCode}`, result.exitCode, result.stderr);
}

/**
 * Sink for template file materialization. Production uses a sink that
 * routes writes through `runAsUser` when the worktree is user-owned so
 * template files land owned by the requesting user rather than the
 * server process. Tests use the in-process sink that
 * writes via `fsPromises` directly.
 */
interface TemplateFileSink {
  mkdir(dirPath: string): Promise<void>;
  writeFile(filePath: string, content: string): Promise<void>;
}

/**
 * In-process sink used when the worktree is server-owned (single-user
 * mode, or multi-user with no `requestUsername`). Equivalent to the
 * original pre-#838 behaviour.
 */
const directFsSink: TemplateFileSink = {
  async mkdir(dirPath) {
    await fsPromises.mkdir(dirPath, { recursive: true });
  },
  async writeFile(filePath, content) {
    await fsPromises.writeFile(filePath, content);
  },
};

/** Result of reading one template file without following a symlink at its path. */
export type TemplateFileRead =
  | { kind: 'content'; content: string }
  | { kind: 'skipped'; reason: 'symlink' | 'non-regular' };

/**
 * Read a template file's text, refusing to follow a symlink at `filePath` and
 * refusing anything that is not a regular file.
 *
 * The directory listing's entry type can be stale by the time the file is
 * opened (in multi-user mode the source working tree is group-writable, so
 * another member can swap a file for a symlink in between). `O_NOFOLLOW` makes
 * the open itself fail with `ELOOP` for a symlink, and `fstat` on the opened
 * handle rejects a FIFO, device or directory. `O_NONBLOCK` keeps opening a FIFO
 * from waiting for a writer; it has no effect on a regular file. `O_NOFOLLOW`
 * governs only the final path component: a symlinked parent directory is not
 * caught here.
 */
export async function readTemplateFileNoFollow(filePath: string): Promise<TemplateFileRead> {
  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    handle = await fsPromises.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ELOOP') {
      return { kind: 'skipped', reason: 'symlink' };
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return { kind: 'skipped', reason: 'non-regular' };
    }
    return { kind: 'content', content: await fsPromises.readFile(handle, 'utf-8') };
  } finally {
    await handle.close();
  }
}

/**
 * Copy template files to worktree with variable substitution.
 *
 * The reader side (substitution) always runs in-process because templates
 * live under server-controlled paths (`<repo>/.agent-console/` or
 * `<AGENT_CONSOLE_HOME>/repositories/<org>/<repo>/templates/`). Only the
 * writer side is potentially elevated, via the injected `sink`, so that
 * template files in a user-owned worktree end up owned by the requesting
 * user rather than the server process.
 */
async function copyTemplateFiles(
  templatesDir: string,
  worktreePath: string,
  vars: { worktreeNum: number; branch: string; repo: string; worktreePath: string },
  sink: TemplateFileSink,
): Promise<string[]> {
  const copiedFiles: string[] = [];

  async function copyRecursive(srcDir: string, destDir: string): Promise<void> {
    const entries = await fsPromises.readdir(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      // Skip .DS_Store
      if (entry.name === '.DS_Store') continue;

      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      // Templates are read in-process as the server user, so a symlink pushed to
      // the repository could otherwise copy any server-readable file into a
      // user's worktree. Never follow, never resolve.
      if (entry.isSymbolicLink()) {
        logger.warn({ srcPath }, 'template entry is a symlink; skipped');
        continue;
      }

      if (entry.isDirectory()) {
        await sink.mkdir(destPath);
        await copyRecursive(srcPath, destPath);
      } else {
        // Read, substitute, and write
        const read = await readTemplateFileNoFollow(srcPath);
        if (read.kind === 'skipped') {
          logger.warn({ srcPath, reason: read.reason }, 'template entry is not a regular file; skipped');
          continue;
        }
        const substituted = substituteVariables(read.content, vars);

        // Ensure parent directory exists
        const destParent = path.dirname(destPath);
        await sink.mkdir(destParent);

        await sink.writeFile(destPath, substituted);
        copiedFiles.push(path.relative(worktreePath, destPath));
      }
    }
  }

  await copyRecursive(templatesDir, worktreePath);
  return copiedFiles;
}

/**
 * A `GitError` raised by the `git worktree add` step itself. Lets the catch in
 * `createWorktree` tell it apart from later failures (record save, template
 * copy) so the permission hint is attached only where it can be true.
 */
class WorktreeAddGitError extends GitError {
  constructor(
    message: string,
    exitCode: number,
    stderr: string,
    /** The add was stopped by its time limit: the folder may be partly checked out. */
    readonly timedOut: boolean,
  ) {
    super(message, exitCode, stderr);
  }
}

/**
 * Extract user-facing error message from a git or generic error.
 * Prefers stderr from GitError (which contains the actual git error details).
 */
function extractErrorMessage(error: unknown): string {
  if (error instanceof GitError) return error.stderr;
  if (error instanceof Error) return error.message;
  return 'Unknown error';
}

/**
 * Type of the privilege-elevation helper, exposed for dependency injection
 * in tests. Production code uses the real `runAsUser` import.
 */
type RunAsUserFn = typeof runAsUser;

/**
 * Discriminated union for WorktreeService dependencies.
 * Either provide a `db` (and the service creates its own repository),
 * or provide a `worktreeRepository` directly (e.g. in tests).
 *
 * `runAsUserImpl` is an optional injection point used only by tests; in
 * production it defaults to the real `runAsUser`.
 */
export type WorktreeServiceDeps =
  | { db: Kysely<Database>; worktreeRepository?: never; runAsUserImpl?: RunAsUserFn }
  | { db?: never; worktreeRepository: WorktreeRepository; runAsUserImpl?: RunAsUserFn };

/** Hears the settings findings behind a refused hook command. Must not throw. */
export type HookRefusalReporter = (
  findings: readonly SandboxSettingsFinding[],
  command: { originSessionId: string | null; username: string },
) => void;

export class WorktreeService {
  private readonly _worktreeRepository: WorktreeRepository;
  private readonly _runAsUser: RunAsUserFn;
  private _reportHookRefusal?: HookRefusalReporter;

  constructor(deps: WorktreeServiceDeps) {
    this._worktreeRepository = deps.worktreeRepository ?? new SqliteWorktreeRepository(deps.db);
    this._runAsUser = deps.runAsUserImpl ?? runAsUser;
  }

  private get worktreeRepository(): WorktreeRepository {
    return this._worktreeRepository;
  }

  /** Set after construction: the settings check is built later than this service. */
  setHookRefusalReporter(reporter: HookRefusalReporter): void {
    this._reportHookRefusal = reporter;
  }

  /**
   * Probe the source repo's git accessibility. Runs `git worktree list`
   * against the source repo and **throws** on git failure (does not swallow).
   *
   * This is the verification that `listWorktrees` was conceptually doing,
   * preserved as a separate method so the swallow contract of `listWorktrees`
   * (used by UI / API listings that expect `[]` on transient errors) stays
   * intact for its other callers.
   *
   * Used as a pre-create probe by `createWorktreeWithSession` so failures
   * such as `dubious ownership`, corrupt `.git/`, or missing remote surface
   * as actionable errors before any filesystem side effect is performed.
   *
   * @throws GitError when the underlying `git worktree list` fails.
   */
  async verifyRepoAccessible(repoPath: string): Promise<void> {
    // We discard the return value; only the throw-or-not signal is needed.
    await gitListWorktrees(repoPath);
  }

  /**
   * Verify the source repository has at least one commit (HEAD resolves to
   * a commit). Throws {@link EmptyRepositoryError} with an actionable message
   * when the repo has no commits yet (unborn HEAD).
   *
   * Uses the same elevation pipeline as {@link createWorktree}: when
   * `requestUsername` is provided in multi-user mode, `git rev-list` runs as
   * that user via `runAsUser` (through `lib/git.ts:git()`), so the pre-check
   * sees the same repo state that the subsequent `git worktree add` will.
   * Because the source repo is owned by the server user, that first per-user
   * git invocation would fail with `fatal: detected dubious ownership` unless
   * the user's gitconfig already has a `safe.directory` entry. So the
   * `safe.directory` bootstrap runs BEFORE the rev-list when elevating; the
   * same (idempotent) bootstrap runs again inside {@link createWorktree}.
   *
   * Called before `git worktree add` from
   * `worktree-creation-service.ts:createWorktreeWithSession` so users see an
   * actionable domain error instead of the raw `fatal: invalid reference:
   * main` git surfaces on an unborn HEAD.
   *
   * Detection is by reachable commits on ANY ref (`git rev-list --all
   * --count`), not by local HEAD: a repo whose HEAD is unborn but that has
   * fetched remote refs or tags can still create a worktree from those refs.
   *
   * @throws EmptyRepositoryError only when the count is `0`; the caller
   *   receives the fixed, user-facing message.
   * @throws GitError (re-thrown unchanged) for any git failure, e.g.
   *   `detected dubious ownership`, so the caller surfaces the real cause
   *   rather than a misleading empty-repository message. Unparsable output
   *   is a plain Error, never an EmptyRepositoryError.
   */
  async ensureRepoHasCommits(
    repoPath: string,
    requestUsername?: string | null,
  ): Promise<void> {
    // The source repo is server-owned, so the first per-user git invocation
    // would fail with dubious ownership unless safe.directory is bootstrapped
    // first. Do it before the rev-list pre-check so a fresh multi-user user
    // does not get a false empty-repository error on their first worktree.
    if (shouldElevateForUser(requestUsername)) {
      await this.bootstrapSafeDirectoryForUser(requestUsername!, repoPath);
    }

    const stdout = await git(['rev-list', '--all', '--count'], repoPath, undefined, requestUsername);
    const trimmed = stdout.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Unexpected output from git rev-list --all --count: ${JSON.stringify(stdout)}`);
    }
    if (Number(trimmed) === 0) {
      logger.warn(
        { repoPath },
        'Source repository has no commits on any ref; pre-check will surface actionable error',
      );
      throw new EmptyRepositoryError();
    }
  }

  /**
   * List all worktrees for a repository.
   * Includes git-tracked worktrees registered in DB and orphaned DB records
   * (worktrees that exist in DB but are no longer tracked by git).
   */
  async listWorktrees(repoPath: string, repositoryId: string): Promise<{ worktrees: Worktree[]; pathStatus: RepositoryPathStatus }> {
    try {
      const output = await gitListWorktrees(repoPath);

      // Get all registered worktrees from DB
      const dbRecords = await this.worktreeRepository.findByRepositoryId(repositoryId);

      // Parse git output, matching with DB records for index info
      const gitWorktrees = await this.parsePorcelainOutput(output, repositoryId, dbRecords);

      // Find orphaned worktrees: exist in DB but not in git output. Compared
      // canonically: git prints realpaths while a stored path may keep a
      // symlinked segment, and a string compare would list the same worktree
      // twice (once from git, once as an orphan).
      const gitPaths = new Set(await Promise.all(gitWorktrees.map(wt => canonicalPath(wt.path))));
      for (const record of dbRecords) {
        if (!gitPaths.has(await canonicalPath(record.path))) {
          gitWorktrees.push({
            path: record.path,
            branch: '(orphaned)',
            isMain: false,
            repositoryId,
            index: record.indexNumber,
          });
        }
      }

      return { worktrees: gitWorktrees, pathStatus: 'ok' };
    } catch (error) {
      const pathStatus = await classifyRepositoryPath(repoPath);
      switch (pathStatus) {
        case 'missing':
          // The directory was renamed, moved or deleted. The listing is empty
          // by design, but say why instead of logging a generic git failure.
          logger.warn({ err: error, repoPath, reason: 'repository path missing' }, 'Failed to list worktrees: repository path missing');
          break;
        case 'inaccessible':
          logger.warn({ err: error, repoPath, reason: 'repository path inaccessible' }, 'Failed to list worktrees: repository path inaccessible');
          break;
        case 'ok':
          logger.error({ err: error, repoPath }, 'Failed to list worktrees');
          break;
      }
      return { worktrees: [], pathStatus };
    }
  }

  /**
   * Parse git worktree list --porcelain output.
   * Returns only git-tracked worktrees; the caller handles adding orphaned ones.
   *
   * The main worktree is the FIRST entry: `git worktree list` documents that
   * it is listed first, so no comparison with the stored repository path is
   * needed (that comparison drops the main worktree when the stored path and
   * git's realpath differ by a symlink or a rename).
   */
  private async parsePorcelainOutput(
    output: string,
    repositoryId: string,
    dbRecords: WorktreeRecord[]
  ): Promise<Worktree[]> {
    const worktrees: Worktree[] = [];
    const entries = output.trim().split('\n\n');

    // Build a lookup map from DB records for efficient index retrieval, keyed
    // canonically so a record stored under a symlinked path still matches the
    // realpath git prints.
    const recordByPath = new Map<string, WorktreeRecord>(
      await Promise.all(dbRecords.map(async (r): Promise<[string, WorktreeRecord]> => [await canonicalPath(r.path), r])),
    );
    let sawFirstEntry = false;

    for (const entry of entries) {
      if (!entry.trim()) continue;

      const lines = entry.split('\n');
      let worktreePath = '';
      let head = '';
      let branch = '';

      // The bare repository itself is listed first by `git worktree list
      // --porcelain` as a lone `bare` entry with no HEAD or branch. It is not a
      // worktree, so it produces no row. It still CONSUMES the "first entry"
      // slot: that is what keeps every linked worktree after it from being
      // promoted to `isMain` (on a bare repository no row is `isMain`; the
      // main-worktree rule is a later phase, and promoting the first linked
      // worktree here would pre-empt it).
      if (lines.includes('bare')) {
        sawFirstEntry = true;
        continue;
      }

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          worktreePath = line.substring(9);
        } else if (line.startsWith('HEAD ')) {
          head = line.substring(5);
        } else if (line.startsWith('branch ')) {
          // refs/heads/main -> main
          branch = line.substring(7).replace('refs/heads/', '');
        } else if (line === 'detached') {
          branch = `(detached at ${head.substring(0, 7)})`;
        }
      }

      if (worktreePath) {
        const isMain = !sawFirstEntry;
        sawFirstEntry = true;
        const record = recordByPath.get(await canonicalPath(worktreePath));

        // Only include worktrees that are registered in the DB (created by this app)
        // Main worktree is always included
        if (isMain || record !== undefined) {
          worktrees.push({
            path: worktreePath,
            branch,
            isMain,
            repositoryId,
            index: isMain ? undefined : record?.indexNumber,
          });
        }
      }
    }

    return worktrees;
  }

  /**
   * Create a new worktree.
   *
   * When `requestUsername` is provided and the server is in `AUTH_MODE=multi-user`,
   * `git worktree add` is invoked via `runAsUser` so the resulting worktree
   * files are owned by the requesting user. This eliminates the
   * `dubious ownership` error users hit when running git commands inside the
   * worktree's PTY.
   *
   * In `AUTH_MODE=none` or when `requestUsername` is null/undefined, the call
   * still routes through `runAsUser` (which bypasses elevation in that case),
   * preserving the original single-user behaviour.
   *
   * When elevating, the server also runs `git config --global --add
   * safe.directory <repoPath>` as the requesting user once, so git's owner
   * check passes against the source repo (which remains owned by the server
   * user). The bootstrap is idempotent thanks to `git config --get-all`
   * checking for an existing entry first.
   */
  async createWorktree(
    repoPath: string,
    branch: string,
    repositoryId: string,
    baseBranch?: string,
    requestUsername?: string | null,
  ): Promise<{ worktreePath: string; index?: number; copiedFiles?: string[]; error?: string }> {
    // Generate worktree path: repositories/{org}/{repo}/worktrees/wt-{index}-{suffix}
    // Directory name is independent of branch name to avoid path issues with branch names containing slashes
    const orgRepo = await deriveRepositorySlug(repoPath, path.basename(repoPath));
    const repoWorktreeDir = path.join(getRepositoryDir(orgRepo), 'worktrees');

    // Ensure the base directory exists, walking from the trusted root
    // (`configDir`) segment by segment: `repositories/<org>/<repo>` is the
    // same tree the session-data writers create, and `repositories/` is a
    // group-writable (`2775`) directory in multi-user mode, so a recursive
    // mkdir here would follow a symlink a group member pre-planted at
    // `repositories/<org>/<repo>` (or at `worktrees` itself) and every
    // worktree of this repository would be checked out wherever it points.
    // Every segment down to and including `worktrees/` is server-created and
    // server-owned, so the ancestor contract (owner uid only) holds on the
    // leaf too. Nothing walks BELOW `worktrees/`: the per-worktree `wt-*`
    // directory is created by `git worktree add` as the requesting user and
    // is that user's, out of the walker's reach by design. A verification
    // failure throws `TrustedDirVerificationError` out of this method
    // unwrapped -- deliberately before the `try` below, whose catch tears
    // down git state for a git failure, which an integrity rejection is not.
    // A symlink swapped in AFTER this walk and before `git worktree add`
    // reads the path is the walker's accepted residue (R7 in trusted-dir.ts's
    // header: pre-planted is defended, a race in that window is inside the
    // team-of-trust model the `2775` data-root contract already accepts) --
    // the same residue every session-data writer carries; no descriptor
    // chain is attempted here by decision.
    await ensureTrustedDirChain(getConfigDir(), repoWorktreeDir, resolveAncestorContract());

    // Allocate index from DB records
    const dbRecords = await this.worktreeRepository.findByRepositoryId(repositoryId);
    const newIndex = this.allocateNextIndex(dbRecords);

    // Generate directory name: wt-{index:3 digits}-{4 random alphanumeric}
    const dirSuffix = generateRandomSuffix(4);
    const dirName = `wt-${String(newIndex).padStart(3, '0')}-${dirSuffix}`;
    const worktreePath = path.join(repoWorktreeDir, dirName);

    try {
      // Determine whether elevation will actually engage. `runAsUser` itself
      // checks the same conditions; we replicate the check locally so we can
      // also gate the safe.directory bootstrap (only meaningful when running
      // as a non-server user).
      const willElevate = shouldElevateForUser(requestUsername);

      if (willElevate) {
        // Bootstrap the user's gitconfig so `git worktree add` (running as
        // the user) accepts the server-owned source repo. Idempotent —
        // `git config --get-all safe.directory` is checked first so we only
        // add the entry if it is not already present.
        await this.bootstrapSafeDirectoryForUser(requestUsername!, repoPath);
      }

      await this.invokeGitWorktreeAdd({
        worktreePath,
        branch,
        repoPath,
        baseBranch,
        requestUsername: willElevate ? requestUsername! : null,
      });

      // Save record to DB
      await this.worktreeRepository.save({
        id: crypto.randomUUID(),
        repositoryId,
        path: worktreePath,
        indexNumber: newIndex,
        createdAt: new Date().toISOString(),
      });

      logger.info(
        { worktreePath, index: newIndex, elevated: willElevate },
        'Worktree created',
      );

      const copiedFiles = await this.copyTemplates(
        repoPath,
        orgRepo,
        { worktreePath, branch, worktreeNum: newIndex },
        willElevate ? requestUsername! : null,
      );

      return { worktreePath, index: newIndex, copiedFiles };
    } catch (error) {
      const raw = extractErrorMessage(error);
      let message = raw;
      if (error instanceof WorktreeAddGitError) {
        const multiUser = isMultiUserAuthMode();
        // The hint names the repository's git directory, which is the repo
        // root itself for a bare repository. Resolved only when a hint can
        // actually be produced (multi-user mode), so a failure elsewhere does
        // not pay an extra git call.
        const gitDir = multiUser
          ? ((await resolveGitDir(repoPath))?.gitDir ?? path.join(repoPath, '.git'))
          : path.join(repoPath, '.git');
        message = augmentWorktreeAddPermissionError(raw, { multiUser, repoPath, gitDir });
      }
      logger.error({ err: error, message }, 'Failed to create worktree');
      return { worktreePath: '', error: message };
    }
  }

  /**
   * Copy the repository's template files into a worktree: the step a creation
   * runs, also run for a worktree added again. When the worktree is user-owned
   * (`requestUsername`), the files are written as that user, so the ownership of
   * the whole subtree is consistent.
   */
  async copyTemplates(
    repoPath: string,
    orgRepo: string,
    target: { worktreePath: string; branch: string; worktreeNum: number },
    requestUsername: string | null,
  ): Promise<string[]> {
    const templates = await findTemplatesDir(repoPath, orgRepo);
    if (!templates) return [];
    try {
      const repoName = orgRepo.includes('/') ? orgRepo.split('/')[1] : orgRepo;
      const sink = requestUsername !== null ? this.makeUserOwnedTemplateSink(requestUsername) : directFsSink;
      const copiedFiles = await copyTemplateFiles(
        templates.dir,
        target.worktreePath,
        { ...target, repo: repoName },
        sink,
      );
      if (copiedFiles.length > 0) {
        logger.info({ copiedFiles }, 'Template files copied');
      }
      return copiedFiles;
    } finally {
      await templates.cleanup();
    }
  }

  /**
   * Why `git worktree add <worktreePath> <branch>` could not bring a lost folder
   * back, or null. Reads only.
   *
   * @throws when git cannot be asked
   */
  async findLostWorktreeObstacle(
    repoPath: string,
    worktreePath: string,
    branch: string,
    requestUsername: string | null,
  ): Promise<WorktreeObstacle | null> {
    if ((await entryAt(worktreePath)) === 'present') return 'path-taken';
    const run = await this.gitRunner(repoPath, requestUsername);
    if (branch === '') return 'branch-gone';
    const ref = await run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (ref.exitCode === 1 && !ref.timedOut) return 'branch-gone';
    assertGit(ref);
    const { own, others } = await this.worktreeRegistrations(run, worktreePath);
    if (others.some((registration) => registration.branch === branch)) return 'branch-in-use';
    return own ? registrationObstacle(own, branch) : null;
  }

  /**
   * Add a lost worktree again at its path on its branch, as `requestUsername`.
   * git keeps the lost folder registered, so the add goes over that registration
   * with a single `-f`, which deletes no file. Nothing is removed or pruned.
   * `-f` also lets git add a branch that is checked out elsewhere, so the
   * registrations read right before the add are the only guard against that.
   *
   * `not-lost`: nothing was done, because the folder is there or can no longer be
   * told to be missing.
   */
  async recreateLostWorktree(
    repoPath: string,
    worktreePath: string,
    branch: string,
    requestUsername: string | null,
  ): Promise<RecreateWorktreeResult> {
    const run = await this.gitRunner(repoPath, requestUsername);
    // The last look at the folder.
    const stillLost =
      (await isFolderMissing(checkFolder, worktreePath)) &&
      (await checkFolder(repoPath)).outcome === 'ok' &&
      (await entryAt(worktreePath)) === 'absent';
    if (!stillLost) return { outcome: 'not-lost' };

    const { own, others } = await this.worktreeRegistrations(run, worktreePath);
    if (others.some((registration) => registration.branch === branch)) {
      return { outcome: 'obstacle', obstacle: 'branch-in-use' };
    }
    const obstacle = own ? registrationObstacle(own, branch) : null;
    if (obstacle) return { outcome: 'obstacle', obstacle };

    try {
      await this.invokeGitWorktreeAdd({
        repoPath,
        worktreePath,
        branch,
        requestUsername,
        overMissingRegistration: own !== undefined,
      });
    } catch (error) {
      return this.afterFailedAdd(run, worktreePath, branch, error);
    }
    return { outcome: 'created' };
  }

  /**
   * A failed add may still have checked the folder out (a failing checkout hook),
   * which counts as created. git's own fatal status does not: it is also how git
   * refuses a folder that came back, whose files no set-up may be run over. Nor
   * does an add stopped by its time limit, whatever the folder looks like.
   */
  private async afterFailedAdd(
    run: GitRunner,
    worktreePath: string,
    branch: string,
    error: unknown,
  ): Promise<RecreateWorktreeResult> {
    logger.warn({ worktreePath, err: error }, 'git worktree add failed');
    if (error instanceof WorktreeAddGitError && (error.timedOut || error.exitCode === GIT_FATAL_EXIT_CODE)) {
      return { outcome: 'failed' };
    }
    const { own } = await this.worktreeRegistrations(run, worktreePath);
    const checkedOut =
      own !== undefined && !registrationObstacle(own, branch) && (await checkFolder(worktreePath)).outcome === 'ok';
    return { outcome: checkedOut ? 'created' : 'failed' };
  }

  private async gitRunner(repoPath: string, requestUsername: string | null): Promise<GitRunner> {
    const username = shouldElevateForUser(requestUsername) ? requestUsername : null;
    if (username !== null) await this.bootstrapSafeDirectoryForUser(username, repoPath);
    return (args) =>
      this._runAsUser({
        username,
        command: ['git', ...args].map(shellEscape).join(' '),
        cwd: repoPath,
        env: GIT_UNSET_LOCATION_ENV,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      });
  }

  /** What git has registered: at `worktreePath`, and elsewhere. */
  private async worktreeRegistrations(
    run: GitRunner,
    worktreePath: string,
  ): Promise<{ own?: WorktreeRegistration; others: WorktreeRegistration[] }> {
    const listed = await run(['worktree', 'list', '--porcelain']);
    assertGit(listed);
    // The folder may be gone, so the path is compared through its parent.
    const resolve = async (target: string) =>
      path.join(await canonicalPath(path.dirname(target)), path.basename(target));
    const wanted = await resolve(worktreePath);
    let own: WorktreeRegistration | undefined;
    const others: WorktreeRegistration[] = [];
    for (const registration of parseWorktreeRegistrations(listed.stdout)) {
      if ((await resolve(registration.path)) === wanted) own = registration;
      else others.push(registration);
    }
    return { own, others };
  }

  /**
   * Invoke `git worktree add` via `runAsUser`. When `requestUsername` is null
   * or in `AUTH_MODE=none`, `runAsUser` bypasses elevation and runs the
   * command as the server user (the same effective behaviour as the prior
   * `Bun.spawn(['git', ...])` call in `lib/git.ts`). When elevation engages,
   * the worktree files end up owned by the requesting user, eliminating the
   * `dubious ownership` issue (#838).
   *
   * Throws a `GitError`-compatible error on non-zero exit so callers can
   * keep their existing `instanceof GitError` branching (via
   * `extractErrorMessage`).
   */
  private async invokeGitWorktreeAdd(opts: {
    worktreePath: string;
    branch: string;
    repoPath: string;
    baseBranch?: string;
    requestUsername: string | null;
    /** Only for adding a lost worktree again: one `-f`, over the registration of its missing folder. */
    overMissingRegistration?: boolean;
  }): Promise<void> {
    // Build the git invocation as a shell command. Every interpolated value
    // is shell-escaped — branch names and worktree paths originate from
    // server-controlled / DB-driven sources but routing them through
    // `shellEscape` keeps the contract uniform (no value reaches sh -c
    // unquoted).
    const args = ['git', 'worktree', 'add'];
    if (opts.overMissingRegistration) args.push('-f');
    if (opts.baseBranch !== undefined) {
      args.push('-b', opts.branch, opts.worktreePath, opts.baseBranch);
    } else {
      args.push(opts.worktreePath, opts.branch);
    }
    const command = args.map(shellEscape).join(' ');

    const result = await this._runAsUser({
      username: opts.requestUsername,
      command,
      cwd: opts.repoPath,
      env: GIT_UNSET_LOCATION_ENV,
      timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
    });

    if (result.timedOut || result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      const detail = stderr || `exit code ${result.exitCode}`;
      throw new WorktreeAddGitError(`git worktree failed: ${detail}`, result.exitCode, stderr, result.timedOut);
    }
  }

  /**
   * Append `<repoPath>` to the requesting user's `safe.directory` list when
   * not already present. Required because the source repo is owned by the
   * server user (`agentconsole`), so `git worktree add` running as the
   * requesting user would otherwise hit `fatal: detected dubious ownership`.
   *
   * Idempotent — checks `git config --get-all safe.directory` first and only
   * adds the entry when this exact `repoPath` is missing. Failure is logged
   * but not thrown, so a misconfigured gitconfig does not block worktree
   * creation; the subsequent `git worktree add` will surface a clearer
   * `dubious ownership` error if the bootstrap was actually needed.
   */
  async bootstrapSafeDirectoryForUser(
    username: string,
    repoPath: string,
  ): Promise<void> {
    const outcome = await this.runSafeDirectoryBootstrap(username, repoPath);
    if (outcome.kind === 'spawn-failed') {
      logger.warn(
        { err: outcome.error, username, repoPath },
        'safe.directory bootstrap spawn failed; continuing with worktree creation',
      );
      return;
    }
    if (outcome.kind === 'non-zero') {
      const { result } = outcome;
      logger.warn(
        {
          username,
          repoPath,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stderr: result.stderr.trim(),
        },
        'safe.directory bootstrap returned non-zero; continuing with worktree creation',
      );
      return;
    }

    logger.info({ username, repoPath }, 'safe.directory bootstrap completed for user');
  }

  /**
   * Strict variant of {@link bootstrapSafeDirectoryForUser}: the same idempotent
   * command, but a failure is thrown instead of logged and swallowed. For
   * callers (session ownership conversion) that must not proceed when the
   * entry cannot be established.
   */
  async ensureSafeDirectoryForUser(username: string, repoPath: string): Promise<{ added: boolean }> {
    const outcome = await this.runSafeDirectoryBootstrap(username, repoPath);
    if (outcome.kind === 'spawn-failed') {
      const cause = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      throw new InternalError(`Could not set up git trust (safe.directory) for the shared account: ${cause}`);
    }
    if (outcome.kind === 'non-zero') {
      const { result } = outcome;
      const cause = result.timedOut
        ? 'the command timed out'
        : `exit code ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`;
      throw new InternalError(`Could not set up git trust (safe.directory) for the shared account: ${cause}`);
    }
    const added = outcome.result.stdout.split('\n').includes(SAFE_DIRECTORY_ADDED_MARKER);
    logger.info({ username, repoPath, added }, 'safe.directory entry ensured for user');
    return { added };
  }

  /**
   * Remove the entry again. Only for a caller that was told
   * {@link ensureSafeDirectoryForUser} added it: an entry that was already
   * there is the user's own.
   */
  async removeSafeDirectoryForUser(username: string, repoPath: string): Promise<void> {
    const result = await writeAccountGitConfig(username, () =>
      this._runAsUser({
        username,
        command: `LC_ALL=C git config --global --fixed-value --unset-all safe.directory ${shellEscape(repoPath)}`,
        timeoutMs: SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS,
      }),
    );
    if (result.timedOut || result.exitCode !== 0) {
      throw new InternalError(
        `Could not remove the safe.directory entry: ${result.timedOut ? 'the command timed out' : `exit code ${result.exitCode}`}`,
      );
    }
  }

  private async runSafeDirectoryBootstrap(
    username: string,
    repoPath: string,
  ): Promise<
    | { kind: 'ok'; result: RunAsUserResult }
    | { kind: 'spawn-failed'; error: unknown }
    | { kind: 'non-zero'; result: RunAsUserResult }
  > {
    const escapedPath = shellEscape(repoPath);
    // `--fixed-value` makes git compare the whole stored value with the given
    // one literally (exit 0 on an exact match, 1 when absent). Filtering the
    // line-per-entry output with grep instead would split a path that contains
    // a newline into several patterns, and an entry for one of them would
    // wrongly skip the add. `LC_ALL=C`: a locked config file is told from git's
    // message.
    const command = `if ! git config --global --fixed-value --get-all safe.directory ${escapedPath} >/dev/null 2>&1; then LC_ALL=C git config --global --add safe.directory ${escapedPath} && echo ${SAFE_DIRECTORY_ADDED_MARKER}; fi`;
    let result: RunAsUserResult;
    try {
      result = await writeAccountGitConfig(username, () =>
        this._runAsUser({
          username,
          command,
          timeoutMs: SAFE_DIRECTORY_BOOTSTRAP_TIMEOUT_MS,
        }),
      );
    } catch (error) {
      return { kind: 'spawn-failed', error };
    }
    if (result.timedOut || result.exitCode !== 0) {
      return { kind: 'non-zero', result };
    }
    return { kind: 'ok', result };
  }

  /**
   * Build a template-file sink that materializes directories and files as
   * the requesting user via `runAsUser`. Used by `copyTemplateFiles` so
   * that template entries in a user-owned worktree (elevated branch)
   * inherit the same ownership as the worktree itself.
   *
   * The reader side (template content + variable substitution) stays
   * in-process; only the writer side is elevated. Files are materialized
   * by piping the substituted content through `sh -c 'cat > <dst>'` as
   * the user. Directories are created via `mkdir -p <dir>` as the user.
   *
   * Failure modes: a non-zero exit from the spawn causes the function to
   * throw, which propagates up through `copyTemplateFiles` and is caught
   * by `createWorktree`'s outer try/catch (returns `{ error }` and logs).
   */
  private makeUserOwnedTemplateSink(username: string): TemplateFileSink {
    const runAsUser = this._runAsUser;
    return {
      async mkdir(dirPath: string): Promise<void> {
        const escaped = shellEscape(dirPath);
        const result = await runAsUser({
          username,
          command: `mkdir -p ${escaped}`,
          timeoutMs: TEMPLATE_MATERIALIZE_TIMEOUT_MS,
        });
        if (result.timedOut || result.exitCode !== 0) {
          const detail = result.stderr.trim() || `exit ${result.exitCode}`;
          throw new Error(`mkdir as ${username} failed for ${dirPath}: ${detail}`);
        }
      },
      async writeFile(filePath: string, content: string): Promise<void> {
        const escaped = shellEscape(filePath);
        // `cat > <dst>` is the canonical "write stdin to file" shell
        // idiom. The user's shell receives the bytes via the stdin
        // pipe (runAsUser plumbs `opts.stdin` through Bun.spawn) and
        // creates `<dst>` owned by the user with the user's umask.
        // Production umask=0002 + setgid parent → mode 0664 group
        // agent-console-users, matching the rest of the worktree.
        const result = await runAsUser({
          username,
          command: `cat > ${escaped}`,
          stdin: content,
          timeoutMs: TEMPLATE_MATERIALIZE_TIMEOUT_MS,
        });
        if (result.timedOut || result.exitCode !== 0) {
          const detail = result.stderr.trim() || `exit ${result.exitCode}`;
          throw new Error(`writeFile as ${username} failed for ${filePath}: ${detail}`);
        }
      },
    };
  }

  /**
   * Remove a worktree.
   *
   * When `requestUsername` is provided and elevation engages
   * (`AUTH_MODE=multi-user` + non-server user), `git worktree remove` (and
   * any force-fallback `rm -rf` / `git worktree prune`) is invoked via
   * `runAsUser` so the operations execute as the worktree-owning user. This
   * fixes the `Permission denied` failure mode hit when the server user
   * (`agentconsole`) tries to delete files owned by a delegated user,
   * mirroring the create-side fix.
   *
   * In `AUTH_MODE=none` or when `requestUsername` is null/undefined, the call
   * keeps the historical direct `gitRemoveWorktree` path, preserving the
   * original single-user behaviour (including the existing test surface that
   * mocks `lib/git.ts`).
   */
  async removeWorktree(
    repoPath: string,
    worktreePath: string,
    force: boolean = false,
    requestUsername?: string | null,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Detect the orphaned-worktree case where the primary repo dir was deleted
      // out-of-band. Every git op in the removal path runs with cwd = repoPath, and
      // a nonexistent cwd makes Bun.spawn throw ENOENT (not a GitError with parseable
      // stderr), so the normal git path — including the force fallback's prune — cannot
      // recover. A real-fs existence pre-check on repoPath is the reliable detector.
      //
      // Only ENOENT/ENOTDIR means "missing" — other stat errors (EACCES/EPERM/IO)
      // must NOT route to destructive recovery; let them surface as a failure via
      // the outer catch below.
      let repoExists = false;
      try {
        const stat = await fsPromises.stat(repoPath);
        repoExists = stat.isDirectory();
      } catch (error) {
        const code = isErrnoException(error) ? error.code : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          repoExists = false;
        } else {
          throw error; // caught by the outer catch → { success: false, error }
        }
      }

      if (!repoExists) {
        // Primary repo is gone: the worktree is already orphaned. Recover without
        // git, unconditionally (no `force` required) — recovery of an orphaned
        // worktree is always defensible, and this also satisfies "at minimum force
        // must work". The helper is idempotent and is also used by the deletion
        // service when the repository row itself is unregistered (#815).
        await this.removeOrphanedWorktree(worktreePath, requestUsername);
        logger.warn(
          { worktreePath, repoPath },
          'Primary repo dir missing; removed orphaned worktree without git'
        );
        return { success: true };
      }

      // Orphan-worktree-dir case: worktreePath is gone but the primary
      // repo is OK. Upgrade `force` so the call routes through the existing
      // fallback in `removeWorktreeWithFallback` (rm + prune --expire=now)
      // rather than duplicating recovery here.
      //
      // ENOENT/ENOTDIR-only: other stat errors (EACCES/EPERM/IO) and
      // non-directory hits MUST surface as failure rather than route to
      // destructive recovery.
      //
      // Multi-user carve-out: when elevation engages, the server process
      // may lack stat on a user-owned worktree (parent dir mode 0700). The
      // elevated `git worktree remove` handles its own existence check, so
      // EACCES/EPERM fall through to the elevated path with the caller's
      // `force` unchanged.
      const willElevateRemoval = shouldElevateForUser(requestUsername);
      let effectiveForce = force;
      try {
        const stat = await fsPromises.stat(worktreePath);
        if (!stat.isDirectory()) {
          throw new Error(
            `Worktree path exists but is not a directory: ${worktreePath}`,
          );
        }
      } catch (error) {
        const code = isErrnoException(error) ? error.code : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          effectiveForce = true;
        } else if (
          willElevateRemoval &&
          (code === 'EACCES' || code === 'EPERM')
        ) {
          // Multi-user carve-out: defer the existence check to the elevated
          // remove. `effectiveForce` stays at the caller's value.
        } else {
          throw error;
        }
      }

      if (willElevateRemoval) {
        const elevatedUsername = requestUsername!;
        // Bootstrap the user's `safe.directory` for `repoPath` so the
        // elevated `git worktree remove` (running as the user) does not hit
        // `fatal: detected dubious ownership` on the server-owned source
        // repo. Mirrors the create path (`createWorktree`) which performs
        // the same bootstrap before `git worktree add`. Idempotent.
        await this.bootstrapSafeDirectoryForUser(elevatedUsername, repoPath);
        await this.invokeGitWorktreeRemove({
          worktreePath,
          repoPath,
          force: effectiveForce,
          requestUsername: elevatedUsername,
        });
      } else {
        await gitRemoveWorktree(worktreePath, repoPath, { force: effectiveForce });
      }

      // Remove DB record
      await this.worktreeRepository.deleteByPath(worktreePath);

      logger.info({ worktreePath }, 'Worktree removed');
      return { success: true };
    } catch (error) {
      const message = extractErrorMessage(error);
      logger.error({ err: error, message, worktreePath }, 'Failed to remove worktree');
      return { success: false, error: message };
    }
  }

  /**
   * Elevated runner over {@link removeWorktreeWithFallback}: binds
   * `runAsUser` / `rmRecursiveAsUser` to the requesting user. Throws
   * `GitError` on non-recoverable failure so the outer `removeWorktree`
   * catch keeps its existing branching contract.
   */
  private async invokeGitWorktreeRemove(opts: {
    worktreePath: string;
    repoPath: string;
    force: boolean;
    requestUsername: string;
  }): Promise<void> {
    const runner: WorktreeRemovalRunner = {
      runGit: async (args) => {
        const command = ['git', ...args].map(shellEscape).join(' ');
        const result = await this._runAsUser({
          username: opts.requestUsername,
          command,
          cwd: opts.repoPath,
          timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        });
        return {
          exitCode: result.exitCode,
          stderr: result.stderr,
          timedOut: result.timedOut,
        };
      },
      rmRecursive: async (target) => {
        const rm = await rmRecursiveAsUser(target, opts.requestUsername, {
          timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
          runAsUserImpl: this._runAsUser,
        });
        if (rm.timedOut || rm.exitCode !== 0) {
          const detail = rm.stderr.trim() || `exit code ${rm.exitCode}`;
          throw new GitError(
            `git worktree remove (elevated rm fallback) failed: ${detail}`,
            rm.exitCode,
            rm.stderr,
          );
        }
      },
    };

    await removeWorktreeWithFallback(opts.worktreePath, runner, {
      force: opts.force,
    });
  }

  /**
   * Remove an orphaned worktree without invoking git.
   *
   * Used when a worktree has lost its anchor — either the primary repo
   * directory is gone (see #811), or the repository row itself is no longer
   * registered in memory (see #815). In both cases there is no git context
   * to drive `git worktree remove`, so the recovery is a pure best-effort
   * filesystem + DB cleanup:
   *
   * - `fs.rm` with `force: true` — no-op if the directory is already gone.
   * - `worktreeRepository.deleteByPath` — no-op if the row is already gone.
   *
   * In multi-user mode the worktree directory is owned by the
   * requesting user, so the server-process `fsPromises.rm` would fail with
   * `EACCES`. When `requestUsername` is provided and elevation engages, the
   * removal is routed through `runAsUser` (`rm -rf -- <path>`) so it executes
   * as the worktree owner. The DB-row delete still runs in-process (DB rows
   * are not OS-owned).
   *
   * Idempotent. Callers are responsible for any concurrency guard and any
   * security boundary check on `worktreePath`.
   */
  async removeOrphanedWorktree(
    worktreePath: string,
    requestUsername?: string | null,
  ): Promise<void> {
    if (shouldElevateForUser(requestUsername)) {
      const result = await rmRecursiveAsUser(worktreePath, requestUsername!, {
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        runAsUserImpl: this._runAsUser,
      });
      if (result.timedOut || result.exitCode !== 0) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        throw new Error(
          `Failed to remove orphaned worktree as ${requestUsername!}: ${detail}`,
        );
      }
    } else {
      await fsPromises.rm(worktreePath, { recursive: true, force: true });
    }
    await this.worktreeRepository.deleteByPath(worktreePath);
  }

  /**
   * List branches in a repository.
   *
   * Routes each constituent git invocation through `lib/git.ts` with the
   * provided `requestUsername`. When non-null, lib/git.ts uses `runAsUser`
   * so multi-user mode runs git as the requesting user — picking up that
   * user's PATH, `~/.gitconfig`, and SSH_AUTH_SOCK from their login shell
   * via `sudo -i`. The server's own SSH_AUTH_SOCK is intentionally NOT
   * forwarded: the server runs as a system user (`agentconsole`) which has
   * no useful agent socket of its own. Without this, the user-facing
   * symptom is the "Could not check remote status" banner / dubious
   * ownership errors.
   *
   * Preserves the existing swallow contract: any overall failure returns
   * `{ local: [], remote: [], defaultBranch: null }` so the UI can render a
   * neutral "no branches" view instead of propagating an error.
   */
  async listBranches(
    repoPath: string,
    requestUsername: string | null = null,
  ): Promise<{ local: string[]; remote: string[]; defaultBranch: string | null }> {
    try {
      const [local, remote, defaultBranch] = await Promise.all([
        listLocalBranches(repoPath, requestUsername),
        listRemoteBranches(repoPath, requestUsername),
        this.getDefaultBranch(repoPath, requestUsername),
      ]);

      return { local, remote, defaultBranch };
    } catch (error) {
      logger.error({ err: error }, 'Failed to list branches');
      return { local: [], remote: [], defaultBranch: null };
    }
  }

  /**
   * Get the default branch name from remote origin.
   *
   * See {@link listBranches} for the multi-user / SSH credential rationale.
   */
  async getDefaultBranch(
    repoPath: string,
    requestUsername: string | null = null,
  ): Promise<string | null> {
    return gitGetDefaultBranch(repoPath, requestUsername);
  }

  /**
   * Refresh the default branch reference from remote origin.
   * This updates the local refs/remotes/origin/HEAD to match the remote's default branch.
   *
   * See {@link listBranches} for the multi-user / SSH credential rationale.
   * The network call (`git remote set-head origin -a`) is the SSH-using git
   * invocation here, so running it as the requesting user is critical.
   *
   * @returns The updated default branch name
   * @throws GitError if the command fails (e.g., network error, no remote)
   */
  async refreshDefaultBranch(
    repoPath: string,
    requestUsername: string | null = null,
  ): Promise<string> {
    return gitRefreshDefaultBranch(repoPath, requestUsername);
  }

  /**
   * Check if a worktree path belongs to a specific repository.
   * Uses direct DB lookup instead of listing all worktrees.
   */
  async isWorktreeOf(repoPath: string, worktreePath: string, repositoryId: string): Promise<boolean> {
    // Main worktree is always valid. Compared canonically: `repoPath` is the
    // stored (resolved, symlink-preserving) path, `worktreePath` may be what
    // git printed. A bare repository has no main worktree: its directory is
    // never a worktree of itself, so it falls through to the registry lookup
    // (which has no record for it). The bareness probe runs only when the
    // paths are equal.
    if (
      await canonicalPath(worktreePath) === await canonicalPath(repoPath) &&
      !(await resolveGitDir(repoPath))?.bare
    ) {
      return true;
    }

    // Check DB for registered worktree
    const record = await this.worktreeRepository.findByPath(worktreePath);
    return record !== null && record.repositoryId === repositoryId;
  }

  /**
   * Get the index number for a worktree by its path.
   * Returns 0 for the main worktree (no DB record).
   */
  async getWorktreeIndexNumber(worktreePath: string): Promise<number> {
    const record = await this.worktreeRepository.findByPath(worktreePath);
    return record?.indexNumber ?? 0;
  }

  /**
   * Generate next branch name: wt-{index:3 digits}-{4 random alphanumeric}
   * Uses the next available index from the DB
   */
  async generateNextBranchName(repositoryId: string): Promise<string> {
    const dbRecords = await this.worktreeRepository.findByRepositoryId(repositoryId);
    const nextIndex = this.allocateNextIndex(dbRecords);
    const suffix = generateRandomSuffix(4);

    return `wt-${String(nextIndex).padStart(3, '0')}-${suffix}`;
  }

  /**
   * Allocate the next available index (fills gaps) from DB records
   */
  private allocateNextIndex(records: WorktreeRecord[]): number {
    const usedIndexes = new Set(records.map(r => r.indexNumber));
    let index = 1;
    while (usedIndexes.has(index)) {
      index++;
    }
    return index;
  }

  /**
   * Execute a hook command in a worktree directory.
   * Used for both setup (after creation) and cleanup (before deletion) hooks.
   * Supports template variables: {{WORKTREE_NUM}}, {{BRANCH}}, {{REPO}}, {{WORKTREE_PATH}}
   * Also supports arithmetic expressions like {{WORKTREE_NUM + 3000}}
   *
   * In `AUTH_MODE=multi-user` with a `requestUsername` that differs from the
   * server-process user, the command is routed through
   * `runAsUser` so the hook executes as the worktree-owning user. This is
   * required because the worktree directory and its credentials (gh, ssh)
   * are owned by the requesting user; running the hook as the server user
   * (`agentconsole`) would fail to write user-owned files and would not see
   * the user's gh / ssh auth.
   *
   * The `getCleanChildProcessEnv()` env filter only applies to the
   * non-elevated branch — on the elevated path `sudo -i` resets the env
   * entirely, so the user gets their normal login env plus the four hook
   * variables (`WORKTREE_NUM`, `BRANCH`, `REPO`, `WORKTREE_PATH`) exported
   * via `runAsUser`'s inner-shell `export` mechanism. The branch is gated
   * at this caller (per `.claude/rules/elevation-helpers.md` strict-thin-
   * wrapper contract) rather than threading the filter through `runAsUser`.
   *
   * @param command - The command template to execute
   * @param worktreePath - The worktree directory path (command will run here)
   * @param vars - Template variables for substitution
   * @param context - Caller-command provenance, sandbox config and Bash
   *   permission rules, resolved by the caller via
   *   `caller-command-execution.ts`'s `hookCallerContextFromOriginSession()`.
   * @param requestUsername - When set and elevation would engage, the hook
   *   runs as this user via `runAsUser`. Null / undefined / single-user mode
   *   preserves the historical direct-spawn behaviour verbatim.
   * @param timeoutMs - Optional time box for the command. When set, a command
   *   still running after this many milliseconds is killed and reported as a
   *   failed result. When undefined, no timer is armed and the command runs
   *   unbounded (the setup / cleanup callers).
   * @returns Result with success status, output, and any error message
   */
  async executeHookCommand(
    command: string,
    worktreePath: string,
    vars: { worktreeNum: number; branch: string; repo: string },
    context: CallerCommandContext,
    requestUsername?: string | null,
    timeoutMs?: number,
  ): Promise<HookCommandResult> {
    // Substitute template variables in the command
    const substitutedCommand = substituteVariables(command, {
      worktreeNum: vars.worktreeNum,
      branch: vars.branch,
      repo: vars.repo,
      worktreePath,
    });

    const hookEnv = {
      WORKTREE_NUM: String(vars.worktreeNum),
      BRANCH: vars.branch,
      REPO: vars.repo,
      WORKTREE_PATH: worktreePath,
    };

    logger.info({ worktreePath, command: substitutedCommand }, 'Executing hook command');

    const reportRefusal = this._reportHookRefusal;
    return runCallerHookCommand({
      command: substitutedCommand,
      worktreePath,
      env: hookEnv,
      requestUsername,
      timeoutMs,
      context: reportRefusal
        ? {
            ...context,
            onSandboxRefusal: (findings) =>
              reportRefusal(findings, {
                originSessionId: context.originSessionId,
                username: resolveEffectiveSpawnUsername(requestUsername),
              }),
          }
        : context,
      runAsUserImpl: this._runAsUser,
    });
  }
}
