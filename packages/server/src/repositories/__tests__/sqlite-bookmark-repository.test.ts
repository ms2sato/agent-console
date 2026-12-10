/**
 * Sibling test for `SqliteBookmarkRepository`.
 *
 * Unlike `sqlite-artifact-repository.test.ts`, bookmarks have no
 * file-storage component -- this is a pure in-memory-DB test, no real
 * filesystem needed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteBookmarkRepository } from '../sqlite-bookmark-repository.js';

describe('SqliteBookmarkRepository', () => {
  let db: Kysely<Database>;
  let repository: SqliteBookmarkRepository;

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteBookmarkRepository(db);

    // `bookmarks.user_id` carries a real FK to `users.id` -- seed the
    // synthetic users this file's tests attribute bookmarks to.
    const now = new Date().toISOString();
    for (const id of ['user-1', 'user-2', 'user-3', 'shared-1', 'shared-a', 'shared-b']) {
      await db
        .insertInto('users')
        .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: now, updated_at: now })
        .execute();
    }
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe('create', () => {
    it('creates a row and returns the wire summary plus userId', async () => {
      const bookmark = await repository.create({
        id: 'bookmark-1',
        userId: 'user-1',
        url: 'https://example.com',
        title: 'My Bookmark',
        sourceSessionId: 'session-1',
        origin: 'user',
      });

      expect(bookmark).toEqual({
        id: 'bookmark-1',
        userId: 'user-1',
        url: 'https://example.com',
        title: 'My Bookmark',
        createdAt: bookmark.createdAt,
        origin: 'user',
        sourceSessionId: 'session-1',
      });
      // `create`/`findById` return the server-internal BookmarkRecord (wire
      // summary + userId, needed by route handlers to enforce owner-only
      // delete -- see repositories/bookmark-repository.ts). `userId` is NOT
      // part of the wire `Bookmark` type and must never be serialized into
      // an HTTP response (see packages/shared/src/schemas/bookmark.ts).
      expect(Object.keys(bookmark).sort()).toEqual(['createdAt', 'id', 'origin', 'sourceSessionId', 'title', 'url', 'userId'].sort());
    });

    it('creates a bookmark with a null title', async () => {
      const bookmark = await repository.create({
        id: 'bookmark-no-title',
        userId: 'user-1',
        url: 'https://example.com',
        title: null,
        sourceSessionId: null,
        origin: 'user',
      });

      expect(bookmark.title).toBeNull();
    });

    it("round-trips origin: 'agent' through create/findById", async () => {
      const bookmark = await repository.create({
        id: 'bookmark-agent-origin',
        userId: 'user-1',
        url: 'https://example.com',
        title: 'Agent bookmark',
        sourceSessionId: 'session-1',
        origin: 'agent',
      });

      expect(bookmark.origin).toBe('agent');
      const found = await repository.findById('bookmark-agent-origin');
      expect(found?.origin).toBe('agent');
    });

    it("round-trips origin: 'user' through create/findById", async () => {
      const bookmark = await repository.create({
        id: 'bookmark-user-origin',
        userId: 'user-1',
        url: 'https://example.com',
        title: 'User bookmark',
        sourceSessionId: 'session-1',
        origin: 'user',
      });

      expect(bookmark.origin).toBe('user');
      const found = await repository.findById('bookmark-user-origin');
      expect(found?.origin).toBe('user');
    });
  });

  describe('findById', () => {
    it('returns null for a non-existent id', async () => {
      expect(await repository.findById('does-not-exist')).toBeNull();
    });

    it('finds an existing bookmark', async () => {
      await repository.create({
        id: 'bookmark-2',
        userId: 'user-1',
        url: 'https://example.com/found',
        title: 'Found Me',
        sourceSessionId: null,
        origin: 'user',
      });

      const found = await repository.findById('bookmark-2');
      expect(found?.id).toBe('bookmark-2');
      expect(found?.title).toBe('Found Me');
    });
  });

  describe('findByUserIds (single owner)', () => {
    it('returns only the given user\'s bookmarks, newest first', async () => {
      await repository.create({
        id: 'bookmark-old',
        userId: 'user-1',
        url: 'https://example.com/old',
        title: 'Old',
        sourceSessionId: null,
        origin: 'user',
      });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({
        id: 'bookmark-new',
        userId: 'user-1',
        url: 'https://example.com/new',
        title: 'New',
        sourceSessionId: null,
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-other-user',
        userId: 'user-2',
        url: 'https://example.com/other',
        title: 'Other user',
        sourceSessionId: null,
        origin: 'user',
      });

      const results = await repository.findByUserIds(['user-1']);
      expect(results.map((b) => b.id)).toEqual(['bookmark-new', 'bookmark-old']);
    });

    it('returns an empty array for a user with no bookmarks', async () => {
      expect(await repository.findByUserIds(['nobody'])).toEqual([]);
    });
  });

  describe('findByUserIdsAndSourceSessionId (single owner)', () => {
    it('returns only the given user\'s bookmarks within the given session, newest first', async () => {
      await repository.create({
        id: 'bookmark-session-old',
        userId: 'user-1',
        url: 'https://example.com/old',
        title: 'Session Old',
        sourceSessionId: 'session-1',
        origin: 'user',
      });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({
        id: 'bookmark-session-new',
        userId: 'user-1',
        url: 'https://example.com/new',
        title: 'Session New',
        sourceSessionId: 'session-1',
        origin: 'user',
      });
      // Same user, but a different session -- must not appear.
      await repository.create({
        id: 'bookmark-other-session',
        userId: 'user-1',
        url: 'https://example.com/other-session',
        title: 'Other session',
        sourceSessionId: 'session-2',
        origin: 'user',
      });

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1'], 'session-1');
      expect(results.map((b) => b.id)).toEqual(['bookmark-session-new', 'bookmark-session-old']);
    });

    it("does not leak another user's bookmark in the SAME session (polarity direction 1)", async () => {
      await repository.create({
        id: 'bookmark-mine',
        userId: 'user-1',
        url: 'https://example.com/mine',
        title: 'Mine',
        sourceSessionId: 'session-1',
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-theirs',
        userId: 'user-2',
        url: 'https://example.com/theirs',
        title: 'Theirs',
        sourceSessionId: 'session-1',
        origin: 'user',
      });

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1'], 'session-1');
      expect(results.map((b) => b.id)).toEqual(['bookmark-mine']);
    });

    it("does not leak the same user's bookmark from ANOTHER session (polarity direction 2)", async () => {
      await repository.create({
        id: 'bookmark-session-1',
        userId: 'user-1',
        url: 'https://example.com/s1',
        title: 'Session 1',
        sourceSessionId: 'session-1',
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-session-2',
        userId: 'user-1',
        url: 'https://example.com/s2',
        title: 'Session 2',
        sourceSessionId: 'session-2',
        origin: 'user',
      });

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1'], 'session-1');
      expect(results.map((b) => b.id)).toEqual(['bookmark-session-1']);
    });

    it("stays SQL-scoped, not JS-filtered-after-fetch: the caller's own OLDER bookmark in the target session still appears even when the caller has many NEWER bookmarks in OTHER sessions", async () => {
      await repository.create({
        id: 'bookmark-caller-target-old',
        userId: 'user-1',
        url: 'https://example.com/target',
        title: "Caller's own, in target session, created first",
        sourceSessionId: 'session-1',
        origin: 'user',
      });

      // 10 of the SAME user's bookmarks in OTHER sessions, all created
      // AFTER the caller's own target-session bookmark. If the session
      // filter were a post-fetch JS .filter() applied to an already-capped
      // `findByUserIds(['user-1'])` fetch (rather than a single
      // `WHERE user_id = ? AND source_session_id = ?` SQL query), these 10
      // newer same-user rows from other sessions could push the older
      // target-session row out of a capped window before the session
      // filter even runs. This proves the implementation is genuinely
      // scoped by both conditions in one SQL query.
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1));
        await repository.create({
          id: `bookmark-other-session-${i}`,
          userId: 'user-1',
          url: `https://example.com/other-${i}`,
          title: `Other session ${i}`,
          sourceSessionId: 'session-2',
          origin: 'user',
        });
      }

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1'], 'session-1');
      expect(results.map((b) => b.id)).toEqual(['bookmark-caller-target-old']);
    });

    it('returns an empty array for a user/session combination with no bookmarks', async () => {
      expect(await repository.findByUserIdsAndSourceSessionId(['user-1'], 'session-does-not-exist')).toEqual([]);
    });
  });

  describe('findByUserIds (caller plus shared accounts)', () => {
    it('returns rows owned by ANY of the given user ids, newest first, and excludes every other owner', async () => {
      await repository.create({ id: 'bookmark-caller-old', userId: 'user-1', url: 'https://example.com/bookmark-caller-old', title: 'bookmark-caller-old', sourceSessionId: null, origin: 'user' });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({ id: 'bookmark-shared-mid', userId: 'shared-1', url: 'https://example.com/bookmark-shared-mid', title: 'bookmark-shared-mid', sourceSessionId: null, origin: 'user' });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({ id: 'bookmark-caller-new', userId: 'user-1', url: 'https://example.com/bookmark-caller-new', title: 'bookmark-caller-new', sourceSessionId: null, origin: 'user' });
      await repository.create({ id: 'bookmark-stranger', userId: 'user-3', url: 'https://example.com/bookmark-stranger', title: 'bookmark-stranger', sourceSessionId: null, origin: 'user' });

      const results = await repository.findByUserIds(['user-1', 'shared-1']);
      expect(results.map((r) => r.id)).toEqual(['bookmark-caller-new', 'bookmark-shared-mid', 'bookmark-caller-old']);
    });

    it('returns rows of two registered shared accounts together with the caller\'s', async () => {
      await repository.create({ id: 'bookmark-caller', userId: 'user-1', url: 'https://example.com/bookmark-caller', title: 'bookmark-caller', sourceSessionId: null, origin: 'user' });
      await repository.create({ id: 'bookmark-shared-a', userId: 'shared-a', url: 'https://example.com/bookmark-shared-a', title: 'bookmark-shared-a', sourceSessionId: null, origin: 'user' });
      await repository.create({ id: 'bookmark-shared-b', userId: 'shared-b', url: 'https://example.com/bookmark-shared-b', title: 'bookmark-shared-b', sourceSessionId: null, origin: 'user' });
      await repository.create({ id: 'bookmark-stranger', userId: 'user-3', url: 'https://example.com/bookmark-stranger', title: 'bookmark-stranger', sourceSessionId: null, origin: 'user' });

      const results = await repository.findByUserIds(['user-1', 'shared-a', 'shared-b']);
      expect(results.map((r) => r.id).sort()).toEqual(['bookmark-caller', 'bookmark-shared-a', 'bookmark-shared-b']);
    });

    it('returns an empty array for an empty id list (no invalid `in ()` SQL)', async () => {
      await repository.create({ id: 'bookmark-caller', userId: 'user-1', url: 'https://example.com/bookmark-caller', title: 'bookmark-caller', sourceSessionId: null, origin: 'user' });
      expect(await repository.findByUserIds([])).toEqual([]);
    });

    it('is SQL-scoped: many NEWER rows of an unrelated user do not push the caller\'s or the shared account\'s older rows out', async () => {
      await repository.create({ id: 'bookmark-caller-old', userId: 'user-1', url: 'https://example.com/bookmark-caller-old', title: 'bookmark-caller-old', sourceSessionId: null, origin: 'user' });
      await repository.create({ id: 'bookmark-shared-old', userId: 'shared-1', url: 'https://example.com/bookmark-shared-old', title: 'bookmark-shared-old', sourceSessionId: null, origin: 'user' });
      await new Promise((r) => setTimeout(r, 2));
      for (let i = 0; i < 60; i++) {
        await repository.create({ id: `bookmark-stranger-${i}`, userId: 'user-3', url: 'https://example.com/x', title: 't', sourceSessionId: null, origin: 'user' });
      }

      const results = await repository.findByUserIds(['user-1', 'shared-1']);
      expect(results.map((r) => r.id).sort()).toEqual(['bookmark-caller-old', 'bookmark-shared-old']);
    });
  });

  describe('findByUserIdsAndSourceSessionId (caller plus shared accounts)', () => {
    it('returns rows of any given owner within the session, newest first; excludes other owners and other sessions', async () => {
      await repository.create({ id: 'bookmark-caller-old', userId: 'user-1', url: 'https://example.com/bookmark-caller-old', title: 'bookmark-caller-old', sourceSessionId: 'session-1', origin: 'user' });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({ id: 'bookmark-shared-new', userId: 'shared-1', url: 'https://example.com/bookmark-shared-new', title: 'bookmark-shared-new', sourceSessionId: 'session-1', origin: 'user' });
      await repository.create({ id: 'bookmark-caller-other-session', userId: 'user-1', url: 'https://example.com/bookmark-caller-other-session', title: 'bookmark-caller-other-session', sourceSessionId: 'session-2', origin: 'user' });
      await repository.create({ id: 'bookmark-shared-other-session', userId: 'shared-1', url: 'https://example.com/bookmark-shared-other-session', title: 'bookmark-shared-other-session', sourceSessionId: 'session-2', origin: 'user' });
      await repository.create({ id: 'bookmark-stranger-same-session', userId: 'user-3', url: 'https://example.com/bookmark-stranger-same-session', title: 'bookmark-stranger-same-session', sourceSessionId: 'session-1', origin: 'user' });

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1', 'shared-1'], 'session-1');
      expect(results.map((r) => r.id)).toEqual(['bookmark-shared-new', 'bookmark-caller-old']);
    });

    it('returns an empty array for an empty id list', async () => {
      await repository.create({ id: 'bookmark-caller', userId: 'user-1', url: 'https://example.com/bookmark-caller', title: 'bookmark-caller', sourceSessionId: 'session-1', origin: 'user' });
      expect(await repository.findByUserIdsAndSourceSessionId([], 'session-1')).toEqual([]);
    });

    it('is SQL-scoped: many NEWER rows of an unrelated user in the same session do not push the caller\'s or the shared account\'s rows out', async () => {
      await repository.create({ id: 'bookmark-caller-old', userId: 'user-1', url: 'https://example.com/bookmark-caller-old', title: 'bookmark-caller-old', sourceSessionId: 'session-1', origin: 'user' });
      await repository.create({ id: 'bookmark-shared-old', userId: 'shared-1', url: 'https://example.com/bookmark-shared-old', title: 'bookmark-shared-old', sourceSessionId: 'session-1', origin: 'user' });
      await new Promise((r) => setTimeout(r, 2));
      for (let i = 0; i < 60; i++) {
        await repository.create({ id: `bookmark-stranger-${i}`, userId: 'user-3', url: 'https://example.com/x', title: 't', sourceSessionId: 'session-1', origin: 'user' });
      }

      const results = await repository.findByUserIdsAndSourceSessionId(['user-1', 'shared-1'], 'session-1');
      expect(results.map((r) => r.id).sort()).toEqual(['bookmark-caller-old', 'bookmark-shared-old']);
    });
  });

  describe('delete', () => {
    it('removes the row, returning true', async () => {
      await repository.create({
        id: 'bookmark-3',
        userId: 'user-1',
        url: 'https://example.com/delete-me',
        title: 'To delete',
        sourceSessionId: null,
        origin: 'user',
      });

      const deleted = await repository.delete('bookmark-3');
      expect(deleted).toBe(true);

      expect(await repository.findById('bookmark-3')).toBeNull();
    });

    it('returns false for a non-existent id, and does not throw', async () => {
      await expect(repository.delete('never-existed')).resolves.toBe(false);
    });
  });
});
