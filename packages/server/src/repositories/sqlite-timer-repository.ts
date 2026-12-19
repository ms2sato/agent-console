import type { Kysely } from 'kysely';
import type { TimerRepository, TimerRecord } from './timer-repository.js';
import type { Database, TimerRow } from '../database/schema.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('sqlite-timer-repository');

/** A one-shot row's `interval_seconds` is NOT NULL but never read; the backoff columns take their column defaults. */
const ONCE_INTERVAL_SECONDS_PLACEHOLDER = 0;
const ONCE_BACKOFF_FACTOR_DEFAULT = 1;
const ONCE_MAX_INTERVAL_SECONDS_DEFAULT = 86400;

/**
 * Convert a database timer row (snake_case) to a domain record (camelCase).
 */
function toTimerRecord(row: TimerRow): TimerRecord {
  if (row.fire_at !== null) {
    return {
      kind: 'once',
      id: row.id,
      sessionId: row.session_id,
      workerId: row.worker_id,
      action: row.action,
      createdAt: row.created_at,
      fireAt: row.fire_at,
    };
  }
  return {
    kind: 'interval',
    id: row.id,
    sessionId: row.session_id,
    workerId: row.worker_id,
    intervalSeconds: row.interval_seconds,
    action: row.action,
    createdAt: row.created_at,
    backoffFactor: row.backoff_factor,
    maxIntervalSeconds: row.max_interval_seconds,
  };
}

export class SqliteTimerRepository implements TimerRepository {
  constructor(private db: Kysely<Database>) {}

  async save(record: TimerRecord): Promise<void> {
    const common = {
      id: record.id,
      session_id: record.sessionId,
      worker_id: record.workerId,
      action: record.action,
      created_at: record.createdAt,
    };
    await this.db
      .insertInto('timers')
      .values(
        record.kind === 'once'
          ? {
              ...common,
              interval_seconds: ONCE_INTERVAL_SECONDS_PLACEHOLDER,
              backoff_factor: ONCE_BACKOFF_FACTOR_DEFAULT,
              max_interval_seconds: ONCE_MAX_INTERVAL_SECONDS_DEFAULT,
              fire_at: record.fireAt,
            }
          : {
              ...common,
              interval_seconds: record.intervalSeconds,
              backoff_factor: record.backoffFactor,
              max_interval_seconds: record.maxIntervalSeconds,
              fire_at: null,
            },
      )
      .execute();

    logger.debug({ timerId: record.id, sessionId: record.sessionId }, 'Timer saved');
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('timers').where('id', '=', id).execute();
    logger.debug({ timerId: id }, 'Timer deleted');
  }

  async deleteBySessionId(sessionId: string): Promise<number> {
    const result = await this.db
      .deleteFrom('timers')
      .where('session_id', '=', sessionId)
      .executeTakeFirst();

    const count = Number(result.numDeletedRows);
    logger.debug({ sessionId, count }, 'Timers deleted by session');
    return count;
  }

  async findAll(): Promise<TimerRecord[]> {
    const rows = await this.db.selectFrom('timers').selectAll().execute();
    return rows.map(toTimerRecord);
  }
}
