import * as fs from 'fs/promises';
import * as path from 'path';
import type {
  SessionValidationResult,
  SessionValidationIssue,
  SessionsValidationResponse,
} from '@agent-console/shared';
import type { PersistedSession } from '../repositories/persisted-types.js';
import type { SessionRepository } from '../repositories/session-repository.js';
import { listLocalBranchesOrThrow } from '../lib/git.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('session-validation');

interface RepositoryLookup {
  getRepository(id: string): { path: string } | undefined;
}

/** Outcome of a file system check; `unknown` means the check could not run. */
type CheckOutcome = 'ok' | 'missing' | 'unknown';

/** Branch reads shared by the sessions of one validation run, per repository. */
type BranchReads = Map<string, { branches: string[] | null; sessionCount: number }>;

/**
 * Service for validating session integrity.
 *
 * Checks:
 * 1. locationPath exists (directory)
 * 2. For worktree sessions: locationPath is a git repository
 * 3. For worktree sessions: worktreeId (branch) is a local branch of the source repository
 *
 * A check that could not run gives no finding.
 */
export class SessionValidationService {
  constructor(
    private sessionRepository: SessionRepository,
    private repositoryLookup: RepositoryLookup,
  ) {}

  /**
   * Validate a single session
   */
  async validateSession(session: PersistedSession): Promise<SessionValidationResult> {
    const branchReads: BranchReads = new Map();
    const result = await this.validate(session, branchReads);
    this.warnUncheckedBranches(branchReads);
    return result;
  }

  /**
   * Validate all persisted sessions
   */
  async validateAllSessions(): Promise<SessionsValidationResponse> {
    const persistedSessions = await this.sessionRepository.findAll();
    const results: SessionValidationResult[] = [];
    const branchReads: BranchReads = new Map();

    for (const session of persistedSessions) {
      results.push(await this.validate(session, branchReads));
    }
    this.warnUncheckedBranches(branchReads);

    const hasIssues = results.some(r => !r.valid);

    logger.info({
      totalSessions: results.length,
      invalidSessions: results.filter(r => !r.valid).length,
      hasIssues,
    }, 'Session validation completed');

    return { results, hasIssues };
  }

  /**
   * Get only invalid sessions
   */
  async getInvalidSessions(): Promise<SessionValidationResult[]> {
    const response = await this.validateAllSessions();
    return response.results.filter(r => !r.valid);
  }

  private async validate(
    session: PersistedSession,
    branchReads: BranchReads,
  ): Promise<SessionValidationResult> {
    const issues: SessionValidationIssue[] = [];

    // Check 1: Directory exists
    const directory = await this.checkDirectory(session);
    if (directory === 'missing') {
      issues.push({
        type: 'directory_not_found',
        message: `Directory does not exist: ${session.locationPath}`,
      });
      // If directory doesn't exist, we can't check further
      return this.buildResult(session, issues);
    }

    // For worktree sessions, perform git-specific checks
    if (session.type === 'worktree') {
      // Check 2: Is a git repository
      if (directory === 'ok' && (await this.checkGitEntry(session)) === 'missing') {
        issues.push({
          type: 'not_git_repository',
          message: `Not a git repository: ${session.locationPath}`,
        });
        // If not a git repo, we can't check branch
        return this.buildResult(session, issues);
      }

      // Check 3: Branch exists
      const branches = await this.readBranches(session.repositoryId, branchReads);
      if (branches && !branches.includes(session.worktreeId)) {
        issues.push({
          type: 'branch_not_found',
          message: `Branch does not exist: ${session.worktreeId}`,
        });
      }
    }

    return this.buildResult(session, issues);
  }

  private async checkDirectory(session: PersistedSession): Promise<CheckOutcome> {
    try {
      const stat = await fs.stat(session.locationPath);
      return stat.isDirectory() ? 'ok' : 'missing';
    } catch (error) {
      return this.classifyFsError(error, session.id);
    }
  }

  private async checkGitEntry(session: PersistedSession): Promise<CheckOutcome> {
    try {
      // .git is a directory in a regular repository and a file in a worktree
      await fs.access(path.join(session.locationPath, '.git'));
      return 'ok';
    } catch (error) {
      return this.classifyFsError(error, session.id);
    }
  }

  private classifyFsError(error: unknown, sessionId: string): CheckOutcome {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    logger.warn({ sessionId, code }, 'Could not check the session directory');
    return 'unknown';
  }

  /** Read in the source repository, never in the session's worktree. `null` means unreadable. */
  private async readBranches(repositoryId: string, branchReads: BranchReads): Promise<string[] | null> {
    let read = branchReads.get(repositoryId);
    if (!read) {
      const repository = this.repositoryLookup.getRepository(repositoryId);
      let branches: string[] | null = null;
      if (repository) {
        try {
          branches = await listLocalBranchesOrThrow(repository.path);
        } catch {
          // Reported once per run by warnUncheckedBranches
        }
      }
      read = { branches, sessionCount: 0 };
      branchReads.set(repositoryId, read);
    }
    read.sessionCount += 1;
    return read.branches;
  }

  private warnUncheckedBranches(branchReads: BranchReads): void {
    for (const [repositoryId, { branches, sessionCount }] of branchReads) {
      if (branches === null) {
        logger.warn({ repositoryId, sessionCount }, 'Could not check session branches');
      }
    }
  }

  private buildResult(session: PersistedSession, issues: SessionValidationIssue[]): SessionValidationResult {
    return {
      sessionId: session.id,
      session: {
        type: session.type,
        locationPath: session.locationPath,
        worktreeId: session.type === 'worktree' ? session.worktreeId : undefined,
        title: session.title,
      },
      valid: issues.length === 0,
      issues,
    };
  }
}

// Factory function to create validation service with the proper repository
// Use this with the sessionRepository from AppContext
export function createSessionValidationService(
  sessionRepository: SessionRepository,
  repositoryLookup: RepositoryLookup,
): SessionValidationService {
  return new SessionValidationService(sessionRepository, repositoryLookup);
}
