/**
 * Domain record for a persisted conditional wakeup (camelCase form of the
 * `conditional_wakeups` table). `conditionScript`, `onTrueMessage` and
 * `onTimeoutMessage` may contain secrets and are never logged.
 */
export interface ConditionalWakeupRecord {
  id: string;
  sessionId: string;
  workerId: string;
  intervalSeconds: number;
  conditionScript: string;
  onTrueMessage: string;
  /** null: no timeout */
  timeoutSeconds: number | null;
  onTimeoutMessage: string | null;
  /** ISO 8601 UTC; set while running */
  timeoutDeadlineAt: string | null;
  /** Set while the session is paused */
  timeoutRemainingMs: number | null;
  /** OS user frozen at creation; null: no elevation */
  requestUsername: string | null;
  createdAt: string;
}

/** The two columns that change over a wakeup's life. */
export interface ConditionalWakeupTimeoutState {
  timeoutDeadlineAt: string | null;
  timeoutRemainingMs: number | null;
}

export interface ConditionalWakeupRepository {
  insert(record: ConditionalWakeupRecord): Promise<void>;
  updateTimeout(id: string, state: ConditionalWakeupTimeoutState): Promise<void>;
  delete(id: string): Promise<void>;
  /** @returns The number of deleted rows */
  deleteBySessionId(sessionId: string): Promise<number>;
  findAll(): Promise<ConditionalWakeupRecord[]>;
}
