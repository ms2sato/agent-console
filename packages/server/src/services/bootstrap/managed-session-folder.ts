/**
 * The session keeper's repair of a lost folder: a declared session whose worktree folder was removed is
 * paused by the server (when it is running), gets the folder added again from its branch, and is then
 * resumed by `ManagedSessionResume`. The resume half asks this one first, in the same turn of the keeper's
 * queue, so each session gets one look per periodic check. It keeps nothing of git's and deletes nothing.
 * Spec: docs/design/bootstrap-config.md, "A lost folder".
 *
 * Its log lines are a contract (ids, entry keys and fixed reasons only, never a path).
 */
import { createLogger } from '../../lib/logger.js';
import { FOLDER_MISSING_CONFIRM_MS, isFolderMissing, type FolderChecker } from '../../lib/folder-check.js';
import type { PersistedSession, PersistedWorktreeSession } from '../../repositories/persisted-types.js';
import type { RecreateWorktreeResult } from '../worktree-service.js';
import {
  holdsSession,
  type FolderRefusal,
  type HeldRecord,
  type KeptRecord,
  type ManagedFolderState,
  type ManagedSessionKeeper,
  type WorktreeObstacle,
} from './managed-session-keeper.js';

const defaultLogger = createLogger('bootstrap-keeper');

/** A folder is created again at most once per entry in this time. */
const REPAIR_WINDOW_MS = 24 * 60 * 60_000;
/** The wait after the first, second, ... failed add; the last one repeats. */
const ADD_RETRY_MS = [1, 5, 15, 60].map((minutes) => minutes * 60_000);

/** Where a session's folder is and what belongs in it. */
export interface LostFolder {
  repoPath: string;
  worktreePath: string;
  branch: string;
  /** The OS user the session's processes run as. */
  username: string;
}

export interface ManagedSessionFolderDeps {
  keeper: Pick<ManagedSessionKeeper, 'records' | 'report'>;
  sessions: {
    findRow(sessionId: string): Promise<PersistedSession | null>;
    folderState(sessionId: string): ManagedFolderState;
    /** Pause as the server. False when nothing was paused. */
    pause(sessionId: string): Promise<boolean>;
    /** Take the session's lifecycle lock. The release, or null while something else holds it. */
    hold(sessionId: string): (() => void) | null;
    spawnUsername(createdBy: string | undefined): Promise<string>;
  };
  repository(repositoryId: string): { path: string; setupCommand?: string | null } | undefined;
  worktrees: {
    findObstacle(folder: LostFolder): Promise<WorktreeObstacle | null>;
    recreate(folder: LostFolder): Promise<RecreateWorktreeResult>;
    /** False when the set-up failed. */
    setUp(folder: LostFolder, setupCommand: string | null | undefined): Promise<boolean>;
  };
  /** Tell the session's own agent that its folder was created again. Never rejects. */
  notice(key: string, sessionId: string, setUpFailed: boolean): Promise<void>;
  checkFolder: FolderChecker;
  now(): Date;
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn' | 'debug'>;
}

/** What one periodic check saw of all declared sessions. */
export interface FolderSurvey {
  /** Two or more declared sessions, and no folder of any of them can be seen. */
  allAway: boolean;
}

/** `resume`: the resume half takes its turn. `stop`: nothing more for this session in this look. */
export type FolderLook = 'resume' | 'stop';

export class ManagedSessionFolder {
  /** By session id: since when its folder has been seen lost. */
  private readonly lostSince = new Map<string, number>();
  /** By session id: the pause time of the pause this repair made. */
  private readonly pausedByRepair = new Map<string, string>();
  /** By session id: a recreated folder its agent has not been told of yet. */
  private readonly notices = new Map<string, { key: string; setUpFailed: boolean }>();
  /** By entry key. */
  private readonly repairedAt = new Map<string, number>();
  private readonly failedAdds = new Map<string, { count: number; nextAt: number }>();
  private readonly told = new Map<string, Set<FolderRefusal>>();
  /** By entry key: the session the entry held at the last check. */
  private sessionOfKey = new Map<string, string>();
  private allAway = false;
  private readonly logger: NonNullable<ManagedSessionFolderDeps['logger']>;

  constructor(private readonly deps: ManagedSessionFolderDeps) {
    this.logger = deps.logger ?? defaultLogger;
  }

  /** Look at every declared session's folder at once. A read that fails counts as unknown. */
  async survey(records: readonly KeptRecord[]): Promise<FolderSurvey> {
    this.forgetUnheld(records);
    const outcomes = await Promise.all(
      records.filter(holdsSession).map(async ({ sessionId }) => {
        try {
          const row = await this.deps.sessions.findRow(sessionId);
          return row === null ? null : (await this.deps.checkFolder(row.locationPath)).outcome;
        } catch {
          return 'unknown';
        }
      }),
    );
    const seen = outcomes.filter((outcome) => outcome !== null);
    const allAway = seen.length >= 2 && seen.every((outcome) => outcome !== 'ok');
    if (allAway && !this.allAway) {
      this.logger.warn(
        { event: 'managed_session_folders_all_away', count: seen.length },
        'No folder of a declared session can be seen: none is created again',
      );
    }
    this.allAway = allAway;
    return { allAway };
  }

  /** Drop what is kept for a session no record holds any more, and for an entry whose session is not the same. */
  private forgetUnheld(records: readonly KeptRecord[]): void {
    const held = records.filter(holdsSession);
    const sessionIds = new Set(held.map((record) => record.sessionId));
    const sameSession = new Set(
      held.filter(({ key, sessionId }) => this.sessionOfKey.get(key) === sessionId).map((record) => record.key),
    );
    for (const map of [this.lostSince, this.pausedByRepair, this.notices]) {
      for (const sessionId of map.keys()) if (!sessionIds.has(sessionId)) map.delete(sessionId);
    }
    for (const map of [this.repairedAt, this.failedAdds, this.told]) {
      for (const key of map.keys()) if (!sameSession.has(key)) map.delete(key);
    }
    this.sessionOfKey = new Map(held.map(({ key, sessionId }) => [key, sessionId]));
  }

  /** Whether the resume of the session's pause is to run the repository's resume command. */
  runsResumeCommand(sessionId: string, pausedAt: string | undefined): boolean {
    return pausedAt !== undefined && this.pausedByRepair.get(sessionId) === pausedAt;
  }

  /** The session is running again: tell its agent about a folder created again, once. */
  async running(sessionId: string): Promise<void> {
    const pending = this.notices.get(sessionId);
    if (pending === undefined) return;
    this.notices.delete(sessionId);
    await this.deps.notice(pending.key, sessionId, pending.setUpFailed);
  }

  /** One look at one session's folder, with what the survey of the same check saw. */
  async look(record: HeldRecord, survey: FolderSurvey, current: () => boolean): Promise<FolderLook> {
    const { sessionId, key } = record;
    if (survey.allAway) {
      this.lostSince.delete(sessionId);
      return 'resume';
    }
    const row = await this.deps.sessions.findRow(sessionId);
    if (row === null || row.type !== 'worktree' || row.recoveryState === 'orphaned') return 'resume';
    if ((await this.deps.checkFolder(row.locationPath)).outcome === 'ok') {
      this.lostSince.delete(sessionId);
      this.failedAdds.delete(key);
      this.told.delete(key);
      return 'resume';
    }
    const repository = this.deps.repository(row.repositoryId);
    // Without the repository there is no main folder to look at: the folder alone says there is something to tell.
    const lost = repository
      ? await this.isLost(row, repository.path)
      : await isFolderMissing(this.deps.checkFolder, row.locationPath);
    if (!lost) {
      this.lostSince.delete(sessionId);
      return 'stop';
    }
    const now = this.deps.now().getTime();
    const since = this.lostSince.get(sessionId) ?? now;
    this.lostSince.set(sessionId, since);
    if (now - since < FOLDER_MISSING_CONFIRM_MS || !current()) return 'stop';

    const state = this.deps.sessions.folderState(sessionId);
    if (state === 'not-now') return 'stop';
    if (state === 'stopped') {
      // A stopped session with no pause is the resume half's to mark.
      if (!row.pausedAt) return 'resume';
      if (row.pausedOrigin !== 'server') {
        this.tell(record, 'paused-by-person', false);
        return 'stop';
      }
    }
    const paused = state === 'stopped';
    if (repository === undefined) {
      this.tell(record, 'cannot-check', paused);
      return 'stop';
    }
    if (now < (this.failedAdds.get(key)?.nextAt ?? 0)) return 'stop';
    const repairedAt = this.repairedAt.get(key);
    if (repairedAt !== undefined && now - repairedAt < REPAIR_WINDOW_MS) {
      this.tell(record, 'repeated-loss', paused);
      return 'stop';
    }

    let folder: LostFolder;
    let obstacle: WorktreeObstacle | null;
    try {
      folder = {
        repoPath: repository.path,
        worktreePath: row.locationPath,
        branch: row.worktreeId,
        username: await this.deps.sessions.spawnUsername(row.createdBy),
      };
      obstacle = await this.deps.worktrees.findObstacle(folder);
    } catch (error) {
      this.tell(record, 'cannot-check', paused, error);
      return 'stop';
    }
    if (obstacle !== null) {
      this.tell(record, obstacle, paused);
      return 'stop';
    }

    if (state === 'running' && !(await this.pause(record, row, repository.path, current))) return 'stop';
    return this.recreate(record, folder, repository.setupCommand, current);
  }

  /** The folder and the repository rule: anything unknown is never lost. */
  private async isLost(row: PersistedWorktreeSession, repoPath: string): Promise<boolean> {
    return (
      (await isFolderMissing(this.deps.checkFolder, row.locationPath)) &&
      (await this.deps.checkFolder(repoPath)).outcome === 'ok'
    );
  }

  /** Pause a running session whose folder is still lost. True when this made the pause. */
  private async pause(
    { sessionId }: HeldRecord,
    row: PersistedWorktreeSession,
    repoPath: string,
    current: () => boolean,
  ): Promise<boolean> {
    if (!(await this.isLost(row, repoPath))) return false;
    // No await between this and the pause: a pause or a delete that began meanwhile is seen here.
    if (!current() || this.deps.sessions.folderState(sessionId) !== 'running') return false;
    if (!(await this.deps.sessions.pause(sessionId))) return false;
    const after = await this.deps.sessions.findRow(sessionId);
    if (!after?.pausedAt || after.pausedOrigin !== 'server') return false;
    this.pausedByRepair.set(sessionId, after.pausedAt);
    return true;
  }

  /** Add the folder of a session the server paused again, under its lifecycle lock. */
  private async recreate(
    record: HeldRecord,
    folder: LostFolder,
    setupCommand: string | null | undefined,
    current: () => boolean,
  ): Promise<FolderLook> {
    const { sessionId, key } = record;
    const release = this.deps.sessions.hold(sessionId);
    if (release === null) return 'stop';
    try {
      const row = await this.deps.sessions.findRow(sessionId);
      if (!current() || !row?.pausedAt || row.pausedOrigin !== 'server') return 'stop';

      let result: RecreateWorktreeResult;
      try {
        result = await this.deps.worktrees.recreate(folder);
      } catch (error) {
        this.unknown(record, error);
        result = { outcome: 'failed' };
      }
      switch (result.outcome) {
        case 'not-lost':
          return 'resume';
        case 'obstacle':
          this.tell(record, result.obstacle, true);
          return 'stop';
        case 'failed': {
          const count = (this.failedAdds.get(key)?.count ?? 0) + 1;
          const wait = ADD_RETRY_MS[Math.min(count, ADD_RETRY_MS.length) - 1];
          this.failedAdds.set(key, { count, nextAt: this.deps.now().getTime() + wait });
          this.tell(record, 'add-failed', true);
          return 'stop';
        }
        case 'created':
          break;
        default: {
          const _exhaustive: never = result;
          throw new Error(`Unhandled result: ${JSON.stringify(_exhaustive)}`);
        }
      }

      this.repairedAt.set(key, this.deps.now().getTime());
      this.lostSince.delete(sessionId);
      this.failedAdds.delete(key);
      this.told.delete(key);
      const setUpFailed = !(await this.deps.worktrees.setUp(folder, setupCommand));
      this.logger.info(
        { event: 'managed_session_folder_recreated', key, sessionId },
        'Lost folder of a managed session created again',
      );
      this.notices.set(sessionId, { key, setUpFailed });
      this.deps.keeper.report({ kind: 'folder-recreated', key, sessionId, setUpFailed });
      return 'resume';
    } finally {
      release();
    }
  }

  /** Once per entry and reason, until the folder is visible again. */
  private tell({ key, sessionId }: HeldRecord, reason: FolderRefusal, pausedByServer: boolean, error?: unknown): void {
    const reasons = this.told.get(key) ?? new Set<FolderRefusal>();
    if (reasons.has(reason)) return;
    reasons.add(reason);
    this.told.set(key, reasons);
    this.logger.warn(
      {
        event: 'managed_session_folder_not_recreated',
        key,
        sessionId,
        reason,
        ...(error instanceof Error ? { errorName: error.name } : {}),
      },
      'Lost folder of a managed session is not created again',
    );
    this.deps.keeper.report({ kind: 'folder-not-recreated', key, sessionId, reason, pausedByServer });
  }

  private unknown({ key, sessionId }: HeldRecord, error: unknown): void {
    this.logger.debug(
      { key, sessionId, errorName: error instanceof Error ? error.name : 'unknown' },
      'A lost folder could not be repaired in this look',
    );
  }
}
