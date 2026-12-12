/**
 * Sibling test for `SessionOwnershipConversionService` (Issue #2384).
 *
 * Real SQLite (in memory) and real artifact files on the real filesystem under
 * `os.tmpdir()` (artifact storage is Bun-native and bypasses the memfs
 * interception; see `lib/__tests__/artifact-storage.test.ts`). Pause, resume,
 * the wakeup manager and the `safe.directory` bootstrap are injected fakes.
 * Faults inside the transaction are injected with SQLite triggers, so no
 * production seam exists only for the tests.
 *
 * The part that needs the real WorkerManager (what the rendered agent commands
 * contain) is in `session-ownership-conversion-service-resume.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { $ } from 'bun';
import type { AgentWorker, ConditionalWakeupInfo, Session } from '@agent-console/shared';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import {
  composeConversionHandoff,
  composeInitialPromptWithHandoff,
  selectHandoffRecipient,
  SessionOwnershipConversionService,
  type ConversionCaller,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import { FRESH_START_SDK_SESSION_ID, resolveStartupIntent } from '../startup-intent.js';
import { hasUndeliveredInitialPrompt } from '../embedded-agent-worker-service.js';
import { copyArtifactFile, deleteArtifactFile, readArtifactFile, writeArtifactFile } from '../../lib/artifact-storage.js';
import { getArtifactFilePath } from '../../lib/config.js';
import {
  ForbiddenError,
  InternalError,
  NotFoundError,
  SessionAlreadySharedError,
  SessionConversionConflictError,
  ValidationError,
} from '../../lib/errors.js';
import {
  buildInternalEmbeddedAgentWorker,
  buildInternalWorktreeSession,
  buildPersistedAgentWorker,
  buildPersistedEmbeddedAgentWorker,
  buildPersistedGitDiffWorker,
  buildPersistedQuickSession,
  buildPersistedWorktreeSession,
  buildWorktreeSession,
} from '../../__tests__/utils/build-test-data.js';
import type { PersistedWorker } from '../../repositories/persisted-types.js';

const PREV = 'user-prev';
const SHARED = 'user-shared';
const OTHER = 'user-other';
const SID = 'session-1';
const REPO_ID = 'repo-1';
const LOCATION = '/wt/feature';
const SHARED_USERNAME = 'shared-acct';
const CALLER: ConversionCaller = { id: PREV, username: 'alice' };
const FIXED_NOW = new Date('2026-12-11T01:02:03.000Z');

type Fault = 'workers-update' | 'sessions-restore';

describe('SessionOwnershipConversionService', () => {
  const originalHome = process.env.AGENT_CONSOLE_HOME;
  let scratchHome: string;
  let db: Kysely<Database>;
  let repo: SqliteSessionRepository;
  let calls: string[];
  let live: Set<string>;
  let wakeups: ConditionalWakeupInfo[];
  let memo: string | null;
  let resumeResults: Array<'ok' | 'null' | 'throw'>;
  let ownerSeenByResume: Array<string | null>;
  let authMode: 'none' | 'multi-user';
  let boundAccount: string | null | undefined;
  let sharedEntryResolvable: boolean;
  let lifecycleLocks: Set<string>;

  beforeEach(async () => {
    scratchHome = path.join(os.tmpdir(), `agent-console-conversion-test-${randomUUID()}`);
    process.env.AGENT_CONSOLE_HOME = scratchHome;
    db = await createDatabaseForTest();
    repo = new SqliteSessionRepository(db);
    calls = [];
    live = new Set([SID]);
    wakeups = [];
    memo = 'Remember the migration plan.';
    resumeResults = [];
    ownerSeenByResume = [];
    authMode = 'multi-user';
    boundAccount = SHARED;
    sharedEntryResolvable = true;
    lifecycleLocks = new Set();

    const ts = new Date().toISOString();
    for (const id of [PREV, SHARED, OTHER]) {
      await db
        .insertInto('users')
        .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: ts, updated_at: ts })
        .execute();
    }
    for (const id of [SHARED, OTHER]) {
      await db.insertInto('shared_accounts').values({ user_id: id, created_by: null }).execute();
    }
    await db
      .insertInto('repositories')
      .values({ id: REPO_ID, name: REPO_ID, path: '/repo-1', shared_account_user_id: SHARED })
      .execute();
  });

  afterEach(async () => {
    // The artifact files are real files under a per-test scratch home; remove them.
    await $`rm -r -f ${scratchHome}`.quiet();
    if (originalHome !== undefined) process.env.AGENT_CONSOLE_HOME = originalHome;
    else delete process.env.AGENT_CONSOLE_HOME;
  });

  // ---------- fixtures ----------

  function wakeup(id: string, overrides: Partial<ConditionalWakeupInfo> = {}): ConditionalWakeupInfo {
    return {
      id,
      sessionId: SID,
      workerId: 'w-agent-1',
      intervalSeconds: 30,
      conditionScript: `test -f /tmp/${id}`,
      onTrueMessage: `file ${id} appeared`,
      createdAt: '2026-12-10T00:00:00.000Z',
      checkCount: 0,
      status: 'suspended',
      ...overrides,
    };
  }

  async function seedWorktreeSession(opts: {
    id?: string;
    createdBy?: string;
    initiatedBy?: string;
    workers?: PersistedWorker[];
    initialPrompt?: string;
    initialPromptDelivered?: boolean;
  } = {}): Promise<void> {
    await repo.save(
      buildPersistedWorktreeSession({
        id: opts.id ?? SID,
        locationPath: LOCATION,
        repositoryId: REPO_ID,
        worktreeId: 'feature',
        createdBy: opts.createdBy ?? PREV,
        initiatedBy: opts.initiatedBy,
        initialPrompt: opts.initialPrompt,
        initialPromptDelivered: opts.initialPromptDelivered,
        workers: opts.workers ?? [defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z')],
      }),
    );
  }

  function defaultAgentWorker(id: string, createdAt: string, overrides: Record<string, unknown> = {}): PersistedWorker {
    return buildPersistedAgentWorker({
      id,
      createdAt,
      sdkSessionId: `old-conversation-${id}`,
      deliverInitialPromptOnActivation: true,
      ...overrides,
    });
  }

  async function addArtifact(id: string, userId: string, sessionId: string | null, content = `<p>${id}</p>`) {
    await writeArtifactFile(userId, id, content);
    await db
      .insertInto('artifacts')
      .values({
        id,
        user_id: userId,
        title: id,
        created_at: FIXED_NOW.toISOString(),
        size_bytes: content.length,
        updated_at: null,
        source_session_id: sessionId,
      })
      .execute();
  }

  async function addBookmark(id: string, userId: string, sessionId: string | null) {
    await db
      .insertInto('bookmarks')
      .values({
        id,
        user_id: userId,
        source_session_id: sessionId,
        url: `https://example.com/${id}`,
        title: id,
        created_at: FIXED_NOW.toISOString(),
      })
      .execute();
  }

  /** Everything the conversion may touch or must leave alone, minus `updated_at` (which a revert legitimately bumps). */
  async function dump() {
    const sessions = await db.selectFrom('sessions').selectAll().orderBy('id').execute();
    const workers = await db.selectFrom('workers').selectAll().orderBy('id').execute();
    const strip = <T extends { updated_at?: unknown }>(rows: T[]) => rows.map(({ updated_at: _u, ...rest }) => rest);
    return {
      sessions: strip(sessions),
      workers: strip(workers),
      artifacts: await db.selectFrom('artifacts').selectAll().orderBy('id').execute(),
      bookmarks: await db.selectFrom('bookmarks').selectAll().orderBy('id').execute(),
      todos: await db.selectFrom('todos').selectAll().orderBy('id').execute(),
      timers: await db.selectFrom('timers').selectAll().orderBy('id').execute(),
    };
  }

  async function sessionRow() {
    return db.selectFrom('sessions').where('id', '=', SID).selectAll().executeTakeFirstOrThrow();
  }

  async function ownerOf(table: 'artifacts' | 'bookmarks', id: string): Promise<string> {
    const row = await db.selectFrom(table).where('id', '=', id).select('user_id').executeTakeFirstOrThrow();
    return row.user_id;
  }

  async function injectFault(fault: Fault) {
    if (fault === 'workers-update') {
      await sql`CREATE TRIGGER fault_workers BEFORE UPDATE ON workers BEGIN SELECT RAISE(ABORT, 'forced failure'); END`.execute(db);
    } else {
      await sql`CREATE TRIGGER fault_sessions_restore BEFORE UPDATE ON sessions WHEN NEW.created_by = 'user-prev' BEGIN SELECT RAISE(ABORT, 'forced revert failure'); END`.execute(db);
    }
  }

  async function clearFaults() {
    await sql`DROP TRIGGER IF EXISTS fault_workers`.execute(db);
    await sql`DROP TRIGGER IF EXISTS fault_sessions_restore`.execute(db);
  }

  function makeDeps(overrides: Partial<SessionOwnershipConversionDeps> = {}): SessionOwnershipConversionDeps {
    return {
      db,
      getAuthMode: () => authMode,
      // Default in-process stand-in for the shared lifecycle lock
      // (production: `SessionManager.acquireSessionLifecycleLock` /
      // `.releaseSessionLifecycleLock`, backed by `SessionPauseResumeService`).
      acquireLifecycleLock: (id) => {
        if (lifecycleLocks.has(id)) return false;
        lifecycleLocks.add(id);
        return true;
      },
      releaseLifecycleLock: (id) => {
        lifecycleLocks.delete(id);
      },
      sharedAccountRegistry: {
        isSharedUserId: (id) => id === SHARED,
        getEntry: (id) => (id === SHARED ? { username: SHARED_USERNAME, resolvable: sharedEntryResolvable } : undefined),
      },
      getBoundSharedAccountUserId: async () => boundAccount,
      findSession: async (id) => {
        const row = await db.selectFrom('sessions').where('id', '=', id).selectAll().executeTakeFirst();
        if (!row) return null;
        return {
          id: row.id,
          type: row.type,
          createdBy: row.created_by ?? undefined,
          repositoryId: row.repository_id ?? undefined,
          locationPath: row.location_path,
        };
      },
      isSessionLive: (id) => live.has(id),
      pauseSession: async (id) => {
        calls.push('pause');
        live.delete(id);
        return { paused: true };
      },
      resumeSession: async (id) => {
        calls.push('resume');
        const row = await db.selectFrom('sessions').where('id', '=', id).select('created_by').executeTakeFirst();
        ownerSeenByResume.push(row?.created_by ?? null);
        const result = resumeResults.shift() ?? 'ok';
        if (result === 'throw') throw new Error('resume exploded');
        if (result === 'null') return null;
        live.add(id);
        return { session: buildWorktreeSession({ id }) as Session };
      },
      publishPausedSession: async (id) => {
        const row = await db.selectFrom('sessions').where('id', '=', id).select('created_by').executeTakeFirst();
        calls.push(`publish-paused:${row?.created_by ?? 'none'}`);
      },
      readMemo: async () => memo,
      conditionalWakeups: {
        listWakeups: () => [...wakeups],
        deleteWakeupsBySession: async () => {
          calls.push('cancel-wakeups');
          const count = wakeups.length;
          wakeups = [];
          return count;
        },
        confirmNoLiveProcesses: async () => {
          calls.push('confirm-termination');
          return true;
        },
      },
      bootstrapSafeDirectory: async (username, p) => {
        calls.push(`safe-directory:${username}:${p}`);
      },
      now: () => FIXED_NOW,
      ...overrides,
    };
  }

  function makeService(overrides: Partial<SessionOwnershipConversionDeps> = {}) {
    return new SessionOwnershipConversionService(makeDeps(overrides));
  }

  // ---------- who may convert ----------

  describe('who may convert (five checks, in order, each with its own error)', () => {
    it('1. a server not in multi-user mode refuses with 400, whatever else is wrong', async () => {
      authMode = 'none';
      await seedWorktreeSession({ createdBy: OTHER }); // also not the caller's
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.statusCode).toBe(400);
      expect(err.message).toContain('multi-user');
      expect(calls).toEqual([]);
    });

    it('2. a caller who is not the owner gets 403, even on a quick session that would also fail check 4', async () => {
      await repo.save(buildPersistedQuickSession({ id: SID, createdBy: OTHER }));
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect(err.statusCode).toBe(403);
      expect(calls).toEqual([]);
    });

    it('2. being the shared account itself does not make the caller the owner of someone else’s session', async () => {
      await seedWorktreeSession({ createdBy: PREV });
      const err = await makeService().convert(SID, { id: SHARED, username: 'bot' }).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
    });

    it('3. a session already owned by a registered shared account gets the explicit "already shared" error', async () => {
      await seedWorktreeSession({ createdBy: SHARED });
      const err = await makeService().convert(SID, { id: SHARED, username: 'bot' }).catch((e) => e);
      expect(err).toBeInstanceOf(SessionAlreadySharedError);
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('session_already_shared');
      // Distinct from a lost race.
      expect(err).not.toBeInstanceOf(SessionConversionConflictError);
      expect(calls).toEqual([]);
    });

    it('3 comes before 4: an already shared quick session reports "already shared"', async () => {
      await repo.save(buildPersistedQuickSession({ id: SID, createdBy: SHARED }));
      const err = await makeService().convert(SID, { id: SHARED, username: 'bot' }).catch((e) => e);
      expect(err).toBeInstanceOf(SessionAlreadySharedError);
    });

    it('4. a quick session owned by the caller gets 400', async () => {
      await repo.save(buildPersistedQuickSession({ id: SID, createdBy: PREV }));
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toContain('Quick sessions');
      expect(calls).toEqual([]);
    });

    it('4 comes before 5: a quick session with no bound account reports the quick-session error', async () => {
      boundAccount = null;
      await repo.save(buildPersistedQuickSession({ id: SID, createdBy: PREV }));
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err.message).toContain('Quick sessions');
    });

    it('5. a repository with no bound shared account gets 400', async () => {
      boundAccount = null;
      await seedWorktreeSession();
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toContain('no shared account');
      expect(calls).toEqual([]);
    });

    it('5. a bound account whose registry entry does not resolve gets 400', async () => {
      sharedEntryResolvable = false;
      await seedWorktreeSession();
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toContain('not available');
      expect(calls).toEqual([]);
    });

    it('5. a bound account missing from the registry gets 400', async () => {
      boundAccount = 'user-not-registered';
      await seedWorktreeSession();
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
    });

    it('an unknown session is 404 (after the AUTH_MODE check)', async () => {
      const err = await makeService().convert('nope', CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(NotFoundError);
    });
  });

  // ---------- success ----------

  describe('a successful conversion', () => {
    it('keeps id, worktree, TODOs, timers and worker rows; sets owner, initiator and running', async () => {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z'),
          buildPersistedGitDiffWorker({ id: 'w-diff', createdAt: '2026-01-01T00:00:02.000Z' }),
        ],
        initialPrompt: 'original task',
        initialPromptDelivered: true,
      });
      const ts = FIXED_NOW.toISOString();
      await db.insertInto('todos').values({
        id: 'todo-1', kind: 'action', scope: 'session', title: 't', body: 'b', session_id: SID,
        created_worker_id: 'w-agent-1', created_user_id: null, status: 'open', created_at: ts, updated_at: ts,
      }).execute();
      await db.insertInto('timers').values({
        id: 'timer-1', session_id: SID, worker_id: 'w-agent-1', interval_seconds: 60, action: 'ping',
        created_at: ts, backoff_factor: 1, max_interval_seconds: 60,
      }).execute();
      const before = await dump();

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      if (result.outcome !== 'converted') throw new Error('unreachable');
      expect(result.session.id).toBe(SID);
      const after = await dump();
      // Everything except the fields the spec names is byte-identical.
      expect(after.todos).toEqual(before.todos);
      expect(after.timers).toEqual(before.timers);
      expect(after.workers.map((w) => w.id)).toEqual(before.workers.map((w) => w.id));
      const { created_by, initiated_by, initial_prompt, initial_prompt_delivered, ...restAfter } = after.sessions[0]!;
      const { created_by: _c, initiated_by: _i, initial_prompt: _p, initial_prompt_delivered: _d, ...restBefore } = before.sessions[0]!;
      expect(restAfter).toEqual(restBefore);
      expect(created_by).toBe(SHARED);
      expect(initiated_by).toBe(PREV);
      expect(initial_prompt).toContain('converted from a personal session');
      expect(initial_prompt_delivered).toBe(0);
      // The git-diff worker row is untouched.
      expect(after.workers.find((w) => w.id === 'w-diff')).toEqual(before.workers.find((w) => w.id === 'w-diff'));
      // Resumed exactly once, and the committed row already named the shared account.
      expect(calls.filter((c) => c === 'resume')).toHaveLength(1);
      expect(ownerSeenByResume).toEqual([SHARED]);
      expect(result.cancelledWakeupsRestored).toBe(false);
    });

    it('initiated_by becomes the converting user and created_by the bound shared account', async () => {
      await seedWorktreeSession({ initiatedBy: OTHER });
      await makeService().convert(SID, CALLER);
      const row = await sessionRow();
      expect(row.created_by).toBe(SHARED);
      expect(row.initiated_by).toBe(PREV);
    });

    it('pauses a running session first, and does not pause one that is already paused', async () => {
      await seedWorktreeSession();
      await makeService().convert(SID, CALLER);
      expect(calls.slice(0, 1)).toEqual(['pause']);

      calls = [];
      live.clear();
      await seedWorktreeSession({ id: 'session-2' });
      await makeService().convert('session-2', CALLER);
      expect(calls).not.toContain('pause');
      expect(calls).toContain('resume');
    });
  });

  // ---------- artifacts and bookmarks ----------

  describe('artifacts and bookmarks', () => {
    async function seedMixed() {
      await seedWorktreeSession();
      await seedWorktreeSession({ id: 'session-2' });
      await addArtifact('art-mine', PREV, SID, '<p>mine</p>');
      await addArtifact('art-other-session', PREV, 'session-2', '<p>other session</p>');
      await addArtifact('art-other-owner', OTHER, SID, '<p>other owner</p>');
      await addArtifact('art-no-session', PREV, null, '<p>no session</p>');
      await addBookmark('bm-mine', PREV, SID);
      await addBookmark('bm-other-session', PREV, 'session-2');
      await addBookmark('bm-other-owner', OTHER, SID);
    }

    it('moves only rows of THIS session owned by the previous owner', async () => {
      await seedMixed();
      live.add('session-2');
      const result = await makeService().convert(SID, CALLER);

      expect(await ownerOf('artifacts', 'art-mine')).toBe(SHARED);
      expect(await ownerOf('bookmarks', 'bm-mine')).toBe(SHARED);
      expect(await ownerOf('artifacts', 'art-other-session')).toBe(PREV);
      expect(await ownerOf('artifacts', 'art-other-owner')).toBe(OTHER);
      expect(await ownerOf('artifacts', 'art-no-session')).toBe(PREV);
      expect(await ownerOf('bookmarks', 'bm-other-session')).toBe(PREV);
      expect(await ownerOf('bookmarks', 'bm-other-owner')).toBe(OTHER);
      if (result.outcome !== 'converted') throw new Error('unreachable');
      expect(result.movedArtifactIds).toEqual(['art-mine']);
      expect(result.movedBookmarkIds).toEqual(['bm-mine']);

      // Files of the rows that stayed are untouched; the moved one lives with the shared account only.
      expect(await readArtifactFile(PREV, 'art-other-session')).toBe('<p>other session</p>');
      expect(await readArtifactFile(OTHER, 'art-other-owner')).toBe('<p>other owner</p>');
      expect(await readArtifactFile(PREV, 'art-no-session')).toBe('<p>no session</p>');
      expect(await readArtifactFile(SHARED, 'art-mine')).toBe('<p>mine</p>');
      expect(await readArtifactFile(PREV, 'art-mine')).toBeNull();
    });

    it('the artifact URL serves the same bytes before, during and after, and the old file goes only after the commit', async () => {
      await seedWorktreeSession();
      const bytes = '<html><body>éè bytes ✓</body></html>';
      await addArtifact('art-1', PREV, SID, bytes);
      /** What the serving route would read: the file under the row's CURRENT owner. */
      const serve = async () => readArtifactFile(await ownerOf('artifacts', 'art-1'), 'art-1');
      const observed: Array<{ at: string; served: string | null; oldFile: boolean; newFile: boolean }> = [];
      const observe = async (at: string) =>
        observed.push({
          at,
          served: await serve(),
          oldFile: await Bun.file(getArtifactFilePath(PREV, 'art-1')).exists(),
          newFile: await Bun.file(getArtifactFilePath(SHARED, 'art-1')).exists(),
        });

      await observe('before');
      const service = makeService({
        resumeSession: async (id) => {
          await observe('during-resume');
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
      });
      const result = await service.convert(SID, CALLER);
      expect(result.outcome).toBe('converted');
      await observe('after');

      const before = observed.find((o) => o.at === 'before')!;
      const duringResume = observed.find((o) => o.at === 'during-resume')!;
      const after = observed.find((o) => o.at === 'after')!;
      expect(before).toEqual({ at: 'before', served: bytes, oldFile: true, newFile: false });
      // After the commit and the old-file deletion, before the resume: the row points at the new copy.
      expect(duringResume).toEqual({ at: 'during-resume', served: bytes, oldFile: false, newFile: true });
      expect(after).toEqual({ at: 'after', served: bytes, oldFile: false, newFile: true });
    });

    it('the destination copy exists before the commit, while the old file still serves', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>x</p>');
      const seen: { atCommit?: { oldFile: boolean; newFile: boolean; rowOwner: string } } = {};
      // `bootstrapSafeDirectory` and the copy run before the transaction; capture the state right after the copy.
      const service = makeService({
        copyArtifactFileImpl: async (from, to, id) => {
          const result = await copyArtifactFile(from, to, id);
          seen.atCommit = {
            oldFile: await Bun.file(getArtifactFilePath(PREV, 'art-1')).exists(),
            newFile: await Bun.file(getArtifactFilePath(SHARED, 'art-1')).exists(),
            rowOwner: await ownerOf('artifacts', 'art-1'),
          };
          return result;
        },
      });
      await service.convert(SID, CALLER);
      expect(seen.atCommit).toEqual({ oldFile: true, newFile: true, rowOwner: PREV });
    });
  });

  // ---------- atomicity, races, retry ----------

  describe('failures before the commit change nothing', () => {
    it('a forced failure inside the transaction leaves every table and file unchanged and resumes the session as its previous owner', async () => {
      await seedWorktreeSession({
        workers: [defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z')],
        initialPrompt: 'original',
        initialPromptDelivered: false,
      });
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      await addBookmark('bm-1', PREV, SID);
      const before = await dump();
      // The transaction writes the session, the artifacts and the bookmarks before the workers.
      await injectFault('workers-update');

      const err = await makeService().convert(SID, CALLER).catch((e) => e);

      expect(String(err.message)).toContain('forced failure');
      expect(await dump()).toEqual(before);
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      // An abandoned copy is allowed to remain (it is unreferenced and a retry reuses it); if it is there it is identical.
      const copy = await readArtifactFile(SHARED, 'art-1');
      expect(copy === null || copy === '<p>one</p>').toBe(true);
      expect(calls).not.toContain('cancel-wakeups');
      // The session was paused for the conversion and is resumed, as its previous owner.
      expect(calls.filter((c) => c === 'resume')).toHaveLength(1);
      expect(ownerSeenByResume).toEqual([PREV]);
    });

    it('retrying after a failure between the file copy and the commit completes cleanly', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      await injectFault('workers-update');
      await makeService().convert(SID, CALLER).catch(() => {});
      expect(await ownerOf('artifacts', 'art-1')).toBe(PREV);

      await clearFaults();
      const copies: string[] = [];
      const result = await makeService({
        copyArtifactFileImpl: async (from, to, id) => {
          const r = await copyArtifactFile(from, to, id);
          copies.push(r);
          return r;
        },
      }).convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      // The first attempt's copy was reused, not rewritten.
      expect(copies).toEqual(['skipped-exists']);
      expect(await ownerOf('artifacts', 'art-1')).toBe(SHARED);
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-1')).toBeNull();
    });

    it('lost race: the compare-and-set updates zero rows, nothing is deleted, and the winner’s files survive', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      const deleted: string[] = [];
      const service = makeService({
        deleteArtifactFileImpl: async (userId, id) => {
          deleted.push(`${userId}/${id}`);
        },
        // The winner commits while this request copies: it owns the row and its file is at the destination.
        copyArtifactFileImpl: async (from, to, id) => {
          const result = await copyArtifactFile(from, to, id);
          await db.updateTable('sessions').set({ created_by: OTHER }).where('id', '=', SID).execute();
          await db.updateTable('artifacts').set({ user_id: OTHER }).where('id', '=', id).execute();
          await writeArtifactFile(OTHER, id, '<p>one</p>');
          return result;
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('session_conversion_conflict');
      expect(deleted).toEqual([]);
      expect(calls).not.toContain('cancel-wakeups');
      expect((await sessionRow()).created_by).toBe(OTHER);
      expect(await ownerOf('artifacts', 'art-1')).toBe(OTHER);
      expect(await readArtifactFile(OTHER, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
    });

    it('two concurrent conversions: exactly one wins, the other gets a conflict, deletes nothing, and the winner’s files survive', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      const deletedBy: Record<string, string[]> = { a: [], b: [] };
      const serviceA = makeService({ deleteArtifactFileImpl: async (u, id) => { deletedBy.a!.push(`${u}/${id}`); await (await import('../../lib/artifact-storage.js')).deleteArtifactFile(u, id); } });
      const serviceB = makeService({ deleteArtifactFileImpl: async (u, id) => { deletedBy.b!.push(`${u}/${id}`); await (await import('../../lib/artifact-storage.js')).deleteArtifactFile(u, id); } });

      const [a, b] = await Promise.allSettled([serviceA.convert(SID, CALLER), serviceB.convert(SID, CALLER)]);

      const outcomes = [a, b].map((r) => (r.status === 'fulfilled' ? r.value.outcome : r.reason));
      const winners = [a, b].filter((r) => r.status === 'fulfilled' && r.value.outcome === 'converted');
      const losers = [a, b].filter((r) => r.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect((losers[0] as PromiseRejectedResult).reason).toBeInstanceOf(SessionConversionConflictError);
      expect(outcomes).toHaveLength(2);
      // Only the winner deleted anything (its own old copy); the loser deleted nothing.
      const loserKey = a.status === 'rejected' ? 'a' : 'b';
      expect(deletedBy[loserKey]).toEqual([]);
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
      expect(await ownerOf('artifacts', 'art-1')).toBe(SHARED);
      expect((await sessionRow()).created_by).toBe(SHARED);
    });

    it('a second request for the same session in the same process is refused before it pauses or copies anything', async () => {
      await seedWorktreeSession();
      const service = makeService();
      const [first, second] = await Promise.allSettled([service.convert(SID, CALLER), service.convert(SID, CALLER)]);
      expect(first.status).toBe('fulfilled');
      expect(second.status).toBe('rejected');
      expect((second as PromiseRejectedResult).reason).toBeInstanceOf(SessionConversionConflictError);
      // Refused up front: it did no work of its own (a request that only lost at the compare-and-set would also have bootstrapped).
      expect(calls.filter((c) => c.startsWith('safe-directory:'))).toHaveLength(1);
      expect(calls.filter((c) => c === 'pause')).toHaveLength(1);
    });

    it('a session resumed by someone else during the conversion aborts the commit (nothing is written)', async () => {
      await seedWorktreeSession();
      const before = await dump();
      // Live at every check: it was running, and someone resumed it before the commit.
      const service = makeService({ isSessionLive: () => true });
      const err = await service.convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(await dump()).toEqual(before);
    });
  });

  // ---------- process-tree confirmation (Issue #2393 phase 2) ----------

  describe('process-tree confirmation before anything else happens (Issue #2393 phase 2)', () => {
    it('confirms process-tree termination right after composing the handoff, before the snapshot and the commit, while the session stays paused', async () => {
      await seedWorktreeSession();
      const service = makeService({
        conditionalWakeups: {
          listWakeups: () => [...wakeups],
          deleteWakeupsBySession: async () => {
            calls.push('cancel-wakeups');
            const n = wakeups.length;
            wakeups = [];
            return n;
          },
          confirmNoLiveProcesses: async (sessionId) => {
            calls.push('confirm-termination');
            // No new check can start in this gap: Step 1's pause already fired
            // `suspendWakeupsBySession` (the 'conditional-wakeup'
            // PauseParticipant's `suspend`, see `app-context.ts`), which
            // clears every wakeup's `setInterval` handle; only `resumeSession`
            // (Step 6, after the commit) resumes it via the same
            // participant's `resume`. The session being non-live here is the
            // observable half of that guarantee.
            expect(live.has(sessionId)).toBe(false);
            return true;
          },
        },
      });

      const result = await service.convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      expect(calls.indexOf('pause')).toBeLessThan(calls.indexOf('confirm-termination'));
      const safeDirIndex = calls.findIndex((c) => c.startsWith('safe-directory:'));
      expect(calls.indexOf('confirm-termination')).toBeLessThan(safeDirIndex);
      expect(calls.indexOf('confirm-termination')).toBeLessThan(calls.indexOf('resume'));
    });

    it('a tree that cannot be confirmed terminated aborts before the snapshot: nothing changes, the wakeup records survive uncancelled, and the session resumes as its previous owner', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      wakeups = [wakeup('wk-1')];
      const before = await dump();
      const service = makeService({
        conditionalWakeups: {
          listWakeups: () => [...wakeups],
          deleteWakeupsBySession: async () => {
            calls.push('cancel-wakeups');
            const n = wakeups.length;
            wakeups = [];
            return n;
          },
          confirmNoLiveProcesses: async () => false,
        },
      });

      const result = await service.convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back');
      if (result.outcome !== 'rolled-back') throw new Error('unreachable');
      expect(result.message).toContain('could not be confirmed terminated');
      expect(result.cancelledWakeups).toEqual([]);
      expect(result.movedArtifactIds).toEqual([]);
      expect(result.movedBookmarkIds).toEqual([]);
      expect(result.artifactsWithoutFile).toEqual([]);
      expect(result.handoffWorkerId).toBeNull();
      // Nothing was touched: no snapshot was even read, no commit, no cancellation.
      expect(await dump()).toEqual(before);
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
      expect(calls).not.toContain('cancel-wakeups');
      // The wakeup record is untouched -- cancellation is still the post-commit step, unchanged.
      expect(wakeups.map((w) => w.id)).toEqual(['wk-1']);
      expect((await sessionRow()).created_by).toBe(PREV);
      expect(ownerSeenByResume).toEqual([PREV]);
    });

    it('when the session cannot be resumed after an unconfirmed termination, it is reported paused (rolled-back-paused)', async () => {
      await seedWorktreeSession();
      const service = makeService({
        conditionalWakeups: {
          listWakeups: () => [...wakeups],
          deleteWakeupsBySession: async () => {
            calls.push('cancel-wakeups');
            return 0;
          },
          confirmNoLiveProcesses: async () => false,
        },
        resumeSession: async () => null,
      });

      const result = await service.convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back-paused');
      if (result.outcome !== 'rolled-back-paused') throw new Error('unreachable');
      expect(result.message).toContain('could not be resumed and is paused');
      expect(result.cancelledWakeups).toEqual([]);
      expect(calls).not.toContain('cancel-wakeups');
    });

    it('when the session was already paused before the attempt, an unconfirmed termination leaves it paused without attempting a resume', async () => {
      live.delete(SID); // not running: `wasRunning` is false
      await seedWorktreeSession();
      const service = makeService({
        conditionalWakeups: {
          listWakeups: () => [...wakeups],
          deleteWakeupsBySession: async () => {
            calls.push('cancel-wakeups');
            return 0;
          },
          confirmNoLiveProcesses: async () => false,
        },
      });

      const result = await service.convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back-paused');
      if (result.outcome !== 'rolled-back-paused') throw new Error('unreachable');
      expect(result.message).toContain('already paused and stays paused');
      expect(calls).not.toContain('resume'); // no resume attempt: it was never paused by this conversion
      expect(calls).not.toContain('pause');
    });
  });

  describe('git trust and repository binding are settled before the commit', () => {
    it('a strict safe.directory failure aborts before the commit: nothing changes, nothing is deleted, the session resumes as its owner', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      wakeups = [wakeup('wk-1')];
      const before = await dump();
      const service = makeService({
        bootstrapSafeDirectory: async () => {
          throw new InternalError('Could not set up git trust (safe.directory) for the shared account: exit code 1');
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(InternalError);
      expect(err.statusCode).toBe(500);
      expect(err.message).toContain('safe.directory');
      expect(await dump()).toEqual(before);
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull(); // the copy had not started
      expect(calls).not.toContain('cancel-wakeups');
      expect(wakeups.map((w) => w.id)).toEqual(['wk-1']);
      expect(ownerSeenByResume).toEqual([PREV]);
    });

    it('a repository rebound to another account after authorization gives a conflict and changes nothing', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      const before = await dump();
      const reposBefore = await db.selectFrom('repositories').selectAll().execute();
      const service = makeService({
        // Runs between authorization and the commit.
        copyArtifactFileImpl: async (from, to, id) => {
          const result = await copyArtifactFile(from, to, id);
          await db.updateTable('repositories').set({ shared_account_user_id: OTHER }).where('id', '=', REPO_ID).execute();
          return result;
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(err.message).toContain('binding changed');
      const reposAfter = await db.selectFrom('repositories').selectAll().execute();
      expect(reposAfter).toEqual(reposBefore.map((r) => ({ ...r, shared_account_user_id: OTHER })));
      expect(await dump()).toEqual(before);
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(calls).not.toContain('cancel-wakeups');
      expect(ownerSeenByResume).toEqual([PREV]);
    });

    it('a repository whose binding is removed after authorization also conflicts', async () => {
      await seedWorktreeSession();
      const before = await dump();
      const service = makeService({
        bootstrapSafeDirectory: async () => {
          await db.updateTable('repositories').set({ shared_account_user_id: null }).where('id', '=', REPO_ID).execute();
        },
      });
      const err = await service.convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(await dump()).toEqual(before);
    });
  });

  // ---------- resume failure and rollback ----------

  describe('resume failure', () => {
    async function seedForRollback() {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z'),
          defaultAgentWorker('w-agent-2', '2026-01-01T00:00:02.000Z', { deliverInitialPromptOnActivation: false, sdkSessionId: null }),
          buildPersistedEmbeddedAgentWorker({
            id: 'w-embedded',
            createdAt: '2026-01-01T00:00:03.000Z',
            sdkSessionId: 'sdk-conv-1',
            deliverInitialPromptOnActivation: false,
          }),
        ],
        initialPrompt: 'original task',
        initialPromptDelivered: false,
        initiatedBy: OTHER,
      });
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      await addArtifact('art-2', PREV, SID, '<p>two</p>');
      await addBookmark('bm-1', PREV, SID);
      wakeups = [wakeup('wk-1')];
    }

    it('restores the exact snapshot, resumes as the previous owner, and says cancelled wakeups were not restored', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['null', 'ok'];

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back');
      if (result.outcome !== 'rolled-back') throw new Error('unreachable');
      expect(calls.some((c) => c.startsWith('publish-paused'))).toBe(false); // the ordinary resumed event covers it
      expect(result.message).toContain('not restored');
      expect(result.cancelledWakeupsRestored).toBe(false);
      expect(result.cancelledWakeups.map((w) => w.id)).toEqual(['wk-1']);
      expect(wakeups).toEqual([]); // still cancelled
      // Session, every worker (sdk id + deliver flag), moved rows: exactly as before.
      expect(await dump()).toEqual(before);
      // Files: back with the previous owner, shared copies removed.
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-2')).toBe('<p>two</p>');
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
      expect(await readArtifactFile(SHARED, 'art-2')).toBeNull();
      // First resume saw the shared account, the second the previous owner.
      expect(ownerSeenByResume).toEqual([SHARED, PREV]);
    });

    it('a resume that throws is handled the same way', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['throw', 'ok'];
      const result = await makeService().convert(SID, CALLER);
      expect(result.outcome).toBe('rolled-back');
      expect(await dump()).toEqual(before);
    });

    it('rollback restores recorded ids only: a row created after the snapshot is not reassigned', async () => {
      await seedForRollback();
      resumeResults = ['null', 'ok'];
      const service = makeService({
        resumeSession: async (id) => {
          calls.push('resume');
          const row = await db.selectFrom('sessions').where('id', '=', id).select('created_by').executeTakeFirst();
          ownerSeenByResume.push(row?.created_by ?? null);
          if (ownerSeenByResume.length === 1) {
            // Created by the shared account after the commit: not in the snapshot.
            await addArtifact('art-late', SHARED, SID, '<p>late</p>');
            return null;
          }
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
      });
      const result = await service.convert(SID, CALLER);
      expect(result.outcome).toBe('rolled-back');
      expect(await ownerOf('artifacts', 'art-late')).toBe(SHARED);
      expect(await ownerOf('artifacts', 'art-1')).toBe(PREV);
    });

    it('a rollback that finds the artifact file at neither path reports rollback-failed and leaves the rows alone', async () => {
      await seedForRollback();
      let attempt = 0;
      const service = makeService({
        resumeSession: async (id) => {
          calls.push('resume');
          attempt += 1;
          if (attempt === 1) {
            // The shared copy vanishes after the commit (the old file went with the commit).
            await deleteArtifactFile(SHARED, 'art-1');
            return null;
          }
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
      });

      const result = await service.convert(SID, CALLER);

      expect(result.outcome).toBe('rollback-failed');
      if (result.outcome !== 'rollback-failed') throw new Error('unreachable');
      expect(result.message).toContain('art-1');
      expect(result.message).toContain('NOT be reverted');
      expect(calls.filter((c) => c.startsWith('publish-paused'))).toEqual([`publish-paused:${SHARED}`]);
      // Ownership was not claimed back: the row still follows the file's last known home.
      expect((await sessionRow()).created_by).toBe(SHARED);
      expect(await ownerOf('artifacts', 'art-1')).toBe(SHARED);
      expect(attempt).toBe(1); // no resume as the previous owner was attempted
    });

    it('a failure of the second resume is reported as "ownership reverted, session paused"', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['null', 'null'];

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back-paused');
      if (result.outcome !== 'rolled-back-paused') throw new Error('unreachable');
      expect(result.message).toContain('Ownership was reverted');
      expect(result.message).toContain('paused');
      expect(result.message).toContain('not restored');
      expect(await dump()).toEqual(before);
    });

    it('when the revert itself fails the response says the session is paused under the shared account', async () => {
      await seedForRollback();
      resumeResults = ['null'];
      await injectFault('sessions-restore');

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('rollback-failed');
      if (result.outcome !== 'rollback-failed') throw new Error('unreachable');
      expect(result.message).toContain('could NOT be reverted');
      expect(result.message).toContain('paused');
      expect(result.message).toContain('shared account');
      expect(calls).toContain(`publish-paused:${SHARED}`);
      expect((await sessionRow()).created_by).toBe(SHARED);
      // A rollback that did not get to the rows leaves the files where the rows point.
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
    });
  });

  // ---------- recipient did not start ----------

  describe('the handoff recipient did not start', () => {
    function resumedWith(workerId: string, activated: boolean, initialPromptDelivered?: boolean) {
      const worker: AgentWorker = { id: workerId, name: workerId, type: 'agent', agentId: 'claude-code', createdAt: '2026-01-01T00:00:01.000Z', activated };
      return async (id: string) => {
        calls.push('resume');
        live.add(id);
        return { session: buildWorktreeSession({ id, workers: [worker], initialPromptDelivered }) as Session };
      };
    }

    it('reports converted-handoff-pending, keeps the ownership change and rolls nothing back', async () => {
      await seedWorktreeSession({ initialPrompt: 'task', initialPromptDelivered: false });
      const result = await makeService({ resumeSession: resumedWith('w-agent-1', false) }).convert(SID, CALLER);

      expect(result.outcome).toBe('converted-handoff-pending');
      if (result.outcome !== 'converted-handoff-pending') throw new Error('unreachable');
      expect(result.message).toContain('still pending');
      expect(result.handoffWorkerId).toBe('w-agent-1');
      expect(result.session.id).toBe(SID);
      expect((await sessionRow()).created_by).toBe(SHARED);
      expect(calls.filter((c) => c === 'resume')).toHaveLength(1);
      // The handoff stays owed to that worker.
      expect((await sessionRow()).initial_prompt_delivered).toBe(0);
    });

    it('reports converted when the recipient took the handoff and then went down (it is delivered, so nothing is pending)', async () => {
      await seedWorktreeSession({ initialPrompt: 'task', initialPromptDelivered: false });
      const result = await makeService({ resumeSession: resumedWith('w-agent-1', false, true) }).convert(SID, CALLER);
      expect(result.outcome).toBe('converted');
    });

    it('reports converted when the recipient did start', async () => {
      await seedWorktreeSession({ initialPrompt: 'task', initialPromptDelivered: false });
      const result = await makeService({ resumeSession: resumedWith('w-agent-1', true) }).convert(SID, CALLER);
      expect(result.outcome).toBe('converted');
    });

    it('a worker that is not the recipient being idle does not matter', async () => {
      await seedWorktreeSession({ initialPrompt: 'task', initialPromptDelivered: false });
      const result = await makeService({ resumeSession: resumedWith('some-other-worker', false) }).convert(SID, CALLER);
      expect(result.outcome).toBe('converted');
    });
  });

  // ---------- handoff ----------

  describe('handoff', () => {
    async function afterConversion() {
      const session = await sessionRow();
      const workers = await db.selectFrom('workers').where('session_id', '=', SID).selectAll().orderBy('created_at').execute();
      return { session, workers };
    }

    it('replaces an original prompt that was already delivered, and is delivered once', async () => {
      await seedWorktreeSession({ initialPrompt: 'ORIGINAL TASK TEXT', initialPromptDelivered: true });
      const result = await makeService().convert(SID, CALLER);
      expect(result.outcome === 'converted' && result.handoffWorkerId).toBe('w-agent-1');
      const { session, workers } = await afterConversion();
      expect(session.initial_prompt).not.toContain('ORIGINAL TASK TEXT');
      expect(session.initial_prompt).toContain('converted from a personal session');
      expect(session.initial_prompt_delivered).toBe(0);
      expect(workers.find((w) => w.id === 'w-agent-1')!.deliver_initial_prompt_on_activation).toBe(1);
    });

    it('is placed before an original prompt that is still pending', async () => {
      await seedWorktreeSession({ initialPrompt: 'ORIGINAL TASK TEXT', initialPromptDelivered: false });
      await makeService().convert(SID, CALLER);
      const { session } = await afterConversion();
      const prompt = session.initial_prompt!;
      expect(prompt).toContain('ORIGINAL TASK TEXT');
      expect(prompt.indexOf('converted from a personal session')).toBeGreaterThanOrEqual(0);
      expect(prompt.indexOf('converted from a personal session')).toBeLessThan(prompt.indexOf('ORIGINAL TASK TEXT'));
      expect(session.initial_prompt_delivered).toBe(0);
    });

    it('says "(none left)" when there is no memo', async () => {
      memo = null;
      await seedWorktreeSession();
      await makeService().convert(SID, CALLER);
      expect((await sessionRow()).initial_prompt).toContain('(none left)');
    });

    it('says who converted it and when, carries the memo, and mentions the file-mode limit', async () => {
      await seedWorktreeSession();
      await makeService().convert(SID, CALLER);
      const prompt = (await sessionRow()).initial_prompt!;
      expect(prompt).toContain('Converted by alice at 2026-12-11T01:02:03.000Z');
      expect(prompt).toContain('Remember the migration plan.');
      expect(prompt).toContain('0600');
      expect(prompt).toContain('0700');
    });

    it('with several terminal agent workers only the first-created receives it; all get the sentinel', async () => {
      await seedWorktreeSession({
        initialPrompt: 'task',
        initialPromptDelivered: false,
        workers: [
          defaultAgentWorker('w-second', '2026-01-01T00:00:02.000Z'),
          defaultAgentWorker('w-first', '2026-01-01T00:00:01.000Z'),
          defaultAgentWorker('w-third', '2026-01-01T00:00:03.000Z'),
        ],
      });
      await makeService().convert(SID, CALLER);
      const { session, workers } = await afterConversion();
      expect(workers.filter((w) => w.deliver_initial_prompt_on_activation === 1).map((w) => w.id)).toEqual(['w-first']);
      for (const w of workers) expect(w.sdk_session_id).toBe(FRESH_START_SDK_SESSION_ID);

      // Exactly one worker is owed the prompt, by the resolver every activation uses.
      const owed = workers.filter(
        (w) =>
          resolveStartupIntent('fresh', {
            deliverInitialPromptOnActivation: w.deliver_initial_prompt_on_activation === 1,
            initialPrompt: session.initial_prompt ?? undefined,
            initialPromptDelivered: session.initial_prompt_delivered === 1,
          }) === 'deliver-initial-prompt',
      );
      expect(owed.map((w) => w.id)).toEqual(['w-first']);
    });

    it('with an embedded and a terminal agent worker the embedded one receives it, even when the terminal agent is older', async () => {
      await seedWorktreeSession({
        initialPrompt: 'task',
        initialPromptDelivered: false,
        workers: [
          defaultAgentWorker('w-terminal-agent', '2026-01-01T00:00:01.000Z'),
          buildPersistedEmbeddedAgentWorker({
            id: 'w-embedded',
            createdAt: '2026-01-01T00:00:02.000Z',
            sdkSessionId: 'sdk-conv-1',
            deliverInitialPromptOnActivation: false,
          }),
        ],
      });
      const result = await makeService().convert(SID, CALLER);
      expect(result.outcome === 'converted' && result.handoffWorkerId).toBe('w-embedded');
      const { session, workers } = await afterConversion();
      const embedded = workers.find((w) => w.id === 'w-embedded')!;
      const terminal = workers.find((w) => w.id === 'w-terminal-agent')!;
      expect(embedded.deliver_initial_prompt_on_activation).toBe(1);
      expect(embedded.sdk_session_id).toBeNull(); // embedded: plain null
      expect(terminal.deliver_initial_prompt_on_activation).toBe(0);
      expect(terminal.sdk_session_id).toBe(FRESH_START_SDK_SESSION_ID); // terminal agent: sentinel

      // The embedded worker's own delivery predicate: owed to it, and only to it.
      const internalSession = buildInternalWorktreeSession([], {
        initialPrompt: session.initial_prompt ?? undefined,
        initialPromptDelivered: session.initial_prompt_delivered === 1,
      });
      expect(
        hasUndeliveredInitialPrompt(
          buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: embedded.deliver_initial_prompt_on_activation === 1 }),
          internalSession,
        ),
      ).toBe(true);
      expect(
        resolveStartupIntent('fresh', {
          deliverInitialPromptOnActivation: terminal.deliver_initial_prompt_on_activation === 1,
          initialPrompt: session.initial_prompt ?? undefined,
          initialPromptDelivered: session.initial_prompt_delivered === 1,
        }),
      ).toBe('fresh');
    });

    it('a session with no agent worker has no recipient: the prompt fields are left alone', async () => {
      await seedWorktreeSession({
        initialPrompt: 'task',
        initialPromptDelivered: true,
        workers: [buildPersistedGitDiffWorker({ id: 'w-diff' })],
      });
      const result = await makeService().convert(SID, CALLER);
      expect(result.outcome === 'converted' && result.handoffWorkerId).toBeNull();
      const row = await sessionRow();
      expect(row.initial_prompt).toBe('task');
      expect(row.initial_prompt_delivered).toBe(1);
      expect(row.created_by).toBe(SHARED);
    });

    it('selectHandoffRecipient prefers the first-created embedded agent, else the first-created terminal agent, else none', () => {
      expect(selectHandoffRecipient([{ id: 'a', type: 'agent' }, { id: 'e', type: 'embedded-agent' }])?.id).toBe('e');
      expect(selectHandoffRecipient([{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }])?.id).toBe('a');
      expect(selectHandoffRecipient([])).toBeNull();
    });

    it('composeInitialPromptWithHandoff treats a blank pending prompt as nothing to keep', () => {
      expect(composeInitialPromptWithHandoff('H', '   ', 0)).toBe('H');
      expect(composeInitialPromptWithHandoff('H', null, null)).toBe('H');
      expect(composeInitialPromptWithHandoff('H', 'P', null)).toBe('H\n\n---\n\nP');
      expect(composeInitialPromptWithHandoff('H', 'P', 1)).toBe('H');
    });

    it('composeConversionHandoff lists the wakeups it was given', () => {
      const text = composeConversionHandoff({
        convertedByUsername: 'alice',
        convertedAt: FIXED_NOW,
        memo: '  ',
        wakeups: [wakeup('wk-9')],
      });
      expect(text).toContain('wk-9');
      expect(text).toContain('(none left)');
    });
  });

  // ---------- wakeups ----------

  describe('conditional wakeups', () => {
    it('are listed before the handoff is composed, cancelled after the commit and before the resume, and the response names the set actually cancelled', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID);
      wakeups = [wakeup('wk-before')];
      const at: { owner?: string | null; wakeups?: number } = {};
      const service = makeService({
        // Runs between the listing in step 1 and the cancellation in step 5.
        copyArtifactFileImpl: async (from, to, id) => {
          wakeups.push(wakeup('wk-between'));
          return copyArtifactFile(from, to, id);
        },
        conditionalWakeups: {
          listWakeups: () => [...wakeups],
          deleteWakeupsBySession: async () => {
            // A synchronous read of the state is not possible here, so remember the order instead.
            calls.push('cancel-wakeups');
            const n = wakeups.length;
            wakeups = [];
            return n;
          },
          confirmNoLiveProcesses: async () => {
            calls.push('confirm-termination');
            return true;
          },
        },
        resumeSession: async (id) => {
          at.wakeups = wakeups.length;
          const row = await db.selectFrom('sessions').where('id', '=', id).select('created_by').executeTakeFirst();
          at.owner = row?.created_by ?? null;
          calls.push('resume');
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
      });

      const result = await service.convert(SID, CALLER);

      if (result.outcome !== 'converted') throw new Error('unreachable');
      // The handoff text names only the first list...
      const prompt = (await sessionRow()).initial_prompt!;
      expect(prompt).toContain('wk-before');
      expect(prompt).not.toContain('wk-between');
      // ...the response names what was actually cancelled, including the wakeup created in between.
      expect(result.cancelledWakeups.map((w) => w.id).sort()).toEqual(['wk-before', 'wk-between']);
      expect(result.cancelledWakeups.every((w) => w.status === 'cancelled')).toBe(true);
      expect(result.cancelledWakeupsRestored).toBe(false);
      expect(calls.indexOf('cancel-wakeups')).toBeGreaterThan(calls.indexOf('pause'));
      expect(calls.indexOf('cancel-wakeups')).toBeLessThan(calls.indexOf('resume'));
      expect(at.wakeups).toBe(0);
      expect(at.owner).toBe(SHARED); // committed before the cancellation was followed by the resume
    });

    it('are not cancelled when the conversion fails before the commit', async () => {
      await seedWorktreeSession();
      wakeups = [wakeup('wk-1')];
      await injectFault('workers-update');
      await makeService().convert(SID, CALLER).catch(() => {});
      expect(calls).not.toContain('cancel-wakeups');
      expect(wakeups.map((w) => w.id)).toEqual(['wk-1']);
    });
  });

  // ---------- safe.directory ----------

  describe('safe.directory', () => {
    it('is requested for the worktree path as the shared account, before the commit, and again on every retry', async () => {
      await seedWorktreeSession();
      const req: { owner?: string | null } = {};
      const service = makeService({
        bootstrapSafeDirectory: async (username, p) => {
          calls.push(`safe-directory:${username}:${p}`);
          req.owner = (await sessionRow()).created_by;
        },
      });
      await service.convert(SID, CALLER);
      expect(calls).toContain(`safe-directory:${SHARED_USERNAME}:${LOCATION}`);
      expect(req.owner).toBe(PREV);

      // Retry on a fresh session: the same request is made (idempotency is the helper's, see worktree-service tests).
      calls = [];
      live.add('session-2');
      await seedWorktreeSession({ id: 'session-2' });
      await service.convert('session-2', CALLER);
      expect(calls.filter((c) => c.startsWith('safe-directory:'))).toEqual([`safe-directory:${SHARED_USERNAME}:${LOCATION}`]);
    });
  });
});
