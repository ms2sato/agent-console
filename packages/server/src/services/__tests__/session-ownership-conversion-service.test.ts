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
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { $ } from 'bun';
import { Hono } from 'hono';
import type { ConditionalWakeupInfo, Session } from '@agent-console/shared';
import { ConditionalWakeupManager } from '../conditional-wakeup-manager.js';
import { SqliteConditionalWakeupRepository } from '../../repositories/sqlite-conditional-wakeup-repository.js';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import {
  selectHandoffRecipient,
  SessionOwnershipConversionService,
  type ConversionCaller,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import {
  ConversationCarryOver,
  ConversationCarryOverError,
  ConversationRefusedError,
  type CarryOverInput,
} from '../conversation-carry-over.js';
import { ConversionManifestStore } from '../conversion-manifest.js';
import { rootLogger } from '../../lib/logger.js';
import { composeConversionCompleteMessage, composeConversionNotCompletedMessage } from '../conversion-prompts.js';
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import {
  createClaudeHomes,
  transcriptLine,
  transcriptPathOf,
  type ClaudeHomes,
} from '../../__tests__/utils/claude-home-fixtures.js';
import { copyArtifactFile, deleteArtifactFile, readArtifactFile, writeArtifactFile } from '../../lib/artifact-storage.js';
import { getArtifactFilePath } from '../../lib/config.js';
import {
  ConversionNotCompletedError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  SessionAlreadySharedError,
  SessionConversionConflictError,
  ValidationError,
} from '../../lib/errors.js';
import { onApiError } from '../../lib/error-handler.js';
import {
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

/** The context object a logger was called with. */
function contextOf(call: unknown[]): Record<string, unknown> {
  const [context] = call;
  if (typeof context !== 'object' || context === null) throw new Error('the log call has no context object');
  return { ...context };
}

describe('SessionOwnershipConversionService', () => {
  const originalHome = process.env.AGENT_CONSOLE_HOME;
  let scratchHome: string;
  let db: Kysely<Database>;
  let repo: SqliteSessionRepository;
  let calls: string[];
  let live: Set<string>;
  let wakeups: ConditionalWakeupInfo[];
  let carryInputs: CarryOverInput[];
  /** Messages queued for the paused session, with the owner at the time and whether it was paused. */
  let queued: Array<{ workerId: string; content: string; owner: string | null; paused: boolean }>;
  let processCount: number;
  let prepareSent: boolean;
  /** The worker the prepare message went to, while `prepareSent`. */
  let preparedWorker: string;
  /** Sessions whose prepare entry the service ended, with what had been queued by then. */
  let ended: string[];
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
    carryInputs = [];
    queued = [];
    processCount = 0;
    prepareSent = false;
    preparedWorker = 'w-agent-1';
    ended = [];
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

  /** `dumped`, with the conversation ids written for what the stand-in carry-over reports. */
  function withCarriedIds(dumped: Awaited<ReturnType<typeof dump>>) {
    return { ...dumped, workers: dumped.workers.map((worker) => ({ ...worker, sdk_session_id: `carried-${worker.id}` })) };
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
      resolveUsername: async (userId) => `os-${userId}`,
      // Stands in for `ConversationCarryOver` (its own tests use real files): every
      // worker ends up with a `carried-` id.
      carryOverConversations: async (input) => {
        calls.push('carry');
        carryInputs.push(input);
        return {
          sdkSessionIds: new Map(input.workers.map((w) => [w.id, `carried-${w.id}`])),
          remove: async () => {
            calls.push('remove-carried');
          },
          keep: async () => {
            calls.push('keep-carried');
          },
        };
      },
      resolveClaudeDirectories: async () => ({}),
      refuseUnresolvableConversations: async () => {},
      findUncarriableReason: () => null,
      getAgentPtyPid: () => null,
      readLiveConversations: async () => new Map(),
      confirmLiveConversations: async () => {},
      countLiveProcesses: () => processCount,
      queueAgentMessage: (id, workerId, content) => {
        const paused = !live.has(id);
        const label = content.startsWith('The move of this session') ? 'rolled-back-notice' : 'completion';
        const store = async () => {
          const row = await db.selectFrom('sessions').where('id', '=', id).select('created_by').executeTakeFirst();
          queued.push({ workerId, content, owner: row?.created_by ?? null, paused });
          calls.push(`queue:${label}`);
        };
        return {
          stored: store(),
          discard: async () => {
            calls.push(`discard:${label}`);
          },
        };
      },
      preparedWorkerId: () => (prepareSent ? preparedWorker : null),
      endPrepare: (id) => {
        ended.push(id);
      },
      markPrepareEnding: () => {},
      conditionalWakeups: {
        listWakeups: () => [...wakeups],
        deleteWakeupsBySession: async () => {
          calls.push('cancel-wakeups');
          const count = wakeups.length;
          wakeups = [];
          return count;
        },
      },
      bootstrapSafeDirectory: async (username, p) => {
        calls.push(`safe-directory:${username}:${p}`);
        return { added: true };
      },
      removeSafeDirectory: async (username, p) => {
        calls.push(`remove-safe-directory:${username}:${p}`);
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

  describe('the lifecycle lock is already held', () => {
    it('refuses with a conflict that names a deletion among the possible holders, and runs nothing', async () => {
      await seedWorktreeSession();
      lifecycleLocks.add(SID);
      const err = await makeService().convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(err.message).toContain('a deletion of this session is already in progress');
      expect(calls).toEqual([]);
    });
  });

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
      const { created_by, initiated_by, ...restAfter } = after.sessions[0]!;
      const { created_by: _c, initiated_by: _i, ...restBefore } = before.sessions[0]!;
      expect(restAfter).toEqual(restBefore);
      expect(created_by).toBe(SHARED);
      expect(initiated_by).toBe(PREV);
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

  describe('conditional wakeups', () => {
    const repository = () => new SqliteConditionalWakeupRepository(db);
    const seedWakeupRow = () =>
      repository().insert({
        id: 'wk-row',
        sessionId: SID,
        workerId: 'w-agent-1',
        intervalSeconds: 30,
        conditionScript: 'true',
        onTrueMessage: 'done',
        timeoutSeconds: null,
        onTimeoutMessage: null,
        timeoutDeadlineAt: null,
        timeoutRemainingMs: null,
        requestUsername: `os-${PREV}`,
        createdAt: FIXED_NOW.toISOString(),
      });

    it('leaves no wakeup for a restart to restore when the post-commit cancellation never happens', async () => {
      await seedWorktreeSession();
      await seedWakeupRow();

      await makeService({
        conditionalWakeups: {
          listWakeups: () => [],
          deleteWakeupsBySession: async () => {
            throw new Error('the process died here');
          },
        },
      })
        .convert(SID, CALLER)
        .catch(() => {});

      expect((await sessionRow()).created_by).toBe(SHARED);
      const fresh = new ConditionalWakeupManager(
        async () => 'delivered',
        undefined, undefined, undefined, null, undefined, undefined, undefined,
        repository(),
      );
      expect(
        await fresh.restoreWakeups({
          isSessionLive: () => false,
          hasWorker: async () => true,
          // The stored name, so that only the deleted row can explain an empty restore.
          currentOwner: async () => ({ resolved: true, username: `os-${PREV}` }),
        }),
      ).toBe(0);
      expect(fresh.listWakeups(SID)).toEqual([]);
      await fresh.disposeAll();
    });

    it('keeps the rows when the commit itself fails', async () => {
      await seedWorktreeSession();
      await seedWakeupRow();
      await injectFault('workers-update');

      await makeService().convert(SID, CALLER).catch(() => {});

      expect((await repository().findAll()).map((r) => r.id)).toEqual(['wk-row']);
    });

    it('a create whose insert is held open across a whole conversion rejects and leaves no row', async () => {
      await seedWorktreeSession();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inner = repository();
      let owner = PREV;
      const manager = new ConditionalWakeupManager(
        async () => 'delivered',
        undefined,
        {
          getSession: () => ({ type: 'worktree', workers: [], locationPath: LOCATION, createdBy: owner }),
          isDeleting: () => false,
          isPausing: () => false,
          isConverting: (id) => lifecycleLocks.has(id),
          isWorkerRemovedFromLiveSession: () => false,
        },
        undefined, null, undefined, undefined, undefined,
        {
          insert: async (record) => {
            await held;
            await inner.insert(record);
          },
          updateTimeout: (id, state) => inner.updateTimeout(id, state),
          delete: (id) => inner.delete(id),
          deleteBySessionId: (id) => inner.deleteBySessionId(id),
          findAll: () => inner.findAll(),
        },
      );
      const create = manager.createWakeup({
        sessionId: SID,
        workerId: 'w-agent-1',
        intervalSeconds: 30,
        conditionScript: 'true',
        onTrueMessage: 'done',
        requestUsername: `os-${PREV}`,
        ownerUserId: PREV,
      });
      // Not `expect().rejects`: it blocks until the promise settles, which needs the release below.
      const rejected = create.catch((err: unknown) => err);

      await makeService({ conditionalWakeups: manager }).convert(SID, CALLER);
      owner = SHARED;
      release();

      expect(await rejected).toBeInstanceOf(SessionConversionConflictError);
      expect(await inner.findAll()).toEqual([]);
      expect(manager.listWakeups(SID)).toEqual([]);
      await manager.disposeAll();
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

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(err.statusCode).toBe(409);
      expect(String(err.message)).toContain('forced failure');
      expect(await dump()).toEqual(before);
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      // Nothing was converted, so nothing stays with the shared account.
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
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
      // The first attempt removed its copy, so this one writes it again.
      expect(copies).toEqual(['copied']);
      expect(await ownerOf('artifacts', 'art-1')).toBe(SHARED);
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-1')).toBeNull();
    });

    it('lost race to another account: the compare-and-set updates zero rows, only this request’s own copy is removed, and the winner’s files survive', async () => {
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
      expect(deleted).toEqual([`${SHARED}/art-1`]);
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

    it('a session resumed by someone else during the conversion aborts the commit (only the carried conversation ids are written)', async () => {
      await seedWorktreeSession();
      const before = await dump();
      // Live at every check: it was running, and someone resumed it before the commit.
      const service = makeService({ isSessionLive: () => true });
      const err = await service.convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(await dump()).toEqual(withCarriedIds(before));
    });
  });

  describe('git trust and repository binding are settled before the commit', () => {
    it('a strict safe.directory failure aborts before the commit: nothing but the carried conversation ids changes, nothing is deleted, the session resumes as its owner', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      const before = await dump();
      const service = makeService({
        // Created AFTER the precondition check (which runs before `pauseSession`
        // is ever called), so this wakeup existing does not trip the
        // "refuse outright" precondition -- it still has to be left uncancelled
        // by the time the commit never happens.
        pauseSession: async (id) => {
          calls.push('pause');
          live.delete(id);
          wakeups.push(wakeup('wk-1'));
          return { paused: true };
        },
        bootstrapSafeDirectory: async () => {
          throw new InternalError('Could not set up git trust (safe.directory) for the shared account: exit code 1');
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(err.statusCode).toBe(409);
      expect(err.cause).toBeInstanceOf(InternalError);
      expect(err.message).toContain('safe.directory');
      expect(await dump()).toEqual(withCarriedIds(before));
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull(); // the copy had not started
      expect(calls).not.toContain('cancel-wakeups');
      expect(wakeups.map((w) => w.id)).toEqual(['wk-1']);
      expect(ownerSeenByResume).toEqual([PREV]);
    });

    it('a repository rebound to another account after authorization gives a conflict and commits nothing', async () => {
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
      expect(await dump()).toEqual(withCarriedIds(before));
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
          return { added: false };
        },
      });
      const err = await service.convert(SID, CALLER).catch((e) => e);
      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(await dump()).toEqual(withCarriedIds(before));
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
    }

    // The wakeup is created AFTER the precondition check (which runs before
    // `pauseSession` is ever called) -- as a side effect of `pauseSession`
    // itself, mirroring the default implementation's `calls.push('pause');
    // live.delete(id);`. Every test in this describe block uses this helper
    // in place of a bare `makeService(...)` so the rollback/resume behavior
    // under test still has a wakeup to restore/cancel.
    function makeRollbackService(overrides: Partial<SessionOwnershipConversionDeps> = {}) {
      return makeService({
        pauseSession: async (id) => {
          calls.push('pause');
          live.delete(id);
          wakeups.push(wakeup('wk-1'));
          return { paused: true };
        },
        ...overrides,
      });
    }

    describe('the conversation id a rollback resumes', () => {
      /** A rollback service whose carry-over reports `ids` for the workers. */
      function carrying(ids: Record<string, string | null>, seenByResume: Array<Record<string, string | null>> = []) {
        return makeRollbackService({
          carryOverConversations: async () => ({
            sdkSessionIds: new Map(Object.entries(ids)),
            remove: async () => {},
            keep: async () => {},
          }),
          resumeSession: async (id) => {
            seenByResume.push(await conversationIds());
            if (seenByResume.length === 1) return null;
            live.add(id);
            return { session: buildWorktreeSession({ id }) as Session };
          },
        });
      }

      async function conversationIds(): Promise<Record<string, string | null>> {
        const rows = await db.selectFrom('workers').select(['id', 'sdk_session_id']).execute();
        return Object.fromEntries(rows.map((row) => [row.id, row.sdk_session_id]));
      }

      async function rollBack(ids: Record<string, string | null>, seen: Array<Record<string, string | null>> = []) {
        expect((await carrying(ids, seen).convert(SID, CALLER)).outcome).toBe('rolled-back');
      }

      it('is the carried one when the conversation had moved past the stored id, and everything else is the snapshot', async () => {
        await seedForRollback();
        const before = await dump();
        const seen: Array<Record<string, string | null>> = [];

        await rollBack({ 'w-agent-1': 'after-clear' }, seen);

        // What the resume as the previous owner reads.
        expect(seen[1]!['w-agent-1']).toBe('after-clear');
        expect(await dump()).toEqual({
          ...before,
          workers: before.workers.map((w) => (w.id === 'w-agent-1' ? { ...w, sdk_session_id: 'after-clear' } : w)),
        });
      });

      it('is the stored one when that is what was carried', async () => {
        await seedForRollback();
        const before = await dump();

        await rollBack({ 'w-agent-1': 'old-conversation-w-agent-1', 'w-embedded': 'sdk-conv-1' });

        expect(await dump()).toEqual(before);
      });

      it('is the stored one when the worker was marked to start a new conversation, or nothing was carried for it', async () => {
        await seedForRollback();
        const before = await dump();

        await rollBack({ 'w-agent-1': FRESH_START_SDK_SESSION_ID, 'w-embedded': null });

        expect(await dump()).toEqual(before);
      });

      it('is decided for each worker on its own', async () => {
        await seedForRollback();

        await rollBack({ 'w-agent-1': 'after-clear', 'w-agent-2': FRESH_START_SDK_SESSION_ID });

        expect(await conversationIds()).toEqual({
          'w-agent-1': 'after-clear',
          'w-agent-2': null,
          'w-embedded': 'sdk-conv-1',
        });
      });

      it('is what the commit wrote when the revert fails', async () => {
        await seedForRollback();
        resumeResults = ['null'];
        await injectFault('sessions-restore');

        expect((await makeRollbackService().convert(SID, CALLER)).outcome).toBe('rollback-failed');

        expect(await conversationIds()).toEqual({
          'w-agent-1': 'carried-w-agent-1',
          'w-agent-2': 'carried-w-agent-2',
          'w-embedded': 'carried-w-embedded',
        });
      });
    });

    it('removes only the artifact copies this conversion wrote, and restores every file', async () => {
      await seedForRollback();
      // art-1 was already under the shared account.
      await writeArtifactFile(SHARED, 'art-1', '<p>one</p>');
      resumeResults = ['null', 'ok'];

      expect((await makeRollbackService().convert(SID, CALLER)).outcome).toBe('rolled-back');

      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(SHARED, 'art-2')).toBeNull();
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-2')).toBe('<p>two</p>');
    });

    it('resumes as the shared account only once the completion message is stored', async () => {
      await seedForRollback();
      const service = makeRollbackService({
        queueAgentMessage: () => ({
          stored: Bun.sleep(20).then(() => void calls.push('stored')),
          discard: async () => {},
        }),
      });

      expect((await service.convert(SID, CALLER)).outcome).toBe('converted');

      expect(calls.filter((c) => c === 'stored' || c === 'resume')).toEqual(['stored', 'resume']);
    });

    it('finishes withdrawing the completion message before resuming the previous owner', async () => {
      await seedForRollback();
      resumeResults = ['null', 'ok'];
      const service = makeRollbackService({
        queueAgentMessage: () => ({
          stored: Promise.resolve(),
          discard: async () => {
            await Bun.sleep(20);
            calls.push('withdrawn');
          },
        }),
      });

      expect((await service.convert(SID, CALLER)).outcome).toBe('rolled-back');

      expect(calls.filter((c) => c === 'withdrawn' || c === 'resume')).toEqual(['resume', 'withdrawn', 'resume']);
    });

    it('withdraws a completion message that was still being stored, before resuming the previous owner', async () => {
      await seedForRollback();
      resumeResults = ['null', 'ok'];
      const service = makeRollbackService({
        queueAgentMessage: () => ({
          stored: new Promise<never>(() => {}),
          discard: async () => {
            calls.push('discard:completion');
          },
        }),
        timeouts: { deliveryMs: 50 },
      });

      expect((await service.convert(SID, CALLER)).outcome).toBe('rolled-back');

      // Once when the bound passed, once more for the rollback.
      expect(calls.filter((c) => c === 'discard:completion' || c === 'resume')).toEqual([
        'discard:completion',
        'resume',
        'discard:completion',
        'resume',
      ]);
    });

    it('a notice of the rollback that cannot be queued changes nothing, and is logged as an error', async () => {
      await seedForRollback();
      prepareSent = true;
      resumeResults = ['null', 'ok'];
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        const service = makeRollbackService({
          queueAgentMessage: () => ({ stored: Promise.reject(new Error('disk full')), discard: async () => {} }),
        });

        expect((await service.convert(SID, CALLER)).outcome).toBe('rolled-back');

        const logged = errorSpy.mock.calls.filter((call) => String(call[1]).includes('without being told that its account changed'));
        // The completion message and the notice.
        expect(logged).toHaveLength(2);
        expect(logged.map((call) => contextOf(call).sessionId)).toEqual([SID, SID]);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('restores the exact snapshot, resumes as the previous owner, and says cancelled wakeups were not restored', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['null', 'ok'];

      const result = await makeRollbackService().convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back');
      if (result.outcome !== 'rolled-back') throw new Error('unreachable');
      expect(calls.some((c) => c.startsWith('publish-paused'))).toBe(false); // the ordinary resumed event covers it
      expect(result.message).toContain('not restored');
      expect(result.cancelledWakeupsRestored).toBe(false);
      expect(result.cancelledWakeups.map((w) => w.id)).toEqual(['wk-1']);
      expect(wakeups).toEqual([]); // still cancelled
      // Session, every worker, moved rows: exactly as before, but for the carried conversation ids.
      expect(await dump()).toEqual(withCarriedIds(before));
      // Files: back with the previous owner, shared copies removed.
      expect(await readArtifactFile(PREV, 'art-1')).toBe('<p>one</p>');
      expect(await readArtifactFile(PREV, 'art-2')).toBe('<p>two</p>');
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
      expect(await readArtifactFile(SHARED, 'art-2')).toBeNull();
      // First resume saw the shared account, the second the previous owner.
      expect(ownerSeenByResume).toEqual([SHARED, PREV]);
      // The copied conversations and the queued completion message are removed.
      expect(calls.filter((c) => c === 'remove-carried')).toHaveLength(1);
      expect(calls).not.toContain('keep-carried');
      expect(calls).toContain('discard:completion');
      expect(queued.map((q) => q.content)).toEqual([composeConversionCompleteMessage(SHARED_USERNAME)]);
    });

    it('tells a prepared agent about the rollback, with the rollback wording', async () => {
      await seedForRollback();
      prepareSent = true;
      // As the prepare would have chosen: the embedded agent is preferred.
      preparedWorker = 'w-embedded';
      resumeResults = ['null', 'ok'];
      await makeRollbackService().convert(SID, CALLER);
      // The completion message is withdrawn before the notice is queued, both before the resume.
      expect(queued[1]).toEqual({ workerId: 'w-embedded', content: composeConversionNotCompletedMessage(`os-${PREV}`), owner: PREV, paused: true });
      const order = ['queue:completion', 'resume', 'discard:completion', 'queue:rolled-back-notice', 'resume'];
      expect(calls.filter((c) => order.includes(c))).toEqual(order);
    });

    it('a resume that throws is handled the same way', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['throw', 'ok'];
      const result = await makeRollbackService().convert(SID, CALLER);
      expect(result.outcome).toBe('rolled-back');
      expect(await dump()).toEqual(withCarriedIds(before));
    });

    it('rollback restores recorded ids only: a row created after the snapshot is not reassigned', async () => {
      await seedForRollback();
      resumeResults = ['null', 'ok'];
      const service = makeRollbackService({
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
      const service = makeRollbackService({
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
      // The session still belongs to the shared account: it keeps what it needs.
      expect(calls).toContain('keep-carried');
      expect(calls).not.toContain('remove-carried');
      expect(calls).not.toContain('discard:completion');
    });

    it('a failure of the second resume is reported as "ownership reverted, session paused"', async () => {
      await seedForRollback();
      const before = await dump();
      resumeResults = ['null', 'null'];

      const result = await makeRollbackService().convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back-paused');
      if (result.outcome !== 'rolled-back-paused') throw new Error('unreachable');
      expect(result.message).toContain('Ownership was reverted');
      expect(result.message).toContain('paused');
      expect(result.message).toContain('not restored');
      expect(await dump()).toEqual(withCarriedIds(before));
    });

    it('when the revert itself fails the response says the session is paused under the shared account', async () => {
      await seedForRollback();
      resumeResults = ['null'];
      await injectFault('sessions-restore');

      const result = await makeRollbackService().convert(SID, CALLER);

      expect(result.outcome).toBe('rollback-failed');
      if (result.outcome !== 'rollback-failed') throw new Error('unreachable');
      expect(result.message).toContain('could NOT be reverted');
      expect(result.message).toContain('paused');
      expect(result.message).toContain('shared account');
      expect(calls).toContain(`publish-paused:${SHARED}`);
      expect((await sessionRow()).created_by).toBe(SHARED);
      // A rollback that did not get to the rows leaves the files where the rows point.
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
      expect(calls).not.toContain('remove-carried');
      expect(calls).not.toContain('discard:completion');
    });
  });

  describe('the conversation id a failure before the commit resumes', () => {
    async function seedTwo() {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z'),
          defaultAgentWorker('w-agent-2', '2026-01-01T00:00:02.000Z'),
        ],
      });
    }

    async function conversationIds(): Promise<Record<string, string | null>> {
      const rows = await db.selectFrom('workers').select(['id', 'sdk_session_id']).execute();
      return Object.fromEntries(rows.map((row) => [row.id, row.sdk_session_id]));
    }

    const STORED = { 'w-agent-1': 'old-conversation-w-agent-1', 'w-agent-2': 'old-conversation-w-agent-2' };

    /** Every UPDATE statement issued against `workers`, whether or not it changes a row. */
    function watchingWorkerUpdates() {
      const issued: string[] = [];
      const watched = db.withPlugin({
        transformQuery: ({ node }) => {
          if (node.kind === 'UpdateQueryNode' && JSON.stringify(node.table).includes('"workers"')) issued.push(node.kind);
          return node;
        },
        transformResult: async ({ result }) => result,
      });
      return { issued, db: watched };
    }

    /**
     * A conversion whose carry-over reports `ids` and which then fails at the
     * step after it. `seenByResume` is what the rows held when the session was resumed.
     */
    function failing(ids: Record<string, string | null>, overrides: Partial<SessionOwnershipConversionDeps> = {}) {
      const seenByResume: Array<Record<string, string | null>> = [];
      const service = makeService({
        carryOverConversations: async () => ({
          sdkSessionIds: new Map(Object.entries(ids)),
          remove: async () => {},
          keep: async () => {},
        }),
        bootstrapSafeDirectory: async () => {
          throw new Error('git config is locked');
        },
        resumeSession: async (id) => {
          seenByResume.push(await conversationIds());
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
        ...overrides,
      });
      live.add(SID);
      return { convert: () => service.convert(SID, CALLER), seenByResume };
    }

    it('is the carried one, and nothing else of the rows changes', async () => {
      await seedTwo();
      const before = await dump();
      const run = failing({ 'w-agent-1': 'after-clear' });

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(run.seenByResume).toEqual([{ ...STORED, 'w-agent-1': 'after-clear' }]);
      expect(await dump()).toEqual({
        ...before,
        workers: before.workers.map((w) => (w.id === 'w-agent-1' ? { ...w, sdk_session_id: 'after-clear' } : w)),
      });
    });

    it('issues no write when the carried ids are the stored ones', async () => {
      await seedTwo();
      const watched = watchingWorkerUpdates();
      const run = failing(STORED, { db: watched.db });

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(run.seenByResume).toEqual([STORED]);
      expect(watched.issued).toEqual([]);
    });

    it('leaves the row of a worker marked to start a new conversation', async () => {
      await seedTwo();
      const watched = watchingWorkerUpdates();
      const run = failing({ 'w-agent-1': FRESH_START_SDK_SESSION_ID, 'w-agent-2': null }, { db: watched.db });

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(run.seenByResume).toEqual([STORED]);
      expect(watched.issued).toEqual([]);
    });

    it('is the stored one when the carry-over itself failed', async () => {
      await seedTwo();
      const watched = watchingWorkerUpdates();
      const run = failing({}, {
        db: watched.db,
        carryOverConversations: async () => {
          throw new Error('the copy failed');
        },
      });

      await expect(run.convert()).rejects.toThrow('the copy failed');

      expect(run.seenByResume).toEqual([STORED]);
      expect(watched.issued).toEqual([]);
    });

    it('is not written once the session has another owner', async () => {
      await seedTwo();
      const run = failing(
        { 'w-agent-1': 'after-clear' },
        {
          bootstrapSafeDirectory: async () => {
            await db.updateTable('sessions').set({ created_by: OTHER }).where('id', '=', SID).execute();
            throw new Error('git config is locked');
          },
        },
      );

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(await conversationIds()).toEqual(STORED);
    });

    it('a write that fails changes neither the resume nor what the conversion answers', async () => {
      await seedTwo();
      await injectFault('workers-update');
      const run = failing({ 'w-agent-1': 'after-clear' });

      const err = await run.convert().then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect((err as ConversionNotCompletedError).message).toBe('git config is locked');
      expect(run.seenByResume).toEqual([STORED]);
    });

    it('does not overwrite an id stored since the pause', async () => {
      await seedTwo();
      const run = failing(
        { 'w-agent-1': 'after-clear' },
        {
          bootstrapSafeDirectory: async () => {
            await db.updateTable('workers').set({ sdk_session_id: 'stored-meanwhile' }).where('id', '=', 'w-agent-1').execute();
            throw new Error('git config is locked');
          },
        },
      );

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(await conversationIds()).toEqual({ ...STORED, 'w-agent-1': 'stored-meanwhile' });
    });

    it('is written over a row that held no id', async () => {
      await seedWorktreeSession({ workers: [defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z', { sdkSessionId: null })] });
      const run = failing({ 'w-agent-1': 'after-clear' });

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(run.seenByResume).toEqual([{ 'w-agent-1': 'after-clear' }]);
    });

    it('is written for every worker or for none', async () => {
      await seedTwo();
      await sql`CREATE TRIGGER fault_second_worker BEFORE UPDATE ON workers WHEN NEW.id = 'w-agent-2' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`.execute(db);
      const run = failing({ 'w-agent-1': 'after-clear', 'w-agent-2': 'resumed-other' });

      const err = await run.convert().then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect((err as ConversionNotCompletedError).message).toBe('git config is locked');
      expect(run.seenByResume).toEqual([STORED]);
      expect(await conversationIds()).toEqual(STORED);
    });

    it('is decided for each worker on its own', async () => {
      await seedTwo();
      const run = failing({ 'w-agent-1': 'after-clear', 'w-agent-2': FRESH_START_SDK_SESSION_ID });

      await expect(run.convert()).rejects.toThrow('git config is locked');

      expect(await conversationIds()).toEqual({ ...STORED, 'w-agent-1': 'after-clear' });
    });
  });

  // ---------- refused before anything is paused ----------

  describe('refused before anything is paused', () => {
    async function expectRefused(overrides: Partial<SessionOwnershipConversionDeps>, message: string, status = 400) {
      const before = await dump();

      const err = await makeService(overrides).convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(status === 400 ? ValidationError : ConversionNotCompletedError);
      expect(err.statusCode).toBe(status);
      expect(err.message).toContain(message);
      expect(calls).not.toContain('pause');
      expect(calls).not.toContain('carry');
      expect(await dump()).toEqual(before);
    }

    it('while a run_process process is running, and accepted once it has exited', async () => {
      await seedWorktreeSession();
      processCount = 1;
      await expectRefused({}, '1 running process(es) started with run_process');

      processCount = 0;
      expect((await makeService().convert(SID, CALLER)).outcome).toBe('converted');
    });

    it('when a terminal agent worker has no stored conversation id', async () => {
      await seedWorktreeSession({
        workers: [defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z', { sdkSessionId: null })],
      });
      const carryOver = new ConversationCarryOver({
        getContinueTemplate: () => 'claude {{conversationId:+--resume}}',
        getEmbeddedEngine: () => 'claude-sdk',
        getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: '/unused' }),
        readConfigDir: async () => ({ ok: false, reason: 'not read by these tests' }),
      });

      await expectRefused(
        { findUncarriableReason: (workers) => carryOver.findUncarriableReason(workers) },
        'could not be carried over',
      );
    });

    it('when a running CLI says its conversation cannot be told', async () => {
      await seedWorktreeSession();
      await expectRefused(
        {
          getAgentPtyPid: () => 4321,
          readLiveConversations: async () => {
            throw new ConversationRefusedError('a dialog is open');
          },
        },
        'a dialog is open',
      );
    });

    it('when a conversation cannot be told, asked with what each running CLI recorded', async () => {
      await seedWorktreeSession();
      const asked: Array<Array<string | undefined>> = [];
      await expectRefused(
        {
          getAgentPtyPid: () => 4321,
          readLiveConversations: async ({ workers }) => new Map([[workers[0]!.id, { sessionId: 'live-id', process: '4321:1' }]]),
          refuseUnresolvableConversations: async ({ workers }) => {
            asked.push(workers.map((worker) => worker.liveSessionId));
            throw new ConversationRefusedError('it may have moved');
          },
        },
        'it may have moved',
      );
      expect(asked).toEqual([['live-id']]);
    });

    it('when a record read again just before the pause no longer matches', async () => {
      await seedWorktreeSession();
      await expectRefused(
        {
          getAgentPtyPid: () => 4321,
          confirmLiveConversations: async () => {
            throw new ConversationCarryOverError('the conversation was switched');
          },
        },
        'the conversation was switched',
        409,
      );
    });

    it('reads the records again after every other check, and pauses only when that read is done', async () => {
      await seedWorktreeSession();
      const checks = Promise.withResolvers<void>();
      const reread = Promise.withResolvers<void>();
      const steps: string[] = [];
      const atRead = Promise.withResolvers<void>();
      const atReread = Promise.withResolvers<void>();
      const earlier = new Map([['w-agent-1', { sessionId: 'live-id', process: '4321:1' }]]);
      const converting = makeService({
        getAgentPtyPid: () => 4321,
        readLiveConversations: async () => earlier,
        refuseUnresolvableConversations: async () => {
          atRead.resolve();
          await checks.promise;
          steps.push('checks done');
        },
        confirmLiveConversations: async (input) => {
          steps.push(`reread ${input.earlier === earlier} ${input.workers.map((worker) => worker.ptyPid).join()}`);
          atReread.resolve();
          await reread.promise;
          steps.push('reread done');
        },
        pauseSession: async (id) => {
          steps.push('pause');
          live.delete(id);
          return { paused: true };
        },
      }).convert(SID, CALLER);

      await atRead.promise;
      expect(steps).toEqual([]);
      checks.resolve();
      await atReread.promise;
      expect(steps).toEqual(['checks done', 'reread true 4321']);
      reread.resolve();
      await converting;

      expect(steps).toEqual(['checks done', 'reread true 4321', 'reread done', 'pause']);
    });

    it("when the previous owner has no resolvable OS account", async () => {
      await seedWorktreeSession();
      await expectRefused({ resolveUsername: async () => null }, 'could not be resolved', 409);
    });

    it("when looking up the previous owner's account hangs, and the lock is released", async () => {
      await seedWorktreeSession();
      await expectRefused({ resolveUsername: () => new Promise<never>(() => {}), timeouts: { usernameMs: 50 } }, 'could not be resolved', 409);
      expect(lifecycleLocks.size).toBe(0);
    });

    it("when the previous owner's transcripts cannot be looked up, and logs it as an error with the cause", async () => {
      await seedWorktreeSession();
      const before = await dump();
      const cause = new Error('the listing could not be started');
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        const err = await makeService({
          refuseUnresolvableConversations: async () => {
            throw cause;
          },
        })
          .convert(SID, CALLER)
          .catch((e) => e);

        expect(err).toBeInstanceOf(ConversionNotCompletedError);
        expect(err.statusCode).toBe(409);
        expect(err.message).toContain('the listing could not be started');
        expect(calls).not.toContain('pause');
        expect(await dump()).toEqual(before);
        const logged = errorSpy.mock.calls.filter((call) => call[1] === 'The session was not converted');
        expect(logged).toHaveLength(1);
        const context = contextOf(logged[0]!);
        expect(context.sessionId).toBe(SID);
        expect((context.err as Error).cause).toBe(cause);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  // ---------- a recipient with no conversation yet ----------

  describe('a terminal recipient with no conversation yet', () => {
    const noConversation: Partial<SessionOwnershipConversionDeps> = {
      carryOverConversations: async (input) => ({
        sdkSessionIds: new Map(input.workers.map((w) => [w.id, FRESH_START_SDK_SESSION_ID])),
        remove: async () => {},
        keep: async () => {},
      }),
    };

    async function seed() {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z', { deliverInitialPromptOnActivation: false }),
          defaultAgentWorker('w-agent-2', '2026-01-01T00:00:02.000Z'),
        ],
        initialPrompt: 'original task',
        initialPromptDelivered: false,
      });
    }

    const resumedWith = (activated: boolean, initialPromptDelivered?: boolean) => async (id: string) => {
      live.add(id);
      const workers: Session['workers'] = [
        { id: 'w-agent-1', type: 'agent', name: 'Claude', createdAt: '2026-01-01T00:00:01.000Z', agentId: 'claude-code', activated },
      ];
      return { session: buildWorktreeSession({ id, workers, initialPromptDelivered }) as Session };
    };

    it('gets the completion message as its first prompt, with the pending original prompt, and nothing is queued', async () => {
      await seed();

      const result = await makeService(noConversation).convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      const row = await sessionRow();
      expect(row.initial_prompt).toBe(`${composeConversionCompleteMessage(SHARED_USERNAME)}\n\n---\n\noriginal task`);
      expect(row.initial_prompt_delivered).toBe(0);
      const workers = await db.selectFrom('workers').where('session_id', '=', SID).selectAll().orderBy('id').execute();
      expect(workers.map((w) => w.deliver_initial_prompt_on_activation)).toEqual([1, 0]);
      expect(queued).toEqual([]);
    });

    it('a resume failure writes the original prompt fields back', async () => {
      await seed();
      const before = await dump();
      resumeResults = ['null', 'ok'];

      const result = await makeService(noConversation).convert(SID, CALLER);

      expect(result.outcome).toBe('rolled-back');
      expect(await dump()).toEqual(before);
    });

    it('reports converted-handoff-pending when it did not start and the prompt is still owed', async () => {
      await seed();

      const result = await makeService({ ...noConversation, resumeSession: resumedWith(false) }).convert(SID, CALLER);

      expect(result.outcome).toBe('converted-handoff-pending');
      if (result.outcome !== 'converted-handoff-pending') throw new Error('unreachable');
      expect(result.message).toContain('will be delivered when that agent next starts');
      expect(result.handoffWorkerId).toBe('w-agent-1');
      expect((await sessionRow()).created_by).toBe(SHARED);
      expect(calls).not.toContain('remove-carried');
    });

    it('is converted when it started, or when the prompt was already delivered', async () => {
      await seed();
      expect((await makeService({ ...noConversation, resumeSession: resumedWith(true) }).convert(SID, CALLER)).outcome).toBe('converted');

      await repo.delete(SID);
      await seed();
      live.add(SID);
      expect((await makeService({ ...noConversation, resumeSession: resumedWith(false, true) }).convert(SID, CALLER)).outcome).toBe('converted');
    });

    it('a recipient that carries a conversation is converted even when it did not start: the message stays queued', async () => {
      await seed();

      const result = await makeService({ resumeSession: resumedWith(false) }).convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      expect(queued).toHaveLength(1);
    });
  });

  // ---------- conversation carry-over ----------

  describe('the conversation', () => {
    async function workerRows() {
      return db.selectFrom('workers').where('session_id', '=', SID).selectAll().orderBy('created_at').execute();
    }

    it('is carried for every agent worker, from the previous owner to the shared account, before the commit', async () => {
      await seedWorktreeSession({
        initialPrompt: 'ORIGINAL TASK TEXT',
        initialPromptDelivered: false,
        workers: [
          defaultAgentWorker('w-second', '2026-01-01T00:00:02.000Z'),
          defaultAgentWorker('w-first', '2026-01-01T00:00:01.000Z'),
          buildPersistedGitDiffWorker({ id: 'w-diff' }),
        ],
      });
      const before = await sessionRow();

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
      expect(carryInputs).toHaveLength(1);
      expect(carryInputs[0]).toMatchObject({ fromUsername: `os-${PREV}`, toUsername: SHARED_USERNAME, cwd: LOCATION });
      expect(carryInputs[0]!.workers.map((w) => [w.id, w.sdkSessionId])).toEqual([
        ['w-first', 'old-conversation-w-first'],
        ['w-second', 'old-conversation-w-second'],
      ]);
      expect(calls.indexOf('carry')).toBeGreaterThan(calls.indexOf('pause'));
      expect(calls.indexOf('carry')).toBeLessThan(calls.indexOf('resume'));
      // The id each worker now resumes is the carried one; no prompt field is rewritten.
      expect((await workerRows()).filter((w) => w.type === 'agent').map((w) => w.sdk_session_id)).toEqual([
        'carried-w-first',
        'carried-w-second',
      ]);
      expect((await workerRows()).filter((w) => w.type === 'agent').map((w) => w.deliver_initial_prompt_on_activation)).toEqual([1, 1]);
      const after = await sessionRow();
      expect([after.initial_prompt, after.initial_prompt_delivered]).toEqual([
        before.initial_prompt,
        before.initial_prompt_delivered,
      ]);
    });

    it('sends the completion message once, to the first-created embedded agent, after the commit and the resume', async () => {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-terminal-agent', '2026-01-01T00:00:01.000Z'),
          buildPersistedEmbeddedAgentWorker({ id: 'w-embedded', createdAt: '2026-01-01T00:00:02.000Z', sdkSessionId: 'c' }),
        ],
      });

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome === 'converted' && result.handoffWorkerId).toBe('w-embedded');
      expect(queued).toEqual([
        { workerId: 'w-embedded', content: composeConversionCompleteMessage(SHARED_USERNAME), owner: SHARED, paused: true },
      ]);
      // Queued before the resume, which is what delivers it.
      expect(calls.indexOf('queue:completion')).toBeLessThan(calls.indexOf('resume'));
    });

    it('a session with no agent worker converts with nothing carried and no message, even after a prepare', async () => {
      prepareSent = true;
      await seedWorktreeSession({ workers: [buildPersistedGitDiffWorker({ id: 'w-diff' })] });

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome === 'converted' && result.handoffWorkerId).toBeNull();
      expect((await sessionRow()).created_by).toBe(SHARED);
      expect(carryInputs).toEqual([]);
      expect(queued).toEqual([]);
    });

    it('a message that cannot be queued does not undo or hide the committed conversion, and is logged as an error', async () => {
      await seedWorktreeSession();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        const result = await makeService({
          queueAgentMessage: () => ({
            stored: Promise.reject(new Error('boom')),
            discard: async () => {},
          }),
        }).convert(SID, CALLER);

        expect(result.outcome).toBe('converted');
        expect((await sessionRow()).created_by).toBe(SHARED);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: SID }),
          expect.stringContaining('the agent may continue without being told that its account changed'),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('keeps the carried conversations, after the resume, when the conversion stands', async () => {
      await seedWorktreeSession();

      await makeService().convert(SID, CALLER);

      expect(calls.filter((c) => ['resume', 'keep-carried', 'remove-carried'].includes(c))).toEqual(['resume', 'keep-carried']);
    });

    it('fails before the commit when a process was started for the session after the first check', async () => {
      await seedWorktreeSession();
      const before = await dump();
      // Started while the session is paused, by another session's caller.
      const service = makeService({
        bootstrapSafeDirectory: async () => {
          processCount = 1;
          return { added: false };
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(err.statusCode).toBe(409);
      expect(err.message).toContain('run_process');
      expect(await dump()).toEqual(withCarriedIds(before));
      expect(ownerSeenByResume).toEqual([PREV]);
      expect(calls).toContain('remove-carried');
    });

    it('hands the directories of both sides to every step that reads or writes under them', async () => {
      await seedWorktreeSession();
      const directories = { terminal: { from: '/from/.claude', to: '/to/.claude' } };
      const asked: unknown[] = [];
      const seen: unknown[] = [];
      const service = makeService({
        resolveClaudeDirectories: async (input) => {
          asked.push([input.fromUsername, input.toUsername, input.cwd]);
          return directories;
        },
        refuseUnresolvableConversations: async (input) => {
          seen.push(input.directories);
        },
        carryOverConversations: async (input) => {
          seen.push(input.directories);
          throw new ConversationCarryOverError('stop here');
        },
      });

      await expect(service.convert(SID, CALLER)).rejects.toThrow('stop here');

      expect(asked).toEqual([[`os-${PREV}`, SHARED_USERNAME, LOCATION]]);
      expect(seen).toEqual([directories, directories]);
    });

    it('refuses before the pause when a Claude directory cannot be told', async () => {
      await seedWorktreeSession();
      const service = makeService({
        resolveClaudeDirectories: async () => {
          throw new ConversationCarryOverError('both use the same Claude directory');
        },
      });

      const err = await service.convert(SID, CALLER).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(String(err)).toContain('both use the same Claude directory');
      expect(calls).not.toContain('pause');
    });

    it('reads which conversation each running terminal CLI is in before pausing, and passes it to the carry-over', async () => {
      await seedWorktreeSession({
        workers: [
          defaultAgentWorker('w-running', '2026-01-01T00:00:01.000Z'),
          defaultAgentWorker('w-stopped', '2026-01-01T00:00:02.000Z'),
          buildPersistedEmbeddedAgentWorker({ id: 'w-embedded', createdAt: '2026-01-01T00:00:03.000Z', sdkSessionId: 'c' }),
        ],
      });
      const reads: unknown[] = [];

      await makeService({
        getAgentPtyPid: (_sessionId, workerId) => (workerId === 'w-running' ? 4321 : null),
        readLiveConversations: async (input) => {
          calls.push('read-live');
          reads.push(input);
          return new Map([['w-running', { sessionId: 'live-conversation', process: '4321:1' }]]);
        },
      }).convert(SID, CALLER);

      expect(reads).toEqual([{ workers: [{ id: 'w-running', ptyPid: 4321 }], username: `os-${PREV}`, cwd: LOCATION, directories: {} }]);
      expect(calls.indexOf('read-live')).toBeLessThan(calls.indexOf('pause'));
      expect(carryInputs[0]!.workers.map((w) => [w.id, w.liveSessionId])).toEqual([
        ['w-running', 'live-conversation'],
        ['w-stopped', undefined],
        ['w-embedded', undefined],
      ]);
    });

    it('refuses, and resumes, when an agent worker appeared after the previous owner was read', async () => {
      await seedWorktreeSession();
      const before = await dump();

      const err = await makeService({
        pauseSession: async (id) => {
          await seedWorktreeSession({
            workers: [
              defaultAgentWorker('w-agent-1', '2026-01-01T00:00:01.000Z'),
              defaultAgentWorker('w-late', '2026-01-01T00:00:09.000Z'),
            ],
          });
          live.delete(id);
          return { paused: true };
        },
      })
        .convert(SID, CALLER)
        .catch((e) => e);

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(err.message).toContain('a worker was added');
      expect(calls).not.toContain('carry');
      expect(calls).toContain('resume');
      expect((await sessionRow()).created_by).toBe(before.sessions[0]!.created_by);
    });

    it('selectHandoffRecipient prefers the first-created embedded agent, else the first-created terminal agent, else none', () => {
      expect(selectHandoffRecipient([{ id: 'a', type: 'agent' }, { id: 'e', type: 'embedded-agent' }])?.id).toBe('e');
      expect(selectHandoffRecipient([{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }])?.id).toBe('a');
      expect(selectHandoffRecipient([])).toBeNull();
    });
  });

  describe('a conversation that cannot be carried over', () => {
    let homes: ClaudeHomes;

    beforeEach(() => {
      homes = createClaudeHomes();
    });

    afterEach(async () => {
      await homes.cleanup();
    });

    function homeDirectories() {
      const dirs = { from: homes.homeOf(`os-${PREV}`), to: homes.homeOf(SHARED_USERNAME) };
      return { terminal: dirs, 'claude-sdk': dirs };
    }

    /** The real carry-over over real files, with the previous owner's transcript in place. */
    async function realCarryOver(
      transcript = `${transcriptLine('old-conversation-w-agent-1')}\n`,
    ): Promise<SessionOwnershipConversionDeps['carryOverConversations']> {
      await homes.write(`os-${PREV}`, transcriptPathOf('old-conversation-w-agent-1'), transcript);
      const carryOver = new ConversationCarryOver({
        getContinueTemplate: () => 'claude {{conversationId:+--resume}}',
        getEmbeddedEngine: () => 'claude-sdk',
        getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: '/unused' }),
        readConfigDir: async () => ({ ok: false, reason: 'not read by these tests' }),
        runAsUserImpl: homes.runAsUserImpl,
        spawnAsUserImpl: homes.spawnAsUserImpl,
        manifest: new ConversionManifestStore(path.join(homes.root, 'manifests')),
      });
      return (input) => carryOver.carry({ ...input, directories: homeDirectories() });
    }

    /** Nothing was converted: the request fails with the reason and the session runs as before. */
    async function expectNotConverted(service: SessionOwnershipConversionService, before: unknown) {
      const err = await withinTwoSeconds(service.convert(SID, CALLER).then(() => null, (e) => e));
      expect(err).toBeInstanceOf(ConversationCarryOverError);
      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(err.statusCode).toBe(409);
      expect(err.message).toContain('Nothing was converted');
      expect(await dump()).toEqual(before as Awaited<ReturnType<typeof dump>>);
      expect(ownerSeenByResume).toEqual([PREV]);
      expect(calls).not.toContain('cancel-wakeups');
      expect(calls.some((c) => c.startsWith('safe-directory:'))).toBe(false);
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
      return err.message as string;
    }

    async function seed() {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      return dump();
    }

    const failingCarry: Partial<SessionOwnershipConversionDeps> = {
      carryOverConversations: async () => {
        throw new ConversationCarryOverError('nope');
      },
    };

    const never = () => new Promise<never>(() => {});

    /** Fails the test, rather than hanging it, when a wait under the lock has no bound. */
    const withinTwoSeconds = <T,>(work: Promise<T>): Promise<T> =>
      Promise.race([
        work,
        Bun.sleep(2_000).then(() => {
          throw new Error('the conversion did not finish: a wait is unbounded');
        }),
      ]);

    it('fails with the copy failure as the reason, leaving nothing in the shared account', async () => {
      const before = await seed();
      const carry = await realCarryOver();
      await homes.write(SHARED_USERNAME, 'projects', 'a file where the directory has to be');

      const message = await expectNotConverted(makeService({ carryOverConversations: carry }), before);

      expect(message).toContain('could not be copied');
      expect(await homes.files(SHARED_USERNAME)).toEqual(['projects']);
      expect(queued).toEqual([]); // no prepare was ever asked for
    });

    it('fails with the verification failure as the reason and removes the copy', async () => {
      const before = await seed();
      const carry = await realCarryOver(`${transcriptLine('old-conversation-w-agent-1')}\n{"cut`);

      const message = await expectNotConverted(makeService({ carryOverConversations: carry }), before);

      expect(message).toContain('could not be verified');
      expect(await homes.files(SHARED_USERNAME)).toEqual([]);
    });

    it('tells an agent that was asked to prepare, through the message the resume delivers', async () => {
      prepareSent = true;
      const before = await seed();

      await expectNotConverted(makeService(failingCarry), before);

      expect(queued).toEqual([{ workerId: 'w-agent-1', content: composeConversionNotCompletedMessage(`os-${PREV}`), owner: PREV, paused: true }]);
      expect(calls.indexOf('queue:rolled-back-notice')).toBeLessThan(calls.indexOf('resume'));
    });

    it('says so when the session cannot be resumed', async () => {
      const before = await seed();
      resumeResults = ['null'];

      const err = await makeService(failingCarry).convert(SID, CALLER).catch((e) => e);

      expect(err.statusCode).toBe(409);
      expect(err.message).toContain('nope');
      expect(err.message).toContain('could not be resumed');
      expect(await dump()).toEqual(before);
    });

    it('gives the carry-over the window from before the running CLI was read to the request to pause', async () => {
      await seed();
      let tick = FIXED_NOW.getTime();
      let readAt = 0;
      let pausedAt = 0;
      await makeService({
        now: () => new Date(tick++),
        getAgentPtyPid: () => 123,
        pauseSession: async (id) => {
          pausedAt = tick++;
          live.delete(id);
          return { paused: true };
        },
        readLiveConversations: async () => {
          readAt = tick++;
          return new Map();
        },
      }).convert(SID, CALLER);

      expect(readAt).toBeGreaterThan(0);
      expect(carryInputs[0]!.resolvedSince).toBeGreaterThanOrEqual(FIXED_NOW.getTime());
      expect(carryInputs[0]!.resolvedSince).toBeLessThan(readAt);
      expect(carryInputs[0]!.resolvedUntil).toBeGreaterThan(readAt);
      expect(carryInputs[0]!.resolvedUntil).toBeLessThan(pausedAt);
    });

    it('sends the same rollback notice, without a cause, before and after the commit', async () => {
      prepareSent = true;
      await seed();
      await makeService(failingCarry).convert(SID, CALLER).catch(() => {});
      live.add(SID);
      resumeResults = ['null', 'ok'];
      await makeService().convert(SID, CALLER);

      const notices = queued.filter((message) => message.content.startsWith('The move of this session'));
      expect(notices.map((message) => message.content)).toEqual([
        composeConversionNotCompletedMessage(`os-${PREV}`),
        composeConversionNotCompletedMessage(`os-${PREV}`),
      ]);
    });

    describe('the response a client gets', () => {
      /** What the app's error handler answers for a failed conversion. */
      async function responseFor(service: SessionOwnershipConversionService) {
        const app = new Hono();
        app.onError(onApiError);
        app.post('/', async (c) => c.json(await service.convert(SID, CALLER)));
        const res = await app.request('/', { method: 'POST' });
        return { status: res.status, body: (await res.json()) as unknown };
      }

      const notCompleted = (reason: string, runningAsPreviousOwner: boolean) => ({
        status: 409,
        body: { error: expect.stringContaining(reason), code: 'conversion_not_completed', runningAsPreviousOwner },
      });

      it('says the session is running again as the previous owner', async () => {
        await seed();

        expect(await responseFor(makeService(failingCarry))).toEqual(notCompleted('nope', true));
      });

      it('says it is not running when it could not be resumed', async () => {
        await seed();
        resumeResults = ['null'];

        expect(await responseFor(makeService(failingCarry))).toEqual(notCompleted('could not be resumed', false));
      });

      it('says it is not running when it was not running before', async () => {
        await seed();
        live.clear();

        expect(await responseFor(makeService(failingCarry))).toEqual(notCompleted('nope', false));
      });

      /** The carry-over fails after `change`. */
      const failingAfter = (change: () => Promise<unknown>): Partial<SessionOwnershipConversionDeps> => ({
        carryOverConversations: async () => {
          await change();
          throw new ConversationCarryOverError('nope');
        },
      });

      for (const [name, change] of [
        ['another account owns the session', () => db.updateTable('sessions').set({ created_by: OTHER }).where('id', '=', SID).execute()],
        ['the owner cannot be read', () => db.schema.alterTable('sessions').renameTo('sessions_elsewhere').execute()],
      ] as const) {
        it(`says nothing about the previous owner when ${name}`, async () => {
          await seed();

          const { body } = await responseFor(makeService(failingAfter(change)));

          expect(body).toMatchObject({ code: 'conversion_not_completed' });
          expect(body).not.toHaveProperty('runningAsPreviousOwner');
        });
      }

      describe('for a conflict', () => {
        /** Another request changes a row while the conversation is being copied, so the commit refuses. */
        const duringCopy = (change: () => Promise<unknown>): Partial<SessionOwnershipConversionDeps> => ({
          carryOverConversations: async () => {
            await change();
            return { sdkSessionIds: new Map(), keep: async () => {}, remove: async () => {} };
          },
        });
        const rebind = duringCopy(() =>
          db.updateTable('repositories').set({ shared_account_user_id: OTHER }).where('id', '=', REPO_ID).execute(),
        );
        const conflict = (reason: string, extra: { runningAsPreviousOwner?: boolean } = {}) => ({
          status: 409,
          body: { error: expect.stringContaining(reason), code: 'session_conversion_conflict', ...extra },
        });

        it('after the pause, says the session is running again', async () => {
          await seed();

          expect(await responseFor(makeService(rebind))).toEqual(
            conflict('binding changed', { runningAsPreviousOwner: true }),
          );
          expect(calls).toContain('resume');
        });

        it('after the pause, says it is not running when it could not be resumed', async () => {
          await seed();
          resumeResults = ['null'];

          expect(await responseFor(makeService(rebind))).toEqual(
            conflict('could not be resumed', { runningAsPreviousOwner: false }),
          );
        });

        it('after a failed resume, names the session once and keeps both the reason and the resume note', async () => {
          await seed();
          resumeResults = ['null'];

          const { body } = await responseFor(makeService(rebind));

          const { error } = body as { error: string };
          expect(error.split('is busy with another request')).toHaveLength(2);
          expect(error).toContain('binding changed');
          expect(error).toContain('; the session was paused for the conversion and could not be resumed');
        });

        it('says nothing about the previous owner once the shared account owns the session', async () => {
          await seed();
          const lost = duringCopy(() =>
            db.updateTable('sessions').set({ created_by: SHARED }).where('id', '=', SID).execute(),
          );

          expect(await responseFor(makeService(lost))).toEqual(conflict('another conversion won'));
        });

        it('says nothing about the previous owner when a third account owns the session', async () => {
          await seed();
          const moved = duringCopy(() =>
            db.updateTable('sessions').set({ created_by: OTHER }).where('id', '=', SID).execute(),
          );

          const { body } = await responseFor(makeService(moved));

          expect(body).toMatchObject({ code: 'session_conversion_conflict' });
          expect(body).not.toHaveProperty('runningAsPreviousOwner');
        });

        it('before the pause, has no runningAsPreviousOwner: another request holds the session', async () => {
          await seed();

          expect(await responseFor(makeService({ acquireLifecycleLock: () => false }))).toEqual(
            conflict('already in progress'),
          );
        });

        it('has no runningAsPreviousOwner when the session could not be paused', async () => {
          await seed();

          expect(await responseFor(makeService({ pauseSession: async () => ({ paused: false }) }))).toEqual(
            conflict('could not be paused'),
          );
        });
      });

      it('says a session that was never paused is still running', async () => {
        await seed();

        expect(await responseFor(makeService({ resolveUsername: async () => null }))).toEqual(
          notCompleted('could not be resolved', true),
        );
      });
    });

    it('does not resume a session that was not running', async () => {
      await seed();
      live.clear();

      const err = await makeService(failingCarry).convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(ConversationCarryOverError);
      expect(calls).not.toContain('resume');
    });

    it('fails when the copy hangs, and releases the lock for the next resume', async () => {
      const before = await seed();
      await homes.write(`os-${PREV}`, transcriptPathOf('old-conversation-w-agent-1'), `${transcriptLine('old-conversation-w-agent-1')}\n`);
      const hung = new ConversationCarryOver({
        getContinueTemplate: () => 'claude {{conversationId:+--resume}}',
        getEmbeddedEngine: () => 'claude-sdk',
        getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: '/unused' }),
        readConfigDir: async () => ({ ok: false, reason: 'not read by these tests' }),
        runAsUserImpl: homes.runAsUserImpl,
        spawnAsUserImpl: (opts) => homes.spawnAsUserImpl({ ...opts, command: 'sleep 30' }),
        timeouts: { copyMs: 200 },
      });
      const released: string[] = [];
      const service = makeService({
        carryOverConversations: (input) => hung.carry({ ...input, directories: homeDirectories() }),
        releaseLifecycleLock: (id) => released.push(id),
      });

      expect(await expectNotConverted(service, before)).toContain('timed out');
      expect(released).toEqual([SID]);
    }, 10_000);

    it('keeps the copies when the owner check before removing them hangs', async () => {
      const before = await seed();
      const sessionsRead = db.selectFrom.bind(db);
      let hang = false;
      const hangingDb = new Proxy(db, {
        get(target, property) {
          if (property !== 'selectFrom') {
            const value = Reflect.get(target, property) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return (table: Parameters<typeof sessionsRead>[0]) =>
            hang ? { where: () => ({ select: () => ({ executeTakeFirst: never }) }) } : sessionsRead(table);
        },
      });
      const service = makeService({
        db: hangingDb,
        timeouts: { ownershipMs: 50 },
        bootstrapSafeDirectory: async () => {
          hang = true;
          throw new Error('safe.directory failed');
        },
      });

      await expect(withinTwoSeconds(service.convert(SID, CALLER))).rejects.toThrow('safe.directory failed');

      expect(await dump()).toEqual(withCarriedIds(before));
      expect(calls).not.toContain('remove-carried');
    });

    it('tells the carry-over whether the row still names the previous owner', async () => {
      await seed();
      const answers: boolean[] = [];
      const service = makeService({
        carryOverConversations: async (input) => {
          answers.push(await input.isOwnedByPreviousOwner());
          await db.updateTable('sessions').set({ created_by: SHARED }).where('id', '=', SID).execute();
          answers.push(await input.isOwnedByPreviousOwner());
          throw new ConversationCarryOverError('nope');
        },
      });

      await service.convert(SID, CALLER).catch(() => {});

      expect(answers).toEqual([true, false]);
    });

    it('stays a server error when the commit may have happened', async () => {
      await seed();
      const transaction = db.transaction.bind(db);
      // Commits, then reports a failure: the caller cannot tell which happened.
      const landing = new Proxy(db, {
        get(target, property) {
          if (property !== 'transaction') {
            const value = Reflect.get(target, property) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return () => ({
            execute: async (work: Parameters<ReturnType<typeof transaction>['execute']>[0]) => {
              await transaction().execute(work);
              throw new Error('connection lost after commit');
            },
          });
        },
      });

      const err = await makeService({ db: landing }).convert(SID, CALLER).catch((e) => e);

      expect(err).not.toBeInstanceOf(ConversionNotCompletedError);
      expect(String(err.message)).toContain('connection lost after commit');
      expect((await sessionRow()).created_by).toBe(SHARED);
    });

    it('is still converted when queueing the message hangs', async () => {
      await seed();
      let discards = 0;
      const service = makeService({
        queueAgentMessage: () => ({ stored: never(), discard: async () => void (discards += 1) }),
        timeouts: { deliveryMs: 50 },
      });

      expect((await withinTwoSeconds(service.convert(SID, CALLER))).outcome).toBe('converted');
      // A write still in flight must not publish later.
      expect(discards).toBe(1);
    });

    it('removes the conversations, artifact copies and safe.directory entry when a later step fails before the commit', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      await injectFault('workers-update');

      await makeService().convert(SID, CALLER).catch(() => {});

      expect(calls).toContain('remove-carried');
      expect(calls).toContain(`remove-safe-directory:${SHARED_USERNAME}:${LOCATION}`);
      expect(await readArtifactFile(SHARED, 'art-1')).toBeNull();
    });

    it('keeps a safe.directory entry that was there before this conversion', async () => {
      await seedWorktreeSession();
      await injectFault('workers-update');

      await makeService({ bootstrapSafeDirectory: async () => ({ added: false }) }).convert(SID, CALLER).catch(() => {});

      expect(calls).toContain('remove-carried');
      expect(calls.some((c) => c.startsWith('remove-safe-directory:'))).toBe(false);
    });

    it('keeps an artifact copy that was there before this conversion', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      await writeArtifactFile(SHARED, 'art-1', '<p>one</p>');
      await injectFault('workers-update');

      await makeService().convert(SID, CALLER).catch(() => {});

      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
    });

    it('leaves everything when another conversion won the race: it is at the same paths as its own', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID, '<p>one</p>');
      const service = makeService({
        copyArtifactFileImpl: async (from, to, id) => {
          const result = await copyArtifactFile(from, to, id);
          await db.updateTable('sessions').set({ created_by: SHARED }).where('id', '=', SID).execute();
          return result;
        },
      });

      const err = await service.convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(calls).not.toContain('remove-carried');
      expect(calls.some((c) => c.startsWith('remove-safe-directory:'))).toBe(false);
      expect(await readArtifactFile(SHARED, 'art-1')).toBe('<p>one</p>');
    });
  });

  // ---------- refuses outright while wakeups exist (Issue #2393) ----------

  describe('the prepare step', () => {
    const NOTICE = composeConversionNotCompletedMessage(`os-${PREV}`);
    const notices = () => queued.filter((message) => message.content === NOTICE);
    const failingCarry: Partial<SessionOwnershipConversionDeps> = {
      carryOverConversations: async () => {
        throw new ConversationCarryOverError('nope');
      },
    };

    beforeEach(async () => {
      prepareSent = true;
      await seedWorktreeSession();
    });

    async function convertIgnoringFailure(overrides: Partial<SessionOwnershipConversionDeps> = {}) {
      return makeService(overrides)
        .convert(SID, CALLER)
        .catch((err: unknown) => err);
    }

    it('tells the agent after a failure between the pause and the commit, then ends the prepare', async () => {
      await convertIgnoringFailure(failingCarry);

      expect(notices()).toEqual([{ workerId: 'w-agent-1', content: NOTICE, owner: PREV, paused: true }]);
      expect(ended).toEqual([SID]);
    });

    it('tells the agent even when the failure comes before the recipient was read again', async () => {
      await convertIgnoringFailure({
        pauseSession: async (id) => {
          live.delete(id);
          await db.schema.alterTable('artifacts').renameTo('artifacts_elsewhere').execute();
          return { paused: true };
        },
      });

      expect(notices()).toHaveLength(1);
    });

    /** An embedded worker, which the recipient rule prefers, appears while the session is being paused. */
    const addWorkerDuringPause: Partial<SessionOwnershipConversionDeps> = {
      pauseSession: async (id) => {
        live.delete(id);
        const session = (await repo.findById(id))!;
        await repo.save({
          ...session,
          workers: [
            ...session.workers,
            buildPersistedEmbeddedAgentWorker({
              id: 'w-late',
              createdAt: '2026-01-01T00:00:09.000Z',
              sdkSessionId: null,
              deliverInitialPromptOnActivation: false,
            }),
          ],
        });
        return { paused: true };
      },
    };

    /** An embedded worker, which the recipient rule prefers, appears between the prepare and the conversion. */
    async function addWorkerAfterPrepare(): Promise<void> {
      await addWorkerDuringPause.pauseSession!(SID);
      live.add(SID);
    }

    it('tells the prepared worker, not one added before the conversion, after a failure before the commit', async () => {
      await addWorkerAfterPrepare();

      await convertIgnoringFailure(failingCarry);

      expect(notices().map((message) => message.workerId)).toEqual(['w-agent-1']);
    });

    it('tells the prepared worker, not one added before the conversion, after a rollback', async () => {
      await addWorkerAfterPrepare();
      resumeResults = ['null', 'ok'];

      expect(await convertIgnoringFailure()).toMatchObject({ outcome: 'rolled-back' });

      expect(notices().map((message) => message.workerId)).toEqual(['w-agent-1']);
    });

    it('tells nobody when the prepared worker, the only agent, was removed before the conversion', async () => {
      await repo.save({ ...(await repo.findById(SID))!, workers: [] });

      await convertIgnoringFailure({
        pauseSession: async (id) => {
          live.delete(id);
          await db.schema.alterTable('artifacts').renameTo('artifacts_elsewhere').execute();
          return { paused: true };
        },
      });

      expect(notices()).toEqual([]);
    });

    it('tells the worker named before the pause, not one added since, after a failure before the commit', async () => {
      await convertIgnoringFailure({ ...addWorkerDuringPause, ...failingCarry });

      expect(notices().map((message) => message.workerId)).toEqual(['w-agent-1']);
    });

    for (const [outcome, results] of [
      ['rolled-back', ['null', 'ok']],
      ['rolled-back-paused', ['null', 'null']],
    ] as const) {
      it(`tells the agent once after ${outcome}`, async () => {
        resumeResults = [...results];

        const result = await convertIgnoringFailure();

        expect(result).toMatchObject({ outcome });
        expect(notices()).toHaveLength(1);
        expect(ended).toEqual([SID]);
      });
    }

    for (const [path, overrides, results] of [
      ['a failure before the commit', failingCarry, ['ok']],
      ['a rollback', {}, ['null', 'ok']],
    ] as const) {
      it(`publishes no entry with the resume after ${path}, still tells its worker, and removes it`, async () => {
        const state = new ConversionPrepareState({
          countWakeups: () => 0,
          countProcesses: () => 0,
          broadcastSession: async () => {},
          findTerminalWorker: () => null,
          isEmbeddedWorkerServing: () => true,
        });
        state.begin(SID, 'w-agent-1');
        state.publish(SID);
        const attempts: Array<'ok' | 'null'> = [...results];
        /** The entry as the frame of each resume would carry it. */
        const published: unknown[] = [];

        await convertIgnoringFailure({
          ...overrides,
          preparedWorkerId: (id) => state.recipient(id),
          markPrepareEnding: (id) => state.markEnding(id),
          endPrepare: (id) => state.remove(id),
          resumeSession: async (id) => {
            published.push(state.read(id));
            if (attempts.shift() === 'null') return null;
            live.add(id);
            return { session: buildWorktreeSession({ id }) as Session };
          },
        });

        expect(published.at(-1)).toBeNull();
        expect(notices().map((message) => message.workerId)).toEqual(['w-agent-1']);
        expect(state.recipient(SID)).toBeNull();
      });
    }

    it('publishes no entry with the resume of a successful conversion', async () => {
      const marked: string[] = [];
      /** Which sessions were marked by the time each resume ran. */
      const atResume: string[][] = [];

      await convertIgnoringFailure({
        markPrepareEnding: (id) => marked.push(id),
        resumeSession: async (id) => {
          atResume.push([...marked]);
          live.add(id);
          return { session: buildWorktreeSession({ id }) as Session };
        },
      });

      expect(atResume).toEqual([[SID]]);
    });

    it('tells nothing for a refusal before the pause, and keeps the prepare', async () => {
      wakeups = [wakeup('wk-1')];

      const err = await convertIgnoringFailure();

      expect(err).toBeInstanceOf(ValidationError);
      expect(queued).toEqual([]);
      expect(ended).toEqual([]);
    });

    it('tells nothing when the session could not be paused, and keeps the prepare', async () => {
      const err = await convertIgnoringFailure({ pauseSession: async () => ({ paused: false }) });

      expect(err).toBeInstanceOf(SessionConversionConflictError);
      expect(queued).toEqual([]);
      expect(ended).toEqual([]);
    });

    it('tells nothing after rollback-failed', async () => {
      resumeResults = ['null'];

      const result = await convertIgnoringFailure({
        resumeSession: async () => {
          await db.updateTable('sessions').set({ created_by: OTHER }).where('id', '=', SID).execute();
          return null;
        },
      });

      expect(result).toMatchObject({ outcome: 'rollback-failed' });
      expect(notices()).toEqual([]);
      expect(ended).toEqual([SID]);
    });

    it('tells nothing when it is not known who owns the session', async () => {
      const err = await convertIgnoringFailure({
        carryOverConversations: async () => {
          await db.schema.alterTable('sessions').renameTo('sessions_elsewhere').execute();
          throw new ConversationCarryOverError('nope');
        },
      });

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect(queued).toEqual([]);
      expect(ended).toEqual([SID]);
    });

    it('tells nothing when the agent was never asked to prepare', async () => {
      prepareSent = false;

      await convertIgnoringFailure(failingCarry);

      expect(queued).toEqual([]);
    });

    it('ends the prepare after a successful conversion, and answers a session without it', async () => {
      const result = await makeService({
        resumeSession: async (id) => {
          live.add(id);
          const prepareForConversion = { startedAt: 'x', workerId: 'w-agent-1', wakeupCount: 0, runProcessCount: 0, ready: true };
          return { session: { ...(buildWorktreeSession({ id }) as Session), prepareForConversion } };
        },
      }).convert(SID, CALLER);

      expect(result).toMatchObject({ outcome: 'converted', session: { prepareForConversion: null } });
      expect(ended).toEqual([SID]);
      expect(notices()).toEqual([]);
    });
  });

  describe('what a prepare refuses', () => {
    it('answers the recipient, and does not refuse for wakeups or run_process', async () => {
      await seedWorktreeSession();
      wakeups = [wakeup('wk-1')];
      processCount = 3;

      expect(await makeService().checkPreparable(SID, CALLER)).toEqual({ recipientWorkerId: 'w-agent-1' });
    });

    it('answers no recipient for a session with no agent worker', async () => {
      await seedWorktreeSession({ workers: [buildPersistedGitDiffWorker({ id: 'w-diff' })] });

      expect(await makeService().checkPreparable(SID, CALLER)).toEqual({ recipientWorkerId: null });
    });

    const refusals: Array<[string, () => Promise<unknown>, number, string]> = [
      ['not multi-user', async () => { authMode = 'none'; await seedWorktreeSession(); }, 400, 'multi-user'],
      ['not the owner', () => seedWorktreeSession({ createdBy: OTHER }), 403, 'owner'],
      ['already shared', () => seedWorktreeSession({ createdBy: SHARED }), 409, 'shared'],
      ['a quick session', () => repo.save(buildPersistedQuickSession({ id: SID, createdBy: PREV })), 400, 'Quick'],
      ['no bound account', async () => { boundAccount = null; await seedWorktreeSession(); }, 400, 'no shared account'],
    ];
    for (const [name, arrange, status, text] of refusals) {
      it(`refuses when ${name}, as the conversion does`, async () => {
        await arrange();
        const caller = name === 'already shared' ? { id: SHARED, username: 'bot' } : CALLER;

        const prepared = await makeService().checkPreparable(SID, caller).catch((e) => e);
        const converted = await makeService().convert(SID, caller).catch((e) => e);

        expect(prepared).toMatchObject({ statusCode: status, message: converted.message });
        expect(prepared.message).toContain(text);
      });
    }

    it('refuses a conversation that cannot be carried over, as the conversion does', async () => {
      await seedWorktreeSession();
      const service = makeService({ findUncarriableReason: () => 'no conversation id to resume' });

      const prepared = await service.checkPreparable(SID, CALLER).catch((e) => e);
      const converted = await service.convert(SID, CALLER).catch((e) => e);

      expect(prepared).toBeInstanceOf(ConversationRefusedError);
      expect(prepared).toMatchObject({ statusCode: 400, message: converted.message });
    });

    it('authorizeOwner: 404 for no session, 403 for anyone but the owner, whatever else is wrong', async () => {
      authMode = 'none';
      await seedWorktreeSession();

      await expect(makeService().authorizeOwner('nope', CALLER)).rejects.toBeInstanceOf(NotFoundError);
      await expect(makeService().authorizeOwner(SID, { id: OTHER, username: 'o' })).rejects.toBeInstanceOf(ForbiddenError);
      expect((await makeService().authorizeOwner(SID, CALLER)).id).toBe(SID);
    });
  });

  describe('refuses outright while the session has any conditional wakeup', () => {
    it('throws a ValidationError naming the count and never pauses the session', async () => {
      await seedWorktreeSession();
      wakeups = [wakeup('wk-1'), wakeup('wk-2')];
      const before = await dump();

      const err = await makeService().convert(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toBe('This session has 2 conditional wakeup(s). Delete them before converting.');
      expect(calls).not.toContain('pause');
      expect(await dump()).toEqual(before);
      expect(wakeups.map((w) => w.id)).toEqual(['wk-1', 'wk-2']); // untouched
    });

    it('proceeds normally when there are no wakeups', async () => {
      await seedWorktreeSession();
      wakeups = [];

      const result = await makeService().convert(SID, CALLER);

      expect(result.outcome).toBe('converted');
    });
  });

  // ---------- wakeups ----------

  describe('conditional wakeups', () => {
    it('are cancelled after the commit and before the resume, and the response names the set actually cancelled', async () => {
      await seedWorktreeSession();
      await addArtifact('art-1', PREV, SID);
      const at: { owner?: string | null; wakeups?: number } = {};
      const service = makeService({
        // Created AFTER the precondition check (which runs before `pauseSession`
        // is ever called).
        pauseSession: async (id) => {
          calls.push('pause');
          live.delete(id);
          wakeups.push(wakeup('wk-before'));
          return { paused: true };
        },
        // Runs before the cancellation after the commit.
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
      // The response names what was actually cancelled, including the wakeup created in between.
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
      await injectFault('workers-update');
      const service = makeService({
        // Created AFTER the precondition check, same pattern as the test above.
        pauseSession: async (id) => {
          calls.push('pause');
          live.delete(id);
          wakeups.push(wakeup('wk-1'));
          return { paused: true };
        },
      });
      await service.convert(SID, CALLER).catch(() => {});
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
          return { added: true };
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
