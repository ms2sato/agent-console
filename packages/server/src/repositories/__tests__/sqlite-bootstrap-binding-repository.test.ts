import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { initializeDatabase } from '../../database/connection.js';
import { SqliteBootstrapBindingRepository } from '../sqlite-bootstrap-binding-repository.js';

const T1 = '2026-12-19T00:00:00.000Z';

describe('SqliteBootstrapBindingRepository', () => {
  let db: Kysely<Database>;
  let repo: SqliteBootstrapBindingRepository;

  beforeEach(async () => {
    db = await initializeDatabase(':memory:');
    repo = new SqliteBootstrapBindingRepository(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('create then find and findByResource return the binding; unknown ones return null', async () => {
    const created = await repo.create({ kind: 'repository', key: 'app', resourceId: 'r1', now: T1 });
    expect(created).toEqual({ kind: 'repository', key: 'app', resourceId: 'r1', createdAt: T1 });
    expect(await repo.find('repository', 'app')).toEqual(created);
    expect(await repo.findByResource('repository', 'r1')).toEqual(created);
    expect(await repo.find('repository', 'nope')).toBeNull();
    expect(await repo.find('session', 'app')).toBeNull();
    expect(await repo.findByResource('repository', 'nope')).toBeNull();
  });

  it('list returns one kind only, ordered by key', async () => {
    await repo.create({ kind: 'repository', key: 'b', resourceId: 'r2', now: T1 });
    await repo.create({ kind: 'repository', key: 'a', resourceId: 'r1', now: T1 });
    await repo.create({ kind: 'session', key: 'a', resourceId: 's1', now: T1 });
    expect((await repo.list('repository')).map((b) => b.key)).toEqual(['a', 'b']);
    expect(await repo.list('timer')).toEqual([]);
  });

  it('a repeated key or a repeated resource of one kind is refused', async () => {
    await repo.create({ kind: 'repository', key: 'a', resourceId: 'r1', now: T1 });
    await expect(repo.create({ kind: 'repository', key: 'a', resourceId: 'r2', now: T1 })).rejects.toThrow();
    await expect(repo.create({ kind: 'repository', key: 'b', resourceId: 'r1', now: T1 })).rejects.toThrow();
  });

  it('repoint changes the resource and keeps created_at; a missing binding reports false', async () => {
    await repo.create({ kind: 'repository', key: 'a', resourceId: 'r1', now: T1 });
    expect(await repo.repoint('repository', 'a', 'r9')).toBe(true);
    expect(await repo.find('repository', 'a')).toEqual({ kind: 'repository', key: 'a', resourceId: 'r9', createdAt: T1 });
    expect(await repo.findByResource('repository', 'r1')).toBeNull();
    expect(await repo.repoint('repository', 'missing', 'r2')).toBe(false);
  });
});
