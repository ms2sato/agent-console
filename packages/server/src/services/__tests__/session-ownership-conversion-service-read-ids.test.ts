/**
 * A conversion that fails after its pause: which conversation each worker's row
 * names when the previous owner's session is resumed.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { buildPersistedAgentWorker, buildPersistedWorktreeSession, buildWorktreeSession } from '../../__tests__/utils/build-test-data.js';
import { rootLogger } from '../../lib/logger.js';
import {
  SessionOwnershipConversionService,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import { ConversationCarryOverError } from '../conversation-carry-over.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';

const SID = 'session-1';
const PREV = 'user-prev';
const SHARED = 'user-shared';
const WRITE_WARNING = 'Could not record which conversation the previous owner was in';

describe('SessionOwnershipConversionService: the conversation read, when the conversion fails', () => {
  /** What each running CLI says, by worker. */
  let read: Record<string, string>;
  /** The stored ids as the resume finds them; null while nothing was resumed. */
  let idsAtResume: Record<string, string | null> | null;

  beforeEach(async () => {
    await closeDatabase();
    await initializeDatabase(':memory:');
    const db = getDatabase();
    read = { w1: 'read-1' };
    idsAtResume = null;
    const ts = new Date().toISOString();
    for (const id of [PREV, SHARED]) {
      await db
        .insertInto('users')
        .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: ts, updated_at: ts })
        .execute();
    }
    await db.insertInto('shared_accounts').values({ user_id: SHARED, created_by: null }).execute();
    await db
      .insertInto('repositories')
      .values({ id: 'repo-1', name: 'repo-1', path: '/repo-1', shared_account_user_id: SHARED })
      .execute();
  });

  afterEach(async () => {
    await closeDatabase();
  });

  async function store(ids: Record<string, string>) {
    await new SqliteSessionRepository(getDatabase()).save(
      buildPersistedWorktreeSession({
        id: SID,
        locationPath: '/test/project',
        repositoryId: 'repo-1',
        worktreeId: 'feature',
        createdBy: PREV,
        workers: Object.entries(ids).map(([id, sdkSessionId], index) =>
          buildPersistedAgentWorker({ id, sdkSessionId, createdAt: `2026-01-01T00:00:0${index}.000Z` }),
        ),
      }),
    );
  }

  async function storedIds() {
    const rows = await getDatabase().selectFrom('workers').select(['id', 'sdk_session_id']).orderBy('id').execute();
    return Object.fromEntries(rows.map((row) => [row.id, row.sdk_session_id]));
  }

  const setId = (workerId: string, id: string) =>
    getDatabase().updateTable('workers').set({ sdk_session_id: id }).where('id', '=', workerId).execute();

  function service(overrides: Partial<SessionOwnershipConversionDeps> = {}) {
    let live = true;
    return new SessionOwnershipConversionService({
      db: getDatabase(),
      getAuthMode: () => 'multi-user',
      sharedAccountRegistry: {
        isSharedUserId: (id) => id === SHARED,
        getEntry: (id) => (id === SHARED ? { username: 'shared-acct', resolvable: true } : undefined),
      },
      getBoundSharedAccountUserId: async () => SHARED,
      findSession: async () => ({ id: SID, type: 'worktree', createdBy: PREV, repositoryId: 'repo-1', locationPath: '/test/project' }),
      isSessionLive: () => live,
      pauseSession: async () => {
        live = false;
        return { paused: true };
      },
      resumeSession: async () => {
        idsAtResume = await storedIds();
        return null;
      },
      acquireLifecycleLock: () => true,
      releaseLifecycleLock: () => {},
      publishPausedSession: async () => {},
      resolveUsername: async () => 'previous-owner',
      carryOverConversations: async () => {
        throw new ConversationCarryOverError('nope');
      },
      resolveClaudeDirectories: async () => ({}),
      refuseUnresolvableConversations: async () => {},
      findUncarriableReason: () => null,
      getAgentPtyPid: () => 100,
      readLiveConversations: async () =>
        new Map(Object.entries(read).map(([id, sessionId]) => [id, { sessionId, process: '100:1' }])),
      confirmLiveConversations: async () => {},
      countLiveProcesses: () => 0,
      queueAgentMessage: () => ({ stored: Promise.resolve(), discard: async () => {} }),
      preparedWorkerId: () => null,
      endPrepare: () => {},
      markPrepareEnding: () => {},
      conditionalWakeups: { listWakeups: () => [], deleteWakeupsBySession: async () => 0 },
      bootstrapSafeDirectory: async () => ({ added: false }),
      removeSafeDirectory: async () => {},
      ...overrides,
    });
  }

  const convert = (conversion: SessionOwnershipConversionService) =>
    conversion.convert(SID, { id: PREV, username: 'alice' });

  type Failing = 'the snapshot read' | 'a worker was added' | 'the carry';

  async function failingAt(point: Failing, overrides: Partial<SessionOwnershipConversionDeps> = {}) {
    let paused = false;
    let snapshotReadFailed = false;
    const conversion = service({
      ...overrides,
      ...(point === 'a worker was added'
        ? {
            isSessionLive: () => !paused,
            pauseSession: async () => {
              paused = true;
              await getDatabase()
                .insertInto('workers')
                .values((eb) => ({
                  id: 'w-added',
                  session_id: SID,
                  type: 'agent',
                  name: 'Added',
                  created_at: eb.val('2026-01-02T00:00:00.000Z'),
                  updated_at: eb.val('2026-01-02T00:00:00.000Z'),
                  agent_id: 'claude-code-builtin',
                }))
                .execute();
              return { paused: true };
            },
          }
        : {}),
      ...(point === 'the snapshot read'
        ? {
            isSessionLive: () => !paused,
            pauseSession: async () => {
              paused = true;
              // The first query after the pause is the snapshot's.
              spyOn(getDatabase(), 'selectFrom').mockImplementationOnce(() => {
                snapshotReadFailed = true;
                throw new Error('snapshot failed');
              });
              return { paused: true };
            },
          }
        : {}),
    });
    await expect(convert(conversion)).rejects.toThrow();
    expect(snapshotReadFailed).toBe(point === 'the snapshot read');
  }

  it.each(['the snapshot read', 'a worker was added', 'the carry'] as const)(
    'stores the id it read, before the resume, when %s fails',
    async (point) => {
      await store({ w1: 'stored-1' });

      await failingAt(point);

      expect(idsAtResume?.w1).toBe('read-1');
    },
  );

  it('stores the carried id rather than the one read, when a later step fails', async () => {
    await store({ w1: 'stored-1' });

    await failingAt('the carry', {
      carryOverConversations: async () => ({
        sdkSessionIds: new Map([['w1', 'carried-1']]),
        remove: async () => {},
        keep: async () => {},
      }),
      bootstrapSafeDirectory: async () => {
        throw new Error('safe.directory failed');
      },
    });

    expect(idsAtResume).toEqual({ w1: 'carried-1' });
  });

  it.each([
    ['the id it read', { w1: 'read-1' }, 'read-1'],
    ['the stored id when it read nothing', {}, 'stored-1'],
  ] as Array<[string, Record<string, string>, string]>)(
    'stores %s for a worker the carry would have started afresh',
    async (_what, records, expected) => {
      await store({ w1: 'stored-1' });
      read = records;

      await failingAt('the carry', {
        carryOverConversations: async () => ({
          sdkSessionIds: new Map([['w1', FRESH_START_SDK_SESSION_ID]]),
          remove: async () => {},
          keep: async () => {},
        }),
        bootstrapSafeDirectory: async () => {
          throw new Error('safe.directory failed');
        },
      });

      expect(idsAtResume).toEqual({ w1: expected });
    },
  );

  it('keeps the stored id of a worker it read nothing for', async () => {
    await store({ w1: 'stored-1', w2: 'stored-2' });

    await failingAt('the carry');

    expect(idsAtResume).toMatchObject({ w1: 'read-1', w2: 'stored-2' });
  });

  it('never writes what it read over the fresh-start marker', async () => {
    await store({ w1: FRESH_START_SDK_SESSION_ID, w2: 'stored-2' });
    read = { w1: 'read-1', w2: 'read-2' };

    await failingAt('the carry');

    expect(idsAtResume).toMatchObject({ w1: FRESH_START_SDK_SESSION_ID, w2: 'read-2' });
  });

  it('leaves a row that changed meanwhile', async () => {
    await store({ w1: 'stored-1', w2: 'stored-2' });
    read = { w1: 'read-1', w2: 'read-2' };

    await failingAt('the carry', {
      carryOverConversations: async () => {
        await setId('w1', 'changed-meanwhile');
        throw new ConversationCarryOverError('nope');
      },
    });

    expect(idsAtResume).toMatchObject({ w1: 'changed-meanwhile', w2: 'read-2' });
  });

  it('stores ids that two workers swapped', async () => {
    await store({ w1: 'a', w2: 'b' });
    read = { w1: 'b', w2: 'a' };

    await failingAt('the carry');

    expect(idsAtResume).toMatchObject({ w1: 'b', w2: 'a' });
  });

  it('converts workers that swapped ids, giving the carry what it read', async () => {
    await store({ w1: 'a', w2: 'b' });
    read = { w1: 'b', w2: 'a' };
    let given: Array<[string, string | null, string | undefined]> = [];

    const result = await convert(
      service({
        carryOverConversations: async (input) => {
          given = input.workers.map((w) => [w.id, w.sdkSessionId, w.liveSessionId]);
          return { sdkSessionIds: new Map(Object.entries(read)), remove: async () => {}, keep: async () => {} };
        },
        resumeSession: async () => ({ session: buildWorktreeSession({ id: SID }) }),
      }),
    );

    expect(result.outcome).toBe('converted');
    expect(given).toEqual([['w1', 'a', 'b'], ['w2', 'b', 'a']]);
    expect(await storedIds()).toEqual({ w1: 'b', w2: 'a' });
  });

  it('still resumes, with one warning, when the write fails', async () => {
    await store({ w1: 'stored-1' });
    const warn = spyOn(rootLogger, 'warn');
    const transaction = spyOn(getDatabase(), 'transaction').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      await failingAt('the carry');

      expect(warn.mock.calls.filter((call) => call[1] === WRITE_WARNING)).toHaveLength(1);
    } finally {
      transaction.mockRestore();
      warn.mockRestore();
    }
    expect(idsAtResume).toEqual({ w1: 'stored-1' });
  });

  it.each([
    ['reports that nothing was paused', async () => ({ paused: false })],
    [
      'throws',
      async () => {
        throw new Error('save failed');
      },
    ],
  ])('writes nothing when the pause %s', async (_what, pauseSession) => {
    await store({ w1: 'stored-1' });

    await expect(convert(service({ pauseSession }))).rejects.toThrow();

    expect(await storedIds()).toEqual({ w1: 'stored-1' });
  });
});
