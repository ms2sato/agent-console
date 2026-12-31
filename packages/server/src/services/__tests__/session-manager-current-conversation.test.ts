/**
 * `SessionManager`: the bound around building the question, and the pauses of an
 * ownership conversion, which ask nothing.
 */
import {
  installCurrentConversationHarness,
  h,
  setup,
  setupPolled,
  typeInto,
  settled,
  agentWorker,
  savedId,
} from './current-conversation-harness.js';
import { describe, it, expect, spyOn } from 'bun:test';
import { getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import {
  SessionOwnershipConversionService,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import { ConversationCarryOverError } from '../conversation-carry-over.js';
import type { SessionManager } from '../session-manager.js';

describe('SessionManager: the current conversation', () => {
  installCurrentConversationHarness();

  describe('the time bound', () => {
    const never = () => new Promise<never>(() => {});

    it('covers the lookups that build the question: the pause completes and keeps the stored id', async () => {
      const { manager, sessionId, workerId, storedId } = await setup(undefined, undefined, 20);
      spyOn(manager, 'getWorkerRepositoryEnvVars').mockImplementation(never);
      const info = spyOn(rootLogger, 'info');
      try {
        expect((await manager.pauseSession(sessionId)).paused).toBe(true);

        const lines = info.mock.calls.map((call) => call[0] as object).filter((fields): boolean => 'reason' in fields);
        expect(lines).toEqual([{ sessionId, workerId, reason: 'unreadable' }]);
      } finally {
        info.mockRestore();
      }
      expect(h.asked).toHaveLength(0);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });
  });

  describe('the poll', () => {
    it('is started only after the server start has restored the sessions', async () => {
      let startedAtRestore: number | undefined;
      let started = 0;
      const findAll = h.sessionRepository.findAll.bind(h.sessionRepository);
      spyOn(h.sessionRepository, 'findAll').mockImplementation(async () => {
        const rows = await findAll();
        startedAtRestore ??= started;
        return rows;
      });

      await setup(undefined, undefined, undefined, {
        startCurrentConversationPoll: () => {
          started++;
          return () => {};
        },
      });

      expect(startedAtRestore).toBe(0);
      expect(started).toBe(1);
    });
  });

  describe('an agent that cannot be asked', () => {
    it('has nothing looked up for a pause, a restart or a tick', async () => {
      const { manager, sessionId, workerId, tick } = await setupPolled();
      const other = await h.agentManager.registerAgent({ name: 'other', commandTemplate: 'other {{prompt}}', continueTemplate: 'other -c' });
      await manager.restartAgentWorker(sessionId, workerId, 'fresh', other.id);
      await settled(manager, sessionId);
      h.asked.length = 0;
      const lookups = spyOn(manager, 'getWorkerRepositoryEnvVars');
      const ask = async () => {
        lookups.mockClear();
        const before = h.asked.length;
        await manager['adoptCurrentConversation'](manager['sessions'].get(sessionId)!, agentWorker(manager, sessionId, workerId), 'pause');
        return [h.asked.length - before, lookups.mock.calls.length];
      };

      expect(await ask()).toEqual([0, 0]);
      typeInto(manager, sessionId, workerId);
      await tick();
      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);
      await manager.pauseSession(sessionId);

      expect(h.asked).toHaveLength(0);
    });
  });

  describe('an ownership conversion', () => {
    async function convertible(overrides: (manager: SessionManager) => Partial<SessionOwnershipConversionDeps>) {
      const db = getDatabase();
      const ts = new Date().toISOString();
      for (const id of ['user-prev', 'user-shared']) {
        await db
          .insertInto('users')
          .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: ts, updated_at: ts })
          .execute();
      }
      await db.insertInto('shared_accounts').values({ user_id: 'user-shared', created_by: null }).execute();
      await db
        .insertInto('repositories')
        .values({ id: 'repo-1', name: 'test-repo', path: '/test/repo', shared_account_user_id: 'user-shared' })
        .execute();
const { manager, sessionId } = await setup(undefined, 'user-prev');

      const conversion = new SessionOwnershipConversionService({
        db,
        getAuthMode: () => 'multi-user',
        sharedAccountRegistry: {
          isSharedUserId: (id) => id === 'user-shared',
          getEntry: (id) => (id === 'user-shared' ? { username: 'shared-acct', resolvable: true } : undefined),
        },
        getBoundSharedAccountUserId: async () => 'user-shared',
        findSession: async () => ({
          id: sessionId,
          type: 'worktree',
          createdBy: 'user-prev',
          repositoryId: 'repo-1',
          locationPath: '/test/path',
        }),
        isSessionLive: (id) => manager.getSession(id) !== undefined,
        pauseSession: (id, options) => manager.pauseSession(id, undefined, options),
        resumeSession: (id) => manager.resumeSessionAsConversionContinuation(id),
        acquireLifecycleLock: (id) => manager.acquireSessionLifecycleLock(id),
        releaseLifecycleLock: (id) => manager.releaseSessionLifecycleLock(id),
        publishPausedSession: async () => {},
        resolveUsername: async () => 'previous-owner',
        carryOverConversations: async () => {
          throw new ConversationCarryOverError('nope');
        },
        resolveClaudeDirectories: async () => ({}),
        refuseUnresolvableConversations: async () => {},
        findUncarriableReason: () => null,
        getAgentPtyPid: () => null,
        readLiveConversations: async () => new Map(),
        confirmLiveConversations: async () => {},
        countLiveProcesses: () => 0,
        queueAgentMessage: () => ({ stored: Promise.resolve(), discard: async () => {} }),
        preparedWorkerId: () => null,
        endPrepare: () => {},
        markPrepareEnding: () => {},
        conditionalWakeups: { listWakeups: () => [], deleteWakeupsBySession: async () => 0 },
        bootstrapSafeDirectory: async () => ({ added: false }),
        removeSafeDirectory: async () => {},
        ...overrides(manager),
      });

      const pause = spyOn(manager, 'pauseSession');
      return { manager, sessionId, pause, convert: () => conversion.convert(sessionId, { id: 'user-prev', username: 'alice' }) };
    }

    it('asks nothing at its pause', async () => {
      const { pause, convert } = await convertible(() => ({}));

      await expect(convert()).rejects.toThrow('nope');

      expect(pause).toHaveBeenCalledTimes(1);
      expect(h.asked).toHaveLength(0);
    });

    it('asks nothing at the pause of its rollback either', async () => {
      let resumes = 0;
      const { pause, convert } = await convertible((manager) => ({
        carryOverConversations: async () => ({ sdkSessionIds: new Map(), remove: async () => {}, keep: async () => {} }),
        // The first resume starts the session and then reports that it did not, so the rollback pauses it.
        resumeSession: async (id) => {
          const resumed = await manager.resumeSessionAsConversionContinuation(id);
          return ++resumes === 1 ? null : resumed;
        },
      }));

      expect((await convert()).outcome).toBe('rolled-back');

      expect(pause).toHaveBeenCalledTimes(2);
      expect(h.asked).toHaveLength(0);
    });
  });
});
