/**
 * The session keeper's fifth repair: a declared session the server paused is resumed once its folder is
 * visible again. It is asked at the end of each periodic look and works in the keeper's queue. A session a
 * person or an agent paused, or whose origin is not known, is never resumed. Each turn asks the
 * lost-folder repair (`managed-session-folder.ts`) first.
 * Spec: docs/design/bootstrap-config.md, "A session the server paused".
 *
 * Its log lines are a contract (ids and entry keys only, never a path).
 */
import { createLogger } from '../../lib/logger.js';
import {
  ServerStoppingError,
  SessionBusyError,
  SessionDeletingError,
  SessionFolderUnavailableError,
  SessionPausingError,
} from '../../lib/errors.js';
import type { FolderChecker } from '../../lib/folder-check.js';
import type { PersistedSession } from '../../repositories/persisted-types.js';
import { holdsSession, type HeldRecord, type ManagedSessionKeeper } from './managed-session-keeper.js';
import type { FolderSurvey, ManagedSessionFolder } from './managed-session-folder.js';

const defaultLogger = createLogger('bootstrap-keeper');

export interface ManagedSessionResumeDeps {
  keeper: Pick<ManagedSessionKeeper, 'records' | 'limits' | 'enqueue' | 'report'>;
  sessions: {
    /** Whether the session is in memory. */
    isLoaded(sessionId: string): boolean;
    /** Whether the server may act on a session that is not in memory. */
    mayTouch(sessionId: string): boolean;
    findRow(sessionId: string): Promise<PersistedSession | null>;
    /** Write the server's pause on a row that has neither a pause time nor an owner. */
    markPausedByServer(sessionId: string): Promise<boolean>;
    /** The resume a person uses, for a session the server paused. Null when nothing was done. */
    resume(sessionId: string, runResumeCommand: boolean): Promise<object | null>;
  };
  folder: Pick<ManagedSessionFolder, 'survey' | 'look' | 'running' | 'runsResumeCommand'>;
  checkFolder: FolderChecker;
  now(): Date;
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>;
}

/** The series of one session, in memory. */
interface Series {
  /** Failed resumes in a row. */
  failures: number;
  gaveUp: boolean;
  /** Since when the session has been seen running. */
  runningSince: number | undefined;
}

/** Something else holds the session, its folder is away or the server is stopping: nothing went wrong. */
function refused(error: unknown): boolean {
  return (
    error instanceof SessionBusyError ||
    error instanceof SessionPausingError ||
    error instanceof SessionDeletingError ||
    error instanceof SessionFolderUnavailableError ||
    error instanceof ServerStoppingError
  );
}

export class ManagedSessionResume {
  /** By session id: a session that takes an entry's place starts a new series. */
  private readonly series = new Map<string, Series>();
  private readonly logger: NonNullable<ManagedSessionResumeDeps['logger']>;

  constructor(private readonly deps: ManagedSessionResumeDeps) {
    this.logger = deps.logger ?? defaultLogger;
  }

  /** Look at the session of every record once. */
  requestRun(): void {
    const { keeper, sessions, folder } = this.deps;
    const records = keeper.records();
    // One survey for the whole check; each turn waits for it.
    const survey = folder.survey(records);
    for (const record of records) {
      if (!holdsSession(record)) {
        if (record.sessionId !== undefined) this.series.delete(record.sessionId);
        continue;
      }
      const series = this.seriesOf(record.sessionId);
      if (sessions.isLoaded(record.sessionId)) this.seenRunning(series);
      else series.runningSince = undefined;
      keeper.enqueue(record.sessionId, (current) => this.look(record, series, survey, current));
    }
  }

  /** A resume that has held long enough ends the series, whoever resumed. */
  private seenRunning(series: Series): void {
    const now = this.deps.now().getTime();
    series.runningSince ??= now;
    if (now - series.runningSince < this.deps.keeper.limits.stableUptimeMs) return;
    series.failures = 0;
    series.gaveUp = false;
  }

  private async look(
    record: HeldRecord,
    series: Series,
    survey: Promise<FolderSurvey>,
    current: () => boolean,
  ): Promise<void> {
    const { keeper, sessions, checkFolder, folder } = this.deps;
    const { key, sessionId } = record;
    // A session resumed by anyone since the last turn.
    if (sessions.isLoaded(sessionId)) await folder.running(sessionId);
    if ((await folder.look(record, await survey, current)) === 'stop' || !current()) return;
    if (!sessions.mayTouch(sessionId)) return;
    const row = await sessions.findRow(sessionId);
    if (row === null) return;
    if (!row.pausedAt) {
      // A failed write is tried again at the next look and counts as no resume.
      await sessions.markPausedByServer(sessionId);
      return;
    }
    if (row.pausedOrigin !== 'server' || series.gaveUp) return;
    if ((await checkFolder(row.locationPath)).outcome !== 'ok' || !current()) return;

    const attempt = series.failures + 1;
    try {
      const runResumeCommand = folder.runsResumeCommand(sessionId, row.pausedAt);
      if ((await sessions.resume(sessionId, runResumeCommand)) === null) return;
    } catch (error) {
      if (refused(error)) return;
      series.failures = attempt;
      this.logger.warn(
        { key, sessionId, attempt, errorName: error instanceof Error ? error.name : 'unknown' },
        'Resuming a managed session failed',
      );
      if (attempt >= keeper.limits.maxStarts) this.giveUp(key, sessionId, series);
      return;
    }
    series.runningSince = this.deps.now().getTime();
    this.logger.info({ event: 'managed_session_resumed', key, sessionId, attempt }, 'Paused session resumed');
    await folder.running(sessionId);
  }

  private giveUp(key: string, sessionId: string, series: Series): void {
    series.gaveUp = true;
    this.logger.warn(
      { event: 'managed_session_resume_gave_up', key, sessionId, attempts: series.failures },
      'A paused session is not resumed: the server gave up',
    );
    this.deps.keeper.report({ kind: 'session-not-resumed', key, sessionId });
  }

  private seriesOf(sessionId: string): Series {
    let series = this.series.get(sessionId);
    if (series === undefined) {
      series = { failures: 0, gaveUp: false, runningSince: undefined };
      this.series.set(sessionId, series);
    }
    return series;
  }
}
