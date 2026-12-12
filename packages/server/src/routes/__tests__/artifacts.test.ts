/**
 * Sibling test for the HTML artifact routes (Issue #1312, HTML Artifacts
 * phase 1, S3/S4 -- serving, list, delete).
 *
 * Deliberately built on top of the REAL `SqliteArtifactRepository` (real
 * in-memory sqlite db + real filesystem under `os.tmpdir()`), not memfs +
 * mocks: `GET /:id` calls `lib/artifact-storage.ts`'s `readArtifactFile`
 * directly, which is Bun-native (`Bun.file`) and bypasses the process-global
 * `mock.module('fs/promises')` interception `test-utils.ts` installs (see
 * the parallel note in `repositories/__tests__/sqlite-artifact-repository.test.ts`).
 * A real repository also gives the delete-ownership tests genuine row+file
 * verification instead of asserting mock-call-shape only.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import type { Kysely } from 'kysely';
import * as v from 'valibot';
import type { AppServerMessage, AuthUser } from '@agent-console/shared';
import { ArtifactSchema } from '@agent-console/shared';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteArtifactRepository } from '../../repositories/sqlite-artifact-repository.js';
import { deleteArtifactFile, readArtifactFile, writeArtifactFile } from '../../lib/artifact-storage.js';
import {
  mintArtifactViewerToken,
  consumeArtifactViewerToken,
  ARTIFACT_VIEWER_TOKEN_TTL_MS,
} from '../../lib/artifact-viewer-tokens.js';
import { artifacts, ARTIFACT_SERVING_CSP } from '../artifacts.js';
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
 * Builds a Hono app that mirrors production layering for `/api/artifacts`:
 * appContext -> authMiddleware -> route. `authenticateResult` controls
 * whether the simulated request is authenticated (P4).
 */
function buildApp(
  artifactRepository: SqliteArtifactRepository,
  authenticateResult: AuthUser | null,
  broadcastToApp: (msg: AppServerMessage) => void = () => {},
  sharedAccountRegistry: SharedAccountRegistry = SharedAccountRegistry.createDisabled(),
): Hono<AppBindings> {
  const partialContext: Partial<AppContext> = {
    artifactRepository,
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
  app.route('/api/artifacts', artifacts);
  return app;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Artifact routes', () => {
  const originalHome = process.env.AGENT_CONSOLE_HOME;
  let db: Kysely<Database>;
  let repository: SqliteArtifactRepository;

  beforeEach(async () => {
    process.env.AGENT_CONSOLE_HOME = path.join(os.tmpdir(), `agent-console-artifact-routes-test-${randomUUID()}`);
    db = await createDatabaseForTest();
    repository = new SqliteArtifactRepository(db);

    // `artifacts.user_id` carries a real FK to `users.id` -- seed the two
    // test users this file's tests attribute artifacts to.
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
    if (originalHome !== undefined) {
      process.env.AGENT_CONSOLE_HOME = originalHome;
    } else {
      delete process.env.AGENT_CONSOLE_HOME;
    }
  });

  // =========================================================================
  // ARTIFACT_SERVING_CSP constant
  // =========================================================================

  describe('ARTIFACT_SERVING_CSP', () => {
    it('is the exact fixed string from docs/design/html-artifacts.md §3', () => {
      expect(ARTIFACT_SERVING_CSP).toBe(
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'",
      );
    });

    it('never contains allow-same-origin', () => {
      expect(ARTIFACT_SERVING_CSP).not.toContain('allow-same-origin');
    });
  });

  // =========================================================================
  // GET /api/artifacts/:id
  // =========================================================================

  describe('GET /api/artifacts/:id across an ownership switch', () => {
    /** Serves the first lookup from before the switch and the rest from the database. */
    function staleFirstLookup(real: SqliteArtifactRepository, stale: Awaited<ReturnType<SqliteArtifactRepository['findById']>>) {
      let first = true;
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'findById') {
            return async (id: string) => {
              if (first) {
                first = false;
                return stale;
              }
              return target.findById(id);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    async function moveToSharedOwner(id: string, content: string) {
      await writeArtifactFile(SHARED_A.id, id, content);
      await db.updateTable('artifacts').set({ user_id: SHARED_A.id }).where('id', '=', id).execute();
      await deleteArtifactFile(OWNER.id, id);
    }

    it('serves the file when the row read before the switch named the old owner and the file is already under the new one', async () => {
      const created = await repository.create({ id: randomUUID(), userId: OWNER.id, title: 'Moving', content: '<p>same bytes</p>', sourceSessionId: null });
      const staleRow = await repository.findById(created.id);
      await moveToSharedOwner(created.id, '<p>same bytes</p>');

      const app = buildApp(staleFirstLookup(repository, staleRow), OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, { headers: { 'Sec-Fetch-Dest': 'iframe' } });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<p>same bytes</p>');
    });

    it('still answers 404 when the owner did not change and the file is missing', async () => {
      const created = await repository.create({ id: randomUUID(), userId: OWNER.id, title: 'Gone', content: '<p>x</p>', sourceSessionId: null });
      await deleteArtifactFile(OWNER.id, created.id);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, { headers: { 'Sec-Fetch-Dest': 'iframe' } });

      expect(res.status).toBe(404);
    });

    it('still answers 404 when the owner changed but the file is missing under the new owner too', async () => {
      const created = await repository.create({ id: randomUUID(), userId: OWNER.id, title: 'Lost', content: '<p>x</p>', sourceSessionId: null });
      const staleRow = await repository.findById(created.id);
      await db.updateTable('artifacts').set({ user_id: SHARED_A.id }).where('id', '=', created.id).execute();
      await deleteArtifactFile(OWNER.id, created.id);

      const app = buildApp(staleFirstLookup(repository, staleRow), OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, { headers: { 'Sec-Fetch-Dest': 'iframe' } });

      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/artifacts/:id', () => {
    it('serves stored HTML byte-verbatim with the exact CSP/headers, including a payload a sanitizer would alter', async () => {
      const payload =
        '<html><body><img src=x onerror="alert(1)"><script>window.parent.postMessage("hi","*")</script></body></html>';
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Probe',
        content: payload,
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      // Sec-Fetch-Dest: iframe simulates a legitimate iframe-embedded fetch
      // (what the production viewer shell's <iframe src="..."> load sends
      // per spec) -- this test asserts the byte-serving path specifically,
      // gated by the P6 check added alongside the navigation-jail shell.
      // See the "Sec-Fetch-Dest gating (P6)" describe block below for the
      // gate's own coverage.
      const res = await app.request(`/api/artifacts/${created.id}`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Security-Policy')).toBe(ARTIFACT_SERVING_CSP);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');

      const body = await res.text();
      // Byte-verbatim: a sanitizer would have stripped `onerror`/`<script>`.
      expect(body).toBe(payload);
    });

    it('after an in-place update serves the NEW bytes at the same URL with the same CSP and headers', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Versioned',
        content: '<p>old bytes</p>',
        sourceSessionId: null,
      });
      const app = buildApp(repository, OWNER);
      const headers = { 'Sec-Fetch-Dest': 'iframe' };
      const beforeRes = await app.request(`/api/artifacts/${created.id}`, { headers });
      expect(await beforeRes.text()).toBe('<p>old bytes</p>');

      await repository.update(created.id, { content: '<p>new bytes, differing</p>' });

      const res = await app.request(`/api/artifacts/${created.id}`, { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<p>new bytes, differing</p>');
      expect(res.headers.get('Content-Security-Policy')).toBe(ARTIFACT_SERVING_CSP);
      expect(res.headers.get('Content-Security-Policy')).toBe(beforeRes.headers.get('Content-Security-Policy'));
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    });

    it('returns 404 for a nonexistent artifact id', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts/does-not-exist', {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(res.status).toBe(404);
    });

    it('rejects an unauthenticated request with 401 (P4)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, null);
      const res = await app.request(`/api/artifacts/${created.id}`);
      expect(res.status).toBe(401);
    });

    it('allows any authenticated user to view an artifact they do not own (requirement 3)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Owned by owner',
        content: '<p>owned by owner</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OTHER);
      const res = await app.request(`/api/artifacts/${created.id}`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<p>owned by owner</p>');
    });
  });

  // =========================================================================
  // GET /api/artifacts/:id -- Sec-Fetch-Dest + viewer-token two-tier gate
  // (P6', reworked for Issue #1366 -- header-blind origins). Matrix per the
  // Architect-approved AC:
  //
  //   | Sec-Fetch-Dest    | token                          | expected |
  //   |-------------------|--------------------------------|----------|
  //   | iframe            | any / none                     | serve (token NOT consumed) |
  //   | document / other  | valid                           | redirect (header wins) |
  //   | absent            | valid + unspent, id matches     | serve + token consumed  |
  //   | absent            | spent / expired / absent / wrong-id | redirect |
  // =========================================================================

  describe("GET /api/artifacts/:id -- Sec-Fetch-Dest + viewer-token two-tier gate (P6')", () => {
    it('serves raw bytes when Sec-Fetch-Dest is exactly "iframe" (header wins, no token needed)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<p>x</p>');
    });

    it('serves raw bytes when Sec-Fetch-Dest is "iframe" even with an invalid token present, and does NOT consume a valid token supplied alongside it (header wins outright, token ignored)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      const token = mintArtifactViewerToken(created.id);

      const app = buildApp(repository, OWNER);

      // Invalid token (never minted) -- the header still wins outright.
      const invalidRes = await app.request(`/api/artifacts/${created.id}?vt=not-a-real-token`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(invalidRes.status).toBe(200);

      // Valid token, supplied alongside the header -- same outcome, and the
      // header branch never touches it.
      const res = await app.request(`/api/artifacts/${created.id}?vt=${token}`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(res.status).toBe(200);

      // The token must still be unspent -- the iframe branch never touches
      // it. Consuming it now (via the header-absent path) proves this.
      expect(consumeArtifactViewerToken(token, created.id)).toBe(true);
    });

    it('redirects (302) to the viewer shell when Sec-Fetch-Dest is "document" (a top-level browser navigation), EVEN with a valid token (header wins)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      const token = mintArtifactViewerToken(created.id);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=${token}`, {
        headers: { 'Sec-Fetch-Dest': 'document' },
        redirect: 'manual',
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);

      // The header branch ignores the token entirely -- it must still be
      // unspent afterward.
      expect(consumeArtifactViewerToken(token, created.id)).toBe(true);
    });

    it('redirects (302) to the viewer shell when Sec-Fetch-Dest is ABSENT and no token is supplied -- the fail-closed default for old browsers / non-browser clients (curl, plain fetch), now also the "absent + no token" row', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      // No Sec-Fetch-Dest header at all, no ?vt= query param either.
      const res = await app.request(`/api/artifacts/${created.id}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('serves raw bytes when Sec-Fetch-Dest is ABSENT but a valid, unspent, id-matching token is supplied (header-blind origin fallback, Issue #1366), and consumes the token', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      const token = mintArtifactViewerToken(created.id);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=${token}`, { redirect: 'manual' });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<p>x</p>');

      // Single-use polarity: an immediate second identical request must
      // now redirect, since the token was consumed by the first.
      const secondRes = await app.request(`/api/artifacts/${created.id}?vt=${token}`, { redirect: 'manual' });
      expect(secondRes.status).toBe(302);
      expect(secondRes.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('redirects (302) when the token is already spent (single-use)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      const token = mintArtifactViewerToken(created.id);
      // Spend it directly via the store, mirroring what the route itself
      // does on a first successful serve.
      expect(consumeArtifactViewerToken(token, created.id)).toBe(true);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=${token}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('redirects (302) when the token is expired (TTL honored, fake clock -- no sleeping)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      // Mint with a clock already ARTIFACT_VIEWER_TOKEN_TTL_MS + 1ms in the
      // past, so the token is expired by the time the route (using the
      // real Date.now internally) checks it -- no sleeping required.
      const expiredToken = mintArtifactViewerToken(created.id, () => Date.now() - ARTIFACT_VIEWER_TOKEN_TTL_MS - 1);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=${expiredToken}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('redirects (302) when the token is bound to a DIFFERENT artifact id (id-bound)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });
      const otherArtifact = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Other',
        content: '<p>other</p>',
        sourceSessionId: null,
      });
      const tokenForOther = mintArtifactViewerToken(otherArtifact.id);

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=${tokenForOther}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('redirects (302) when the ?vt= query param is present but empty', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}?vt=`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/artifacts/${created.id}`);
    });

    it('the raw 200 response carries Cache-Control: no-store (closes the browser-cache single-use bypass)', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, {
        headers: { 'Sec-Fetch-Dest': 'iframe' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });
  });

  // =========================================================================
  // GET /api/artifacts
  // =========================================================================

  describe('GET /api/artifacts', () => {
    it("returns only the caller's own artifacts, newest first, matching the ArtifactSchema wire shape", async () => {
      await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Old',
        content: '<p>old</p>',
        sourceSessionId: null,
      });
      await new Promise((r) => setTimeout(r, 2));
      await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'New',
        content: '<p>new</p>',
        sourceSessionId: null,
      });
      await repository.create({
        id: randomUUID(),
        userId: OTHER.id,
        title: "Other user's artifact",
        content: '<p>other</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { artifacts: unknown[] };
      expect(body.artifacts).toHaveLength(2);
      expect((body.artifacts as { title: string }[]).map((a) => a.title)).toEqual(['New', 'Old']);

      // Parse each entry through the real wire schema (closes the Q10 gap:
      // a server-side field addition/removal that valibot would silently
      // strip must fail this parse, not just a hand-checked object shape).
      for (const entry of body.artifacts) {
        const parsed = v.parse(ArtifactSchema, entry);
        expect(parsed.title).toBeDefined();
      }
    });

    it('returns an empty array when the caller has no artifacts (boundary value)', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { artifacts: unknown[] };
      expect(body.artifacts).toEqual([]);
    });

    it('rejects an unauthenticated request with 401', async () => {
      const app = buildApp(repository, null);
      const res = await app.request('/api/artifacts');
      expect(res.status).toBe(401);
    });

    it("with ?sessionId= present, returns only the caller's artifacts in that session", async () => {
      await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'In session',
        content: '<p>in session</p>',
        sourceSessionId: 'session-1',
      });
      await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'In another session',
        content: '<p>other session</p>',
        sourceSessionId: 'session-2',
      });
      await repository.create({
        id: randomUUID(),
        userId: OTHER.id,
        title: "Other user's, same session",
        content: '<p>other user</p>',
        sourceSessionId: 'session-1',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts?sessionId=session-1');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { artifacts: { title: string }[] };
      expect(body.artifacts.map((a) => a.title)).toEqual(['In session']);
    });

    it('with ?sessionId= present but the caller has no artifacts in that session, returns an empty array', async () => {
      await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Different session',
        content: '<p>x</p>',
        sourceSessionId: 'session-2',
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts?sessionId=session-1');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { artifacts: unknown[] };
      expect(body.artifacts).toEqual([]);
    });
  });

  // =========================================================================
  // DELETE /api/artifacts/:id
  // =========================================================================

  describe('DELETE /api/artifacts/:id', () => {
    it('lets the owner delete their own artifact, removing row and file together', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'To delete',
        content: '<p>bye</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OWNER);
      const res = await app.request(`/api/artifacts/${created.id}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);

      expect(await repository.findById(created.id)).toBeNull();
      expect(await readArtifactFile(OWNER.id, created.id)).toBeNull();
    });

    it('rejects a non-owner delete with 403, leaving row and file untouched', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'Not yours',
        content: '<p>mine</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, OTHER);
      const res = await app.request(`/api/artifacts/${created.id}`, { method: 'DELETE' });

      expect(res.status).toBe(403);

      const stillThere = await repository.findById(created.id);
      expect(stillThere).not.toBeNull();
      expect(stillThere?.userId).toBe(OWNER.id);
      expect(await readArtifactFile(OWNER.id, created.id)).toBe('<p>mine</p>');
    });

    it('returns 404 for a nonexistent artifact id', async () => {
      const app = buildApp(repository, OWNER);
      const res = await app.request('/api/artifacts/does-not-exist', { method: 'DELETE' });
      expect(res.status).toBe(404);
    });

    it('rejects an unauthenticated request with 401', async () => {
      const created = await repository.create({
        id: randomUUID(),
        userId: OWNER.id,
        title: 'T',
        content: '<p>x</p>',
        sourceSessionId: null,
      });

      const app = buildApp(repository, null);
      const res = await app.request(`/api/artifacts/${created.id}`, { method: 'DELETE' });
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
      // Reach measurement: commenting out the `emitArtifactDeleted(...)`
      // call in routes/artifacts.ts's DELETE handler makes this test fail
      // (0 calls seen on mockBroadcastToApp, expected 1).
      it('emits exactly one artifact-deleted trigger naming the OWNING session (sourceSessionId) after a successful delete', async () => {
        const created = await repository.create({
          id: randomUUID(),
          userId: OWNER.id,
          title: 'To delete',
          content: '<p>bye</p>',
          sourceSessionId: 'session-y',
        });

        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request(`/api/artifacts/${created.id}`, { method: 'DELETE' });

        expect(res.status).toBe(200);
        expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
        expect(mockBroadcastToApp).toHaveBeenCalledWith({
          type: 'artifact-deleted',
          sessionId: 'session-y',
          artifactId: created.id,
        });
      });

      it('emits no trigger on a non-owner delete (403)', async () => {
        const created = await repository.create({
          id: randomUUID(),
          userId: OWNER.id,
          title: 'Not yours',
          content: '<p>mine</p>',
          sourceSessionId: 'session-y',
        });

        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OTHER, mockBroadcastToApp);
        const res = await app.request(`/api/artifacts/${created.id}`, { method: 'DELETE' });

        expect(res.status).toBe(403);
        expect(mockBroadcastToApp).not.toHaveBeenCalled();
      });

      it('emits no trigger on a not-found delete (404)', async () => {
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OWNER, mockBroadcastToApp);
        const res = await app.request('/api/artifacts/does-not-exist', { method: 'DELETE' });

        expect(res.status).toBe(404);
        expect(mockBroadcastToApp).not.toHaveBeenCalled();
      });
    });
  });

  // =========================================================================
  // Shared-account items (docs/design/shared-orchestrator-session.md, Permission Model)
  // =========================================================================

  describe('shared-account artifacts', () => {
  async function seed(userId: string, title: string, sessionId: string | null = null) {
    return repository.create({ id: randomUUID(), userId, title, content: `<p>${title}</p>`, sourceSessionId: sessionId });
  }
  async function listTitles(app: Hono<AppBindings>, query = ''): Promise<string[]> {
    const res = await app.request(`/api/artifacts${query}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { artifacts: { title: string }[] };
    return body.artifacts.map((a) => a.title).sort();
  }
  async function survives(id: string, ownerId: string): Promise<boolean> {
    return (await repository.findById(id)) !== null && (await readArtifactFile(ownerId, id)) !== null;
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

      describe(`GET /api/artifacts ${form}`, () => {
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
        const res = await buildApp(repository, OWNER).request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();
      });

      it("delete: another person's item returns 403 and survives, even while a different account is registered", async () => {
        const item = await seed(OWNER.id, 'not-yours');
        const app = buildApp(repository, OTHER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(403);
        expect(await survives(item.id, OWNER.id)).toBe(true);
      });

      it('delete: a shared-owner row returns 403 when no shared account is registered (same result as before)', async () => {
        const item = await seed(SHARED_A.id, 'shared-owner-row');
        const res = await buildApp(repository, OTHER).request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(403);
        expect(await survives(item.id, SHARED_A.id)).toBe(true);
      });
    });

    describe('DELETE /api/artifacts/:id', () => {
      it('lets any authenticated user delete an item owned by a registered shared account', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const app = buildApp(repository, OTHER, () => {}, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();
        expect(await readArtifactFile(SHARED_A.id, item.id)).toBeNull();
      });

      it('lets a caller delete an item of a shared account that is not resolvable (resolvable: false)', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const app = buildApp(repository, OWNER, () => {}, registryWith({ user: SHARED_A, resolvable: false }));
        const res = await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await repository.findById(item.id)).toBeNull();
      });

      it('lets a caller delete items of either of two registered shared accounts', async () => {
        const a = await seed(SHARED_A.id, 'shared-a');
        const b = await seed(SHARED_B.id, 'shared-b');
        const registry = registryWith({ user: SHARED_A, resolvable: true }, { user: SHARED_B, resolvable: true });
        const app = buildApp(repository, OTHER, () => {}, registry);
        expect((await app.request(`/api/artifacts/${a.id}`, { method: 'DELETE' })).status).toBe(200);
        expect((await app.request(`/api/artifacts/${b.id}`, { method: 'DELETE' })).status).toBe(200);
        expect(await repository.findById(a.id)).toBeNull();
        expect(await repository.findById(b.id)).toBeNull();
      });

      it('takes registration and unregistration at runtime into effect on the next request', async () => {
        const item = await seed(SHARED_A.id, 'shared');
        const registry = SharedAccountRegistry.createDisabled();
        const app = buildApp(repository, OTHER, () => {}, registry);

        expect((await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' })).status).toBe(403);
        registry.register({ userId: SHARED_A.id, username: SHARED_A.username, resolvable: true });
        registry.unregister(SHARED_A.id);
        expect((await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' })).status).toBe(403);
        registry.register({ userId: SHARED_A.id, username: SHARED_A.username, resolvable: true });
        expect((await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' })).status).toBe(200);
      });

      it('emits the deleted trigger for a shared-account item delete', async () => {
        const item = await seed(SHARED_A.id, 'shared', 'session-z');
        const mockBroadcastToApp = mock((_msg: AppServerMessage) => {});
        const app = buildApp(repository, OTHER, mockBroadcastToApp, registryWith({ user: SHARED_A, resolvable: true }));
        const res = await app.request(`/api/artifacts/${item.id}`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      });
    });
  });
});
