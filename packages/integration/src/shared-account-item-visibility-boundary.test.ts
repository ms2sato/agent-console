/**
 * Boundary test: artifacts and bookmarks owned by a registered shared account
 * are visible to, and deletable by, every authenticated user; items owned by
 * another person are neither listed nor deletable.
 *
 * Drives the REAL app (`routes/api.ts` behind the real auth middleware), the
 * real SQLite repositories and the real `SharedAccountRegistry`, with two
 * authenticated users (A through the real client functions, B through direct
 * requests) and one registered shared account. The registry object is shared by
 * both apps and mutated at runtime, so registration taking effect on the next
 * request is observed through the whole chain.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import type { Hono } from 'hono';

import {
  createTestApp,
  setupTestEnvironment,
  cleanupTestEnvironment,
  TEST_AUTH_USER,
} from '@agent-console/server/src/__tests__/test-utils';
import type { AppBindings } from '@agent-console/server/src/app-context';
import { getDatabase } from '@agent-console/server/src/database/connection';
import { SqliteArtifactRepository } from '@agent-console/server/src/repositories/sqlite-artifact-repository';
import { SqliteBookmarkRepository } from '@agent-console/server/src/repositories/sqlite-bookmark-repository';
import { SharedAccountRegistry } from '@agent-console/server/src/services/shared-account-registry';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { bunPtyProvider } from '@agent-console/server/src/lib/pty-provider';
import { readArtifactFile } from '@agent-console/server/src/lib/artifact-storage';

import { fetchArtifacts, fetchBookmarks } from '@agent-console/client/src/lib/api';

import { createFetchBridge } from './test-utils';

const USER_B = { id: 'user-b', username: 'user-b', homeDir: '/home/user-b' };
const SHARED = { id: 'shared-account', username: 'shared-account', homeDir: '/home/shared-account' };

describe('Boundary: shared-account artifacts and bookmarks', () => {
  let appA: Hono<AppBindings>;
  let appB: Hono<AppBindings>;
  let bridge: ReturnType<typeof createFetchBridge>;
  let artifactRepository: SqliteArtifactRepository;
  let bookmarkRepository: SqliteBookmarkRepository;
  let registry: SharedAccountRegistry;
  let testHome: string;
  const originalHome = process.env.AGENT_CONSOLE_HOME;

  async function seedArtifact(userId: string, title: string) {
    return artifactRepository.create({ id: randomUUID(), userId, title, content: `<p>${title}</p>`, sourceSessionId: 'session-1' });
  }
  async function seedBookmark(userId: string, title: string) {
    return bookmarkRepository.create({
      id: randomUUID(),
      userId,
      url: `https://example.com/${title}`,
      title,
      sourceSessionId: 'session-1',
      origin: 'user',
    });
  }

  beforeEach(async () => {
    await setupTestEnvironment();
    // Artifact bytes are written with Bun-native IO, which bypasses the memfs mock.
    testHome = path.join(os.tmpdir(), `agent-console-shared-item-boundary-${randomUUID()}`);
    process.env.AGENT_CONSOLE_HOME = testHome;

    const now = new Date().toISOString();
    for (const u of [USER_B, SHARED]) {
      await getDatabase()
        .insertInto('users')
        .values({ id: u.id, os_uid: null, username: u.username, home_dir: u.homeDir, created_at: now, updated_at: now })
        .execute();
    }

    artifactRepository = new SqliteArtifactRepository(getDatabase());
    bookmarkRepository = new SqliteBookmarkRepository(getDatabase());
    registry = SharedAccountRegistry.createDisabled();
    registry.register({ userId: SHARED.id, username: SHARED.username, resolvable: true });

    const common = { artifactRepository, bookmarkRepository, sharedAccountRegistry: registry };
    appA = await createTestApp({ ...common, userMode: new SingleUserMode(bunPtyProvider, TEST_AUTH_USER) });
    appB = await createTestApp({ ...common, userMode: new SingleUserMode(bunPtyProvider, USER_B) });
    bridge = createFetchBridge(appA);
  });

  afterEach(async () => {
    bridge.restore();
    await cleanupTestEnvironment();
    Bun.spawnSync(['rm', '-rf', testHome]);
    if (originalHome !== undefined) {
      process.env.AGENT_CONSOLE_HOME = originalHome;
    } else {
      delete process.env.AGENT_CONSOLE_HOME;
    }
  });

  it("artifacts: user A's list holds A's and the shared account's items but not B's, with and without ?sessionId=", async () => {
    await seedArtifact(TEST_AUTH_USER.id, 'a-own');
    await seedArtifact(SHARED.id, 'shared-item');
    await seedArtifact(USER_B.id, 'b-own');

    expect((await fetchArtifacts()).map((a) => a.title).sort()).toEqual(['a-own', 'shared-item']);
    expect((await fetchArtifacts('session-1')).map((a) => a.title).sort()).toEqual(['a-own', 'shared-item']);
  });

  it("bookmarks: user A's list holds A's and the shared account's items but not B's, with and without ?sessionId=", async () => {
    await seedBookmark(TEST_AUTH_USER.id, 'a-own');
    await seedBookmark(SHARED.id, 'shared-item');
    await seedBookmark(USER_B.id, 'b-own');

    expect((await fetchBookmarks()).map((b) => b.title).sort()).toEqual(['a-own', 'shared-item']);
    expect((await fetchBookmarks('session-1')).map((b) => b.title).sort()).toEqual(['a-own', 'shared-item']);
  });

  it("artifacts: B deletes a shared item (row and file gone) but gets 403 on A's item, which survives", async () => {
    const shared = await seedArtifact(SHARED.id, 'shared-item');
    const mine = await seedArtifact(TEST_AUTH_USER.id, 'a-own');

    const ok = await appB.request(`/api/artifacts/${shared.id}`, { method: 'DELETE' });
    expect(ok.status).toBe(200);
    expect(await artifactRepository.findById(shared.id)).toBeNull();
    expect(await readArtifactFile(SHARED.id, shared.id)).toBeNull();

    const refused = await appB.request(`/api/artifacts/${mine.id}`, { method: 'DELETE' });
    expect(refused.status).toBe(403);
    expect(await artifactRepository.findById(mine.id)).not.toBeNull();
    expect(await readArtifactFile(TEST_AUTH_USER.id, mine.id)).not.toBeNull();
  });

  it("bookmarks: B deletes a shared item but gets 403 on A's item, which survives", async () => {
    const shared = await seedBookmark(SHARED.id, 'shared-item');
    const mine = await seedBookmark(TEST_AUTH_USER.id, 'a-own');

    expect((await appB.request(`/api/bookmarks/${shared.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await bookmarkRepository.findById(shared.id)).toBeNull();

    expect((await appB.request(`/api/bookmarks/${mine.id}`, { method: 'DELETE' })).status).toBe(403);
    expect(await bookmarkRepository.findById(mine.id)).not.toBeNull();
  });

  it('unregistering the shared account at runtime hides its items and restores 403 on the next request', async () => {
    const sharedArtifact = await seedArtifact(SHARED.id, 'shared-item');
    await seedBookmark(SHARED.id, 'shared-item');

    expect(await fetchArtifacts()).toHaveLength(1);
    expect(await fetchBookmarks()).toHaveLength(1);

    registry.unregister(SHARED.id);

    expect(await fetchArtifacts()).toEqual([]);
    expect(await fetchBookmarks()).toEqual([]);
    expect((await appB.request(`/api/artifacts/${sharedArtifact.id}`, { method: 'DELETE' })).status).toBe(403);
    expect(await artifactRepository.findById(sharedArtifact.id)).not.toBeNull();
  });
});
