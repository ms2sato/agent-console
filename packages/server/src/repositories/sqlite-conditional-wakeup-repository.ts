import type { Kysely } from 'kysely';
import type {
  ConditionalWakeupRecord,
  ConditionalWakeupRepository,
  ConditionalWakeupTimeoutState,
} from './conditional-wakeup-repository.js';
import type { ConditionalWakeupRow, Database } from '../database/schema.js';

function toRecord(row: ConditionalWakeupRow): ConditionalWakeupRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    workerId: row.worker_id,
    intervalSeconds: row.interval_seconds,
    conditionScript: row.condition_script,
    onTrueMessage: row.on_true_message,
    timeoutSeconds: row.timeout_seconds,
    onTimeoutMessage: row.on_timeout_message,
    timeoutDeadlineAt: row.timeout_deadline_at,
    timeoutRemainingMs: row.timeout_remaining_ms,
    requestUsername: row.request_username,
    createdAt: row.created_at,
  };
}

export class SqliteConditionalWakeupRepository implements ConditionalWakeupRepository {
  constructor(private db: Kysely<Database>) {}

  async insert(record: ConditionalWakeupRecord): Promise<void> {
    await this.db
      .insertInto('conditional_wakeups')
      .values({
        id: record.id,
        session_id: record.sessionId,
        worker_id: record.workerId,
        interval_seconds: record.intervalSeconds,
        condition_script: record.conditionScript,
        on_true_message: record.onTrueMessage,
        timeout_seconds: record.timeoutSeconds,
        on_timeout_message: record.onTimeoutMessage,
        timeout_deadline_at: record.timeoutDeadlineAt,
        timeout_remaining_ms: record.timeoutRemainingMs,
        request_username: record.requestUsername,
        created_at: record.createdAt,
      })
      .execute();
  }

  async updateTimeout(id: string, state: ConditionalWakeupTimeoutState): Promise<void> {
    await this.db
      .updateTable('conditional_wakeups')
      .set({ timeout_deadline_at: state.timeoutDeadlineAt, timeout_remaining_ms: state.timeoutRemainingMs })
      .where('id', '=', id)
      .execute();
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('conditional_wakeups').where('id', '=', id).execute();
  }

  async deleteBySessionId(sessionId: string): Promise<number> {
    const result = await this.db
      .deleteFrom('conditional_wakeups')
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  async findAll(): Promise<ConditionalWakeupRecord[]> {
    const rows = await this.db.selectFrom('conditional_wakeups').selectAll().execute();
    return rows.map(toRecord);
  }
}
