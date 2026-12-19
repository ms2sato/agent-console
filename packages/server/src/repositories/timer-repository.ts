interface TimerRecordBase {
  id: string;
  sessionId: string;
  workerId: string;
  action: string;
  createdAt: string;
}

/**
 * Domain record for a persisted timer, told apart by `kind`.
 * Matches the fields stored in the timers table (camelCase). A one-shot is stored with
 * `interval_seconds` 0 and the backoff defaults, which are never read; `fire_at` set marks it.
 */
export type TimerRecord =
  | (TimerRecordBase & {
      kind: 'interval';
      intervalSeconds: number;
      backoffFactor: number;
      maxIntervalSeconds: number;
    })
  | (TimerRecordBase & {
      kind: 'once';
      /** UTC ISO 8601 with Z */
      fireAt: string;
    });

/**
 * Repository interface for timer persistence.
 */
export interface TimerRepository {
  /**
   * Save a timer record.
   * @param record - The timer record to persist
   */
  save(record: TimerRecord): Promise<void>;

  /**
   * Delete a timer by its ID.
   * @param id - The timer ID to delete
   */
  delete(id: string): Promise<void>;

  /**
   * Delete all timers belonging to a session.
   * @param sessionId - The session ID whose timers should be deleted
   * @returns The number of deleted rows
   */
  deleteBySessionId(sessionId: string): Promise<number>;

  /**
   * Retrieve all persisted timer records.
   * @returns Array of all timer records
   */
  findAll(): Promise<TimerRecord[]>;
}
