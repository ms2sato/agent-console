import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteConditionalWakeupRepository } from '../sqlite-conditional-wakeup-repository.js';
import type { ConditionalWakeupRecord } from '../conditional-wakeup-repository.js';

const TS = '2026-12-26T00:00:00.000Z';

describe('SqliteConditionalWakeupRepository', () => {
  let db: Kysely<Database>;
  let repository: SqliteConditionalWakeupRepository;

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteConditionalWakeupRepository(db);
    for (const id of ['s1', 's2']) {
      await db
        .insertInto('sessions')
        .values({ id, type: 'quick', location_path: `/tmp/${id}`, created_at: TS, updated_at: TS })
        .execute();
    }
  });

  afterEach(async () => {
    await db.destroy();
  });

  const record = (overrides: Partial<ConditionalWakeupRecord> = {}): ConditionalWakeupRecord => ({
    id: 'wk-1',
    sessionId: 's1',
    workerId: 'w1',
    intervalSeconds: 30,
    conditionScript: 'test -f x',
    onTrueMessage: 'there',
    timeoutSeconds: 60,
    onTimeoutMessage: 'late',
    timeoutDeadlineAt: TS,
    timeoutRemainingMs: null,
    requestUsername: 'alice',
    createdAt: TS,
    ...overrides,
  });

  it('round-trips every column, including NULLs', async () => {
    const bare = record({
      id: 'wk-2',
      timeoutSeconds: null,
      onTimeoutMessage: null,
      timeoutDeadlineAt: null,
      requestUsername: null,
    });
    await repository.insert(record());
    await repository.insert(bare);

    expect(await repository.findAll()).toEqual([record(), bare]);
  });

  it('rejects a repeated id and an unknown session', async () => {
    await repository.insert(record());

    await expect(repository.insert(record())).rejects.toThrow();
    await expect(repository.insert(record({ id: 'wk-3', sessionId: 'gone' }))).rejects.toThrow();
  });

  it('updates only the two timeout columns', async () => {
    await repository.insert(record());

    await repository.updateTimeout('wk-1', { timeoutDeadlineAt: null, timeoutRemainingMs: 1234 });

    expect(await repository.findAll()).toEqual([record({ timeoutDeadlineAt: null, timeoutRemainingMs: 1234 })]);
  });

  it('deletes by id and by session', async () => {
    await repository.insert(record());
    await repository.insert(record({ id: 'wk-2' }));
    await repository.insert(record({ id: 'wk-3', sessionId: 's2' }));

    await repository.delete('wk-1');
    expect(await repository.deleteBySessionId('s1')).toBe(1);
    expect(await repository.deleteBySessionId('s1')).toBe(0);
    expect((await repository.findAll()).map((r) => r.id)).toEqual(['wk-3']);
  });
});
