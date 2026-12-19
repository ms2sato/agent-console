import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteTimerRepository } from '../sqlite-timer-repository.js';
import type { TimerRecord } from '../timer-repository.js';

type IntervalTimerRecord = Extract<TimerRecord, { kind: 'interval' }>;

describe('SqliteTimerRepository', () => {
  let db: Kysely<Database>;
  let repository: SqliteTimerRepository;

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteTimerRepository(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  function createRecord(overrides?: Partial<IntervalTimerRecord>): IntervalTimerRecord {
    return {
      kind: 'interval',
      id: crypto.randomUUID(),
      sessionId: 'session-1',
      workerId: 'worker-1',
      intervalSeconds: 60,
      action: 'check status',
      createdAt: new Date().toISOString(),
      backoffFactor: 1,
      maxIntervalSeconds: 86400,
      ...overrides,
    };
  }

  describe('save and findAll', () => {
    it('should round-trip backoffFactor and maxIntervalSeconds', async () => {
      const record = createRecord({ backoffFactor: 2.5, maxIntervalSeconds: 600 });

      await repository.save(record);

      const results = await repository.findAll();
      expect(results).toEqual([record]);
    });

    it('should save a record and retrieve it with findAll', async () => {
      const record = createRecord();

      await repository.save(record);

      const results = await repository.findAll();
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(record.id);
      expect(results[0].sessionId).toBe(record.sessionId);
      expect(results[0].workerId).toBe(record.workerId);
      expect(results[0]).toMatchObject({ kind: 'interval', intervalSeconds: record.intervalSeconds });
      expect(results[0].action).toBe(record.action);
      expect(results[0].createdAt).toBe(record.createdAt);
    });

    it('should save multiple records and retrieve all', async () => {
      const record1 = createRecord({ id: 'timer-1' });
      const record2 = createRecord({ id: 'timer-2', sessionId: 'session-2' });

      await repository.save(record1);
      await repository.save(record2);

      const results = await repository.findAll();
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.id).sort()).toEqual(['timer-1', 'timer-2']);
    });
  });

  describe('delete', () => {
    it('should delete a record by id', async () => {
      const record = createRecord();
      await repository.save(record);

      await repository.delete(record.id);

      const results = await repository.findAll();
      expect(results).toHaveLength(0);
    });

    it('should not throw when deleting non-existent id', async () => {
      await repository.delete('non-existent');
      // No error thrown
    });
  });

  describe('deleteBySessionId', () => {
    it('should delete all timers for a session and return count', async () => {
      const record1 = createRecord({ id: 'timer-1', sessionId: 'session-1' });
      const record2 = createRecord({ id: 'timer-2', sessionId: 'session-1' });
      const record3 = createRecord({ id: 'timer-3', sessionId: 'session-2' });

      await repository.save(record1);
      await repository.save(record2);
      await repository.save(record3);

      const deletedCount = await repository.deleteBySessionId('session-1');
      expect(deletedCount).toBe(2);

      const remaining = await repository.findAll();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sessionId).toBe('session-2');
    });

    it('should return 0 when no timers match the session', async () => {
      const count = await repository.deleteBySessionId('non-existent-session');
      expect(count).toBe(0);
    });
  });

  describe('one-shot records', () => {
    const onceRecord: Extract<TimerRecord, { kind: 'once' }> = {
      kind: 'once',
      id: 'once-1',
      sessionId: 'session-1',
      workerId: 'worker-1',
      action: 'remind me',
      createdAt: '2026-12-19T00:00:00.000Z',
      fireAt: '2027-01-05T00:00:00.000Z',
    };

    it('round-trips a once record', async () => {
      await repository.save(onceRecord);

      expect(await repository.findAll()).toEqual([onceRecord]);
    });

    it('stores interval_seconds 0, the backoff defaults and fire_at for a once record', async () => {
      await repository.save(onceRecord);

      const row = await db.selectFrom('timers').selectAll().executeTakeFirstOrThrow();
      expect([row.interval_seconds, row.backoff_factor, row.max_interval_seconds, row.fire_at]).toEqual([
        0,
        1,
        86400,
        '2027-01-05T00:00:00.000Z',
      ]);
    });

    it('reads an existing row (fire_at NULL) as an interval record', async () => {
      // Raw SQL, the shape a row written before the one-shot kind existed has: no fire_at, column defaults for the rest.
      await sql`
        INSERT INTO timers (id, session_id, worker_id, interval_seconds, action, created_at)
        VALUES ('old-1', 'session-1', 'worker-1', 60, 'check', '2026-12-19T00:00:00.000Z')
      `.execute(db);

      const [record] = await repository.findAll();

      expect(record).toEqual({
        kind: 'interval',
        id: 'old-1',
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check',
        createdAt: '2026-12-19T00:00:00.000Z',
        backoffFactor: 1,
        maxIntervalSeconds: 86400,
      });
    });

    it('stores fire_at NULL for an interval record', async () => {
      await repository.save(createRecord({ id: 'i-1' }));

      const row = await db.selectFrom('timers').selectAll().executeTakeFirstOrThrow();
      expect(row.fire_at).toBeNull();
    });

    it('deleteBySessionId removes once records too', async () => {
      await repository.save(onceRecord);

      expect(await repository.deleteBySessionId('session-1')).toBe(1);
      expect(await repository.findAll()).toEqual([]);
    });
  });

  describe('findAll', () => {
    it('should return empty array on fresh database', async () => {
      const results = await repository.findAll();
      expect(results).toEqual([]);
    });
  });
});
