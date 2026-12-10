/**
 * Sibling test for the bookmark routes.
 *
 * Unlike `artifacts.test.ts`, bookmarks have no file-storage component --
 * this test uses a real in-memory sqlite DB only, no real filesystem
 * needed.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { randomUUID } from 'crypto';
import type { Kysely } from 'kysely';
import type { AppServerMessage, AuthUser } from '@agent-console/shared';
import { BookmarkSchema } from '@agent-console/shared';
import * as v from 'valibot';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteBookmarkRepository } from '../../repositories/sqlite-bookmark-repository.js';
import { bookmarks } from '../bookmarks.js';
import { authMiddleware } from '../../middleware/auth.js';
import { onApiError } from '../../lib/error-handler.js';
import type { AppBindings, AppContext } from '../../app-context.js';
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import type { UserMode, PtySpawnRequest } from '../../services/user-mode.js';
import type { PtyInstance } from '../../lib/pty-provider.js';

// ---------------------------------------------------------------------------
// Test users
// ---------------------------------------------------------------------------

const OWNER: AuthUser = { id: 'owner-1', username: 'owner', homeDir: '/home/owner' };
const OTHER: AuthUser = { id: 'other-1', username: 'other', homeDir: '/home/other' };
// Owners of shared-session items. They are ordinary users rows; only the
// registry decides whether an item they own is visible to everyone.
const SHARED_A: AuthUser = { id: 'shared-a', username: 'shared-a', homeDir: '/home/shared-a' };
const SHARED_B: AuthUser = { id: 'shared-b', username: 'shared-b', homeDir: '/home/shared-b' };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockUserMode(authenticateResult: AuthUser | null): UserMode {
  return {
    authenticate: () => authenticateResult,
    login: async () => null,
    spawnPty: (_request: PtySpawnRequest): PtyInstance => {
      throw new Error('spawnPty not implemented in mock');
    },
  };
}

/**
 * Builds a Hono app that mirrors production layering for `/api/bookmarks`:
 * appContext -> authMiddleware -> route. `authenticateResult` controls
 * whether the simulated request is authenticated.
 */
function buildApp(
  bookmarkRepository: SqliteBookmarkRepository,
  authenticateResult: AuthUser | null,
  broadcastToApp: (msg: AppServerMessage) => void = () => {},
  sharedAccountRegistry: SharedAccountRegistry = SharedAccountRegistry.createDisabled(),
): Hono<AppBindings> {
  const partialContext: Partial<AppContext> = {
    bookmarkRepository,
    userMode: mockUserMode(authenticateResult),
    broadcastToApp,
    sharedAccountRegistry,
  };
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => {
    c.set('appContext', partialContext as AppContext);
    await next();
  });
  app.use('*', authMiddleware);
  app.onError(onApiError);
  app.route('/api/bookmarks', bookmarks);
  return app;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Bookmark routes', () => {
  let db: Kysely<Database>;
  let repository: SqliteBookmarkRepository;

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteBookmarkRepository(db);

    // `bookmarks.user_id` carries a real FK to `users.id` -- seed the two
    // test users this file's tests attribute bookmarks to.
    const now = new Date().toISOString();
    for (const user of [OWNER, OTHER, SHARED_A, SHARED_B]) {
      await db
        .insertInto('users')
        .values({ id: user.id, os_uid: null, username: user.username, home_dir: user.homeDir, created_at: now, updated_at: now })
        .execute();
    }
  });

  afterEach(async () => {
    await db.destroy();
  });

  // =========================================================================
  // GET /api/bookmarks
  // =========================================================================

  describe('GET /api/bookmarks', () => {
    it("returns only the caller's own bookmarks, newest first, matching the BookmarkSchema wire shape", async () => {
      await repository.create({
        id: 'bookmark-old',
        userId: OWNER.id,
        url: 'https://example.com/old',
        title: 'Old',
        sourceSessionId: null,
        origin: 'user',
      });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({
        id: 'bookmark-new',
        userId: OWNER.id,
        url: 'https://example.com/new',
        title: 'New',
        sourceSessionId: null,
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-other-user',
        userId: OTHER.id,
        url: 'https://example.com/other',
        title: "Other user's bookmark",
        sourceSessionId: null,
        origin: 'user',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { bookmarks: unknown[] };
      expect(body.bookmarks).toHaveLength(2);
      expect((body.bookmarks as { title: string }[]).map((b) => b.title)).toEqual(['New', 'Old']);

      // Parse each entry through the real wire schema (closes the Q10 gap:
      // a server-side field addition/removal that valibot would silently
      // strip must fail this parse, not just a hand-checked object shape).
      for (const entry of body.bookmarks) {
        const parsed = v.parse(BookmarkSchema, entry);
        expect(parsed.url).toBeDefined();
        expect(parsed.origin).toBe('user');
        // userId must never leak onto the wire.
        expect((entry as Record<string, unknown>).userId).toBeUndefined();
      }
    });

    it('returns an empty array when the caller has no bookmarks (boundary value)', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { bookmarks: unknown[] };
      expect(body.bookmarks).toEqual([]);
    });

    it('rejects an unauthenticated request with 401', async () => {
      const app = buildApp(repository, null);
      const res = await app.request('/api/bookmarks');
      expect(res.status).toBe(401);
    });

    it("with ?sessionId= present, returns only the caller's bookmarks in that session", async () => {
      await repository.create({
        id: 'bookmark-session-1',
        userId: OWNER.id,
        url: 'https://example.com/in-session',
        title: 'In session',
        sourceSessionId: 'session-1',
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-session-2',
        userId: OWNER.id,
        url: 'https://example.com/other-session',
        title: 'In another session',
        sourceSessionId: 'session-2',
        origin: 'user',
      });
      await repository.create({
        id: 'bookmark-other-user-session-1',
        userId: OTHER.id,
        url: 'https://example.com/other-user',
        title: "Other user's, same session",
        sourceSessionId: 'session-1',
        origin: 'user',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks?sessionId=session-1');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { bookmarks: { title: string }[] };
      expect(body.bookmarks.map((b) => b.title)).toEqual(['In session']);
    });

    it('with ?sessionId= present but the caller has no bookmarks in that session, returns an empty array', async () => {
      await repository.create({
        id: 'bookmark-different-session',
        userId: OWNER.id,
        url: 'https://example.com/different',
        title: 'Different session',
        sourceSessionId: 'session-2',
        origin: 'user',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks?sessionId=session-1');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { bookmarks: unknown[] };
      expect(body.bookmarks).toEqual([]);
    });
  });

  // =========================================================================
  // POST /api/bookmarks
  // =========================================================================

  describe('POST /api/bookmarks', () => {
    it('creates a bookmark with a title and returns the wire shape (no userId/sourceSessionId leak)', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', title: 'My bookmark', sessionId: 'session-1' }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as { bookmark: Record<string, unknown> };
      expect(body.bookmark.url).toBe('https://example.com');
      expect(body.bookmark.title).toBe('My bookmark');
      expect(body.bookmark.userId).toBeUndefined();
      // sourceSessionId is a server-internal BookmarkRecord field (Issue #1520's
      // owning-session resolution for the realtime-refresh delete trigger) --
      // it must never cross the wire, same as userId.
      expect(body.bookmark.sourceSessionId).toBeUndefined();
      expect(body.bookmark.origin).toBe('user');
      expect(Object.keys(body.bookmark).sort()).toEqual(['createdAt', 'id', 'origin', 'title', 'url']);

      v.parse(BookmarkSchema, body.bookmark);

      const stored = await repository.findById(body.bookmark.id as string);
      expect(stored?.userId).toBe(OWNER.id);
      expect(stored?.origin).toBe('user');
      expect(stored?.sourceSessionId).toBe('session-1');
    });

    it('creates a bookmark with title omitted, stored as null title', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', sessionId: 'session-1' }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as { bookmark: Record<string, unknown> };
      expect(body.bookmark.title).toBeNull();
    });

    it('rejects an unauthenticated request with 401', async () => {
      const app = buildApp(repository, null);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(401);
    });

    // -----------------------------------------------------------------------
    // S4: scheme allowlist -- one test per rejected scheme, plus positive
    // controls for the two allowed schemes.
    // -----------------------------------------------------------------------

    it('rejects a javascript: URL scheme with 400', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'javascript:alert(1)', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects a data: URL scheme with 400', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'data:text/html,<script>alert(1)</script>', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects a file: URL scheme with 400', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'file:///etc/passwd', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects a vbscript: URL scheme with 400', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'vbscript:msgbox("hi")', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(400);
    });

    it('accepts an http: URL', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://example.com', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(201);
    });

    it('accepts an https: URL', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', sessionId: 'session-1' }),
      });
      expect(res.status).toBe(201);
    });

    // -----------------------------------------------------------------------
    // Broadcast (realtime refresh trigger)
    // -----------------------------------------------------------------------

    describe('broadcast (realtime refresh trigger, Issue #1632)', () => {
      // Reach measurement: commenting out the `emitBookmarkCreated(...)` call
      // in routes/bookmarks.ts's POST handler makes this test fail (0 calls
      // seen on mockBroadcastToApp, expected 1).
      it('emits exactly one bookmark-created trigger with the posted sessionId after a successful create', async () => {
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request('/api/bookmarks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com', sessionId: 'session-broadcast-1' }),
        });

        expect(res.status).toBe(201);
        const body = (await res.json()) as { bookmark: { id: string } };
        expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
        expect(mockBroadcastToApp).toHaveBeenCalledWith({
          type: 'bookmark-created',
          sessionId: 'session-broadcast-1',
          bookmarkId: body.bookmark.id,
        });
      });

      it('emits no trigger when the create is rejected (400, invalid scheme)', async () => {
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request('/api/bookmarks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'javascript:alert(1)', sessionId: 'session-1' }),
        });

        expect(res.status).toBe(400);
        expect(mockBroadcastToApp).not.toHaveBeenCalled();
      });
    });
  });

  // =========================================================================
  // DELETE /api/bookmarks/:id
  // =========================================================================

  describe('DELETE /api/bookmarks/:id', () => {
    it('lets the owner delete their own bookmark, removing the row', async () => {
      const created = await repository.create({
        id: 'bookmark-to-delete',
        userId: OWNER.id,
        url: 'https://example.com/bye',
        title: 'To delete',
        sourceSessionId: null,
        origin: 'user',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/bookmarks/${created.id}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);

      expect(await repository.findById(created.id)).toBeNull();
    });

    it('rejects a non-owner delete with 403, leaving the row untouched', async () => {
      const created = await repository.create({
        id: 'bookmark-not-yours',
        userId: OWNER.id,
        url: 'https://example.com/mine',
        title: 'Not yours',
        sourceSessionId: null,
        origin: 'user',
      });

      const app = buildApp(repository, OTHER);
      const res = await app.request(`/api/bookmarks/${created.id}`, { method: 'DELETE' });

      expect(res.status).toBe(403);

      const stillThere = await repository.findById(created.id);
      expect(stillThere).not.toBeNull();
      expect(stillThere?.userId).toBe(OWNER.id);
    });

    it('returns 404 for a nonexistent bookmark id', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/bookmarks/does-not-exist', { method: 'DELETE' });
      expect(res.status).toBe(404);
    });

    it('rejects an unauthenticated request with 401', async () => {
      const created = await repository.create({
        id: 'bookmark-unauth-delete',
        userId: OWNER.id,
        url: 'https://example.com',
        title: 'T',
        sourceSessionId: null,
        origin: 'user',
      });

      const app = buildApp(repository, null);
      const res = await app.request(`/api/bookmarks/${created.id}`, { method: 'DELETE' });
      expect(res.status).toBe(401);
    });

    // -----------------------------------------------------------------------
    // Broadcast (realtime refresh trigger)
    // -----------------------------------------------------------------------
    //
    // Deliberately no route-level test for `sourceSessionId === null` on
    // delete -- that branch belongs solely to
    // lib/__tests__/artifact-bookmark-triggers.test.ts (Architect ruling:
    // testing the writer function again through a route would be redundant
    // coverage of the same branch, not a new one).

    describe('broadcast (realtime refresh trigger, Issue #1632)', () => {
      // Reach measurement: commenting out the `emitBookmarkDeleted(...)`
      // call in routes/bookmarks.ts's DELETE handler makes this test fail
      // (0 calls seen on mockBroadcastToApp, expected 1).
      it('emits exactly one bookmark-deleted trigger naming the OWNING session (sourceSessionId) after a successful delete', async () => {
        const created = await repository.create({
          id: 'bookmark-to-delete-broadcast',
          userId: OWNER.id,
          url: 'https://example.com/bye',
          title: 'To delete',
          sourceSessionId: 'session-y',
          origin: 'user',
        });

        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request(`/api/bookmarks/${created.id}`, { method: 'DELETE' });

        expect(res.status).toBe(200);
        expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
        expect(mockBroadcastToApp).toHaveBeenCalledWith({
          type: 'bookmark-deleted',
          sessionId: 'session-y',
          bookmarkId: created.id,
        });
      });

      it('emits no trigger on a non-owner delete (403)', async () => {
        const created = await repository.create({
          id: 'bookmark-not-yours-broadcast',
          userId: OWNER.id,
          url: 'https://example.com/mine',
          title: 'Not yours',
          sourceSessionId: 'session-y',
          origin: 'user',
        });

        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OTHER, mockBroadcastToApp);
        const res = await app.request(`/api/bookmarks/${created.id}`, { method: 'DELETE' });

        expect(res.status).toBe(403);
        expect(mockBroadcastToApp).not.toHaveBeenCalled();
      });

      it('emits no trigger on a not-found delete (404)', async () => {
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request('/api/bookmarks/does-not-exist', { method: 'DELETE' });

        expect(res.status).toBe(404);
        expect(mockBroadcastToApp).not.toHaveBeenCalled();
      });
    });
  });

  // =========================================================================
  // Shared-account items (docs/design/shared-orchestrator-session.md, Permission Model)
  // =========================================================================

  describe('shared-account bookmarks', () => {
  async function seed(userId: string, title: string, sessionId: string | null = null) {
    return repository.create({ id: randomUUID(), userId, url: `https://example.com/${title}`, title, sourceSessionId: sessionId, origin: 'user' });
  }
  async function listTitles(app: Hono<AppBindings>, query = ''): Promise<string[]> {
    const res = await app.request(`/api/bookmarks${query}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bookmarks: { title: string }[] };
    return body.bookmarks.map((b) => b.title).sort();
  }
  async function survives(id: string, _ownerId: string): Promise<boolean> {
    return (await repository.findById(id)) !== null;
  }

    function registryWith(...accounts: { user: AuthUser; resolvable: boolean }[]): SharedAccountRegistry {
      const registry = SharedAccountRegistry.createDisabled();
      for (const { user, resolvable } of accounts) {
        registry.register({ userId: user.id, username: user.username, resolvable });
      }
      return registry;
    }

    // sessionId variants of every list form: the same rule must hold for both.
    for (const withSession of [false, true]) {
      const query = withSession ? '?sessionId=session-1' : '';
      const sess = 'session-1';
      const form = withSession ? 'with ?sessionId=' : 'without ?sessionId=';

      describe(`GET /api/bookmarks ${form}`, () => {
        it("lists the caller's own and a registered shared account's items, not another person's", async () => {
          await seed(OWNER.id, 'mine', sess);
          await seed(SHARED_A.id, 'shared', sess);
          await seed(OTHER.id, 'theirs', sess);

          const app = buildApp(repository, OWNER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
          expect(await listTitles(app, query)).toEqual(['mine', 'shared']);
        });

        it('lists a shared account item for a caller who owns nothing', async () => {
          await seed(SHARED_A.id, 'shared', sess);

          const app = buildApp(repository, OTHER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
          expect(await listTitles(app, query)).toEqual(['shared']);
        });

        it('lists items of a registered shared account that is not resolvable (resolvable: false)', async () => {
          await seed(SHARED_A.id, 'shared', sess);

          const app = buildApp(repository, OWNER, () => {}, registryWith({ user: SHARED_A, resolvable: false }));
          expect(await listTitles(app, query)).toEqual(['shared']);
        });

        it('lists items of two registered shared accounts together with the caller\'s', async () => {
          await seed(OWNER.id, 'mine', sess);
          await seed(SHARED_A.id, 'shared-a', sess);
          await seed(SHARED_B.id, 'shared-b', sess);
          await seed(OTHER.id, 'theirs', sess);

          const registry = registryWith({ user: SHARED_A, resolvable: true }, { user: SHARED_B, resolvable: true });
          const app = buildApp(repository, OWNER, () => {}, registry);
          expect(await listTitles(app, query)).toEqual(['mine', 'shared-a', 'shared-b']);
        });

        it('takes registration and unregistration at runtime into effect on the next request', async () => {
          await seed(SHARED_A.id, 'shared', sess);
          const registry = SharedAccountRegistry.createDisabled();
          const app = buildApp(repository, OWNER, () => {}, registry);

          expect(await listTitles(app, query)).toEqual([]);
          registry.register({ userId: SHARED_A.id, username: SHARED_A.username, resolvable: true });
          expect(await listTitles(app, query)).toEqual(['shared']);
          registry.unregister(SHARED_A.id);
          expect(await listTitles(app, query)).toEqual([]);
        });
      });
    }

    describe('unchanged behaviour', () => {
      for (const withSession of [false, true]) {
        const query = withSession ? '?sessionId=session-1' : '';
        const form = withSession ? 'with ?sessionId=' : 'without ?sessionId=';

        it(`list ${form}: with no registered shared account, only the caller's items are returned`, async () => {
          await seed(OWNER.id, 'mine', 'session-1');
          await seed(SHARED_A.id, 'shared-owner-row', 'session-1');
          await seed(OTHER.id, 'theirs', 'session-1');

          const app = buildApp(repository, OWNER);
          expect(await listTitles(app, query)).toEqual(['mine']);
        });

        it(`list ${form}: another person's item is never listed even while a different account is registered`, async () => {
          await seed(OTHER.id, 'theirs', 'session-1');

          const app = buildApp(repository, OWNER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
          expect(await listTitles(app, query)).toEqual([]);
        });
      }

      it('delete: the owner deletes their own item with no shared account registered', async () => {
        const item = await seed(OWNER.id, 'mine');
        const res = await buildApp(repository, OWNER).request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();
      });

      it("delete: another person's item returns 403 and survives, even while a different account is registered", async () => {
        const item = await seed(OWNER.id, 'not-yours');
        const app = buildApp(repository, OTHER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(403);
        expect(await survives(item.id, OWNER.id)).toBe(true);
      });

      it('delete: a shared-owner row returns 403 when no shared account is registered (same result as before)', async () => {
        const item = await seed(SHARED_A.id, 'shared-owner-row');
        const res = await buildApp(repository, OTHER).request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(403);
        expect(await survives(item.id, SHARED_A.id)).toBe(true);
      });
    });

    describe('DELETE /api/bookmarks/:id', () => {
      it('lets any authenticated user delete an item owned by a registered shared account', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const app = buildApp(repository, OTHER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();

      });

      it('lets a caller delete an item of a shared account that is not resolvable (resolvable: false)', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const app = buildApp(repository, OWNER, () => {}, registryWith({ user: SHARED_A, resolvable: false }));
        const res = await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();
      });

      it('lets a caller delete items of either of two registered shared accounts', async () => {
        const a = await seed(SHARED_A.id, 'shared-a');
        const b = await seed(SHARED_B.id, 'shared-b');
        const registry = registryWith({ user: SHARED_A, resolvable: true }, { user: SHARED_B, resolvable: true });
        const app = buildApp(repository, OTHER, () => {}, registry);
        expect((await app.request(`/api/bookmarks/${a.id}`, { method: 'DELETE' })).status).toBe(200);
        expect((await app.request(`/api/bookmarks/${b.id}`, { method: 'DELETE' })).status).toBe(200);
        expect(await repository.findById(a.id)).toBeNull();
        expect(await repository.findById(b.id)).toBeNull();
      });

      it('takes registration and unregistration at runtime into effect on the next request', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const registry = SharedAccountRegistry.createDisabled();
        const app = buildApp(repository, OTHER, () => {}, registry);

        expect((await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' })).status).toBe(403);
        registry.register({ userId: SHARED_A.id, username: SHARED_A.username, resolvable: true });
        registry.unregister(SHARED_A.id);
        expect((await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' })).status).toBe(403);
        registry.register({ userId: SHARED_A.id, username: SHARED_A.username, resolvable: true });
        expect((await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' })).status).toBe(200);
      });

      it('emits the deleted trigger for a shared-account item delete', async () => {
        const item = await seed(SHARED_A.id, 'shared', 'session-z');
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OTHER, mockBroadcastToApp, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/bookmarks/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      });
    });
  });
});
