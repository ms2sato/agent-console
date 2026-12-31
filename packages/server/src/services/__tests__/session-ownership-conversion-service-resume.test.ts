/**
 * Topic-split test for `SessionOwnershipConversionService` (Issue #2384): what the
 * RENDERED agent commands contain after a conversion.
 *
 * The conversion service runs against the real database, the resume goes through
 * the real `SessionPauseResumeService` and the real `WorkerManager` (mock PTY
 * provider), so the assertions read the command each PTY was actually given:
 *  - on the conversion's own resume, and
 *  - on an ordinary resume after the server stopped between the commit and the resume.
 * The carry-over itself is a stand-in here (`conversation-carry-over.test.ts` covers it with real files).
 * The sentinel/unit behaviour of a single activation is covered in `worker-manager.test.ts`.
 *
 * Needs memfs (the worker manager writes output files), so it is a separate file from
 * `session-ownership-conversion-service.test.ts`, which uses the real filesystem for artifacts.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import {
  buildPersistedAgentWorker,
  buildPersistedWorktreeSession,
  buildWorktreeSession,
} from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { WorkerManager } from '../worker-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { SessionPauseResumeService, type SessionPauseResumeDeps } from '../session-pause-resume-service.js';
import { SessionSaveGate } from '../session-save-gate.js';
import {
  SessionOwnershipConversionService,
  type SessionOwnershipConversionDeps,
} from '../session-ownership-conversion-service.js';
import { composeConversionCompleteMessage } from '../conversion-prompts.js';
import { ConversationCarryOverError } from '../conversation-carry-over.js';
import { SessionConverterService } from '../session-converter-service.js';
import { NULL_USERNAME_LOOKUP } from '../username-lookup.js';
import type { MessageService } from '../message-service.js';
import type { runAsUser } from '../privilege-elevation.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SessionConversionConflictError } from '../../lib/errors.js';
import type { InternalSession } from '../internal-types.js';
import type { Session } from '@agent-console/shared';
import type { HookCommandResult } from '@agent-console/shared';

const CONFIG_DIR = '/test/config';
const LOCATION = '/test/project';
const SID = 'session-1';
const PREV = 'user-prev';
const SHARED = 'user-shared';
const CARRIED_ID = 'carried-conversation';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

// MessageService is a class with private fields; the stub is typed as Partial<> so the provided
// method is checked against the real class, and bridged once here.
function asMessageService(stub: Partial<MessageService>): MessageService {
  return stub as MessageService;
}

describe('SessionOwnershipConversionService: rendered agent commands', () => {
  const ptyFactory = createMockPtyFactory(30000);
  let agentManager: AgentManager;
  let promptWrites: string[];
  let workerManager: WorkerManager;
  let minted: Array<{ sessionId: string; workerId: string; userId: string }>;
  let messages: Array<{ workerId: string; content: string }>;
  const originalAuthMode = process.env.AUTH_MODE;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${CONFIG_DIR}/.keep`]: '', [LOCATION]: null });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    await initializeDatabase(':memory:');
    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    ptyFactory.reset();
    promptWrites = [];
    minted = [];
    messages = [];
    // Independent of an ambient AUTH_MODE: only the token test opts into multi-user.
    process.env.AUTH_MODE = 'none';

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
    await new SqliteSessionRepository(db).save(
      buildPersistedWorktreeSession({
        id: SID,
        locationPath: LOCATION,
        repositoryId: 'repo-1',
        worktreeId: 'feature',
        createdBy: PREV,
        initialPrompt: 'original task',
        initialPromptDelivered: true,
        workers: [
          buildPersistedAgentWorker({
            id: 'w-agent-1',
            createdAt: '2026-01-01T00:00:01.000Z',
            agentId: CLAUDE_CODE_AGENT_ID,
            sdkSessionId: 'old-conversation-1',
            deliverInitialPromptOnActivation: true,
          }),
          buildPersistedAgentWorker({
            id: 'w-agent-2',
            createdAt: '2026-01-01T00:00:02.000Z',
            agentId: CLAUDE_CODE_AGENT_ID,
            sdkSessionId: 'old-conversation-2',
            deliverInitialPromptOnActivation: false,
          }),
        ],
      }),
    );
  });

  afterEach(async () => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
    await closeDatabase();
    cleanupMemfs();
  });

  /** A real worker manager whose prompt-file write goes through a recording fake (no subprocess). */
  function buildWorkerManager(): WorkerManager {
    const fake: typeof runAsUser = async (callOpts) => {
      if (callOpts.command.includes('cat >') && !callOpts.command.includes('mcp-tokens')) promptWrites.push(typeof callOpts.stdin === 'string' ? callOpts.stdin : new TextDecoder().decode(callOpts.stdin));
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
    };
    const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
    const mcpTokenRegistry = {
      mint: (args: { sessionId: string; workerId: string; userId: string }) => {
        minted.push(args);
        return `token-${args.workerId}`;
      },
      revokeByWorker: () => {},
      revoke: () => {},
    };
    workerManager = new WorkerManager(
      userMode,
      agentManager,
      new WorkerOutputFileManager(),
      mcpTokenRegistry,
      async () => ({ uid: 1000, homeDir: '/home/testuser' }),
      fake,
      undefined,
      undefined,
      undefined,
      async () => {}, // the elevated cwd check would otherwise run a real `test -d`
    );
    return workerManager;
  }

  /** The real resume service over the real repository and the real worker manager. */
  function buildResumeService(overrides: Partial<SessionPauseResumeDeps> = {}): SessionPauseResumeService {
    const sessions = new Map<string, InternalSession>();
    const sessionRepository = new SqliteSessionRepository(getDatabase());
    const workers = buildWorkerManager();
    const converter = new SessionConverterService({
      repositoryDisplayLookup: { getRepositoryDisplayInfo: () => undefined },
      sharedAccountLookup: { isSharedUserId: (id) => id === SHARED },
      usernameLookup: NULL_USERNAME_LOOKUP,
      toPublicWorker: (w) => workers.toPublicWorker(w),
      toPersistedWorker: (w) => workers.toPersistedWorker(w),
      getServerPid: () => 4242,
    });
    const deps: SessionPauseResumeDeps = {
      getSession: (id) => sessions.get(id),
      setSession: (id, session) => { sessions.set(id, session); },
      deleteSession: (id) => { sessions.delete(id); },
      sessionRepository,
      workerManager: workers,
      deactivateEmbeddedAgentWorker: async () => {},
      activateEmbeddedAgentWorker: async () => {},
      checkFolder: async () => ({ outcome: 'ok' }),
      isWorkerRestarting: () => false,
      getRepositoryEnvVars: async () => ({}),
      getPathResolverForSession: () => new SessionDataPathResolver(`${CONFIG_DIR}/_quick`, CONFIG_DIR),
      toPublicSession: (s) => converter.toPublicSession(s),
      toPersistedSessionWithServerPid: (s, serverPid) => converter.toPersistedSessionWithServerPid(s, serverPid),
      persistedToPublicSession: (p) => buildWorktreeSession({ id: p.id }) as Session,
      getWorkerActivityState: () => undefined,
      getSessionLifecycleCallbacks: () => undefined,
      getWebSocketCallbacks: () => null,
      notificationManager: null,
      messageService: asMessageService({ clearSession: mock(() => {}) }),
      userRepository: null,
      resolveSpawnUsername: async () => 'testuser',
      startBranchWatching: async () => {},
      stopBranchWatching: () => {},
      getPauseParticipants: () => [],
      isPausing: () => false,
      flushDeferredNotifications: async () => {},
      getServerPid: () => 4242,
      hasSessionHookCommand: () => false,
      runSessionHookCommand: async () => undefined,
      saveGate: new SessionSaveGate(),
      appendRestoreBoundaryMarker: async () => {},
      ...overrides,
    };
    return new SessionPauseResumeService(deps);
  }

  function buildConversionService(
    resume: () => Promise<{ session: Session } | null>,
    overrides: Partial<SessionOwnershipConversionDeps> = {},
  ): SessionOwnershipConversionService {
    const db = getDatabase();
    // Default in-process stand-in for the shared lifecycle lock (production:
    // `SessionManager.acquireSessionLifecycleLock` / `.releaseSessionLifecycleLock`).
    // The Issue #2390 race-reproduction test below overrides both to share the
    // REAL lock a `SessionPauseResumeService` instance owns, since the race
    // being reproduced is specifically about that shared lock.
    const lifecycleLocks = new Set<string>();
    return new SessionOwnershipConversionService({
      db,
      getAuthMode: () => 'multi-user',
      sharedAccountRegistry: {
        isSharedUserId: (id) => id === SHARED,
        getEntry: (id) => (id === SHARED ? { username: 'shared-acct', resolvable: true } : undefined),
      },
      getBoundSharedAccountUserId: async () => SHARED,
      findSession: async (id) => {
        const row = await db.selectFrom('sessions').where('id', '=', id).selectAll().executeTakeFirst();
        return row
          ? { id: row.id, type: row.type, createdBy: row.created_by ?? undefined, repositoryId: row.repository_id ?? undefined, locationPath: row.location_path }
          : null;
      },
      isSessionLive: () => false, // paused: nothing is live in memory
      pauseSession: async () => ({ paused: true }),
      resumeSession: resume,
      acquireLifecycleLock: (id) => {
        if (lifecycleLocks.has(id)) return false;
        lifecycleLocks.add(id);
        return true;
      },
      releaseLifecycleLock: (id) => {
        lifecycleLocks.delete(id);
      },
      publishPausedSession: async () => {},
      resolveUsername: async () => 'previous-owner',
      // The first worker's conversation was carried (a `/clear` moved it); the second had none.
      carryOverConversations: async () => ({
        sdkSessionIds: new Map([
          ['w-agent-1', CARRIED_ID],
          ['w-agent-2', FRESH_START_SDK_SESSION_ID],
        ]),
        remove: async () => {},
        keep: async () => {},
      }),
      resolveClaudeDirectories: async () => ({}),
      refuseUnresolvableConversations: async () => {},
      findUncarriableReason: () => null,
      getAgentPtyPid: () => null,
      readLiveConversations: async () => new Map(),
      confirmLiveConversations: async () => {},
      countLiveProcesses: () => 0,
      queueAgentMessage: (_sessionId, workerId, content) => {
        messages.push({ workerId, content });
        return { stored: Promise.resolve(), discard: async () => {} };
      },
      preparedWorkerId: () => null,
      endPrepare: () => {},
      markPrepareEnding: () => {},
      conditionalWakeups: { listWakeups: () => [], deleteWakeupsBySession: async () => 0 },
      bootstrapSafeDirectory: async () => ({ added: false }),
      removeSafeDirectory: async () => {},
      ...overrides,
    });
  }

  function renderedCommands(): string[] {
    return ptyFactory.instances.map((pty) => {
      const command = pty.writtenData.find((d) => d.endsWith('\r'));
      expect(command).toBeDefined();
      return command!;
    });
  }

  /**
   * The carried worker resumes exactly the carried id; the worker with no
   * conversation gets a NEW id. Neither renders a bare `-c`, the sentinel or an
   * old id, and no prompt is baked into either command.
   */
  function expectCarriedConversationCommands(commands: string[]) {
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).not.toContain('reserved:');
      expect(command).not.toMatch(/\s'?-c'?(\s|$)/);
      expect(command).not.toContain('old-conversation');
      expect(command).not.toContain('$(cat');
    }
    expect(commands.filter((c) => c.includes(`--resume '${CARRIED_ID}'`))).toHaveLength(1);
    const fresh = commands.filter((c) => c.includes('--session-id'));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).not.toContain('--resume');
    expect(fresh[0]!.match(/--session-id '([^']+)'/)![1]).toMatch(UUID_RE);
    expect(promptWrites).toEqual([]);
  }

  it("the conversion's own resume resumes the carried conversation, and the completion message is not part of the command", async () => {
    const resumeService = buildResumeService();
    const service = buildConversionService(() => resumeService.resumeSession(SID, false));

    const result = await service.convert(SID, { id: PREV, username: 'alice' });

    expect(result.outcome).toBe('converted');
    expectCarriedConversationCommands(renderedCommands());
    expect(messages).toEqual([{ workerId: 'w-agent-1', content: composeConversionCompleteMessage('shared-acct') }]);
    expect(renderedCommands().some((c) => c.includes('conversion is complete'))).toBe(false);
  });

  it('an ordinary resume after a stop between the commit and the resume resumes the same conversation', async () => {
    // The server "dies" inside the conversion's resume: the commit is done, nothing else is.
    let resumeReached!: () => void;
    let failBarrier!: (err: unknown) => void;
    const reached = new Promise<void>((resolve, reject) => { resumeReached = resolve; failBarrier = reject; });
    let releaseResume!: () => void;
    const pendingResume = new Promise<null>((resolve) => { releaseResume = () => resolve(null); });
    const service = buildConversionService(() => {
      resumeReached();
      return pendingResume;
    });
    // Keep the conversion promise: an early rejection must reach the barrier wait, not vanish.
    const conversion = service.convert(SID, { id: PREV, username: 'alice' });
    conversion.catch(failBarrier);

    try {
      await reached;

      // What the database holds now is what a restarted server finds.
      const row = await getDatabase().selectFrom('sessions').where('id', '=', SID).selectAll().executeTakeFirstOrThrow();
      expect(row.created_by).toBe(SHARED);
      const workers = await getDatabase().selectFrom('workers').where('session_id', '=', SID).select(['id', 'sdk_session_id']).orderBy('id').execute();
      expect(workers.map((w) => w.sdk_session_id)).toEqual([CARRIED_ID, FRESH_START_SDK_SESSION_ID]);
      expect(ptyFactory.instances).toHaveLength(0);

      // Ordinary resume, by a brand-new resume service and worker manager.
      const resumed = await buildResumeService().resumeSession(SID, false);

      expect(resumed).not.toBeNull();
      expectCarriedConversationCommands(renderedCommands());
    } finally {
      releaseResume();
      // The conversion now finishes (its resume reported failure, so it rolls back); settle it.
      await conversion.catch(() => {});
    }
  });

  it('after a failed conversion the lifecycle lock is free: an ordinary resume succeeds as the previous owner', async () => {
    const resumeService = buildResumeService();
    const service = buildConversionService(() => resumeService.resumeSession(SID, false), {
      // The REAL lock the ordinary resume checks.
      acquireLifecycleLock: (id) => resumeService.acquireLifecycleLock(id, 'conversion'),
      releaseLifecycleLock: (id) => resumeService.releaseLifecycleLock(id),
      carryOverConversations: async () => {
        throw new ConversationCarryOverError('nope');
      },
    });

    await expect(service.convert(SID, { id: PREV, username: 'alice' })).rejects.toThrow('nope');

    expect(await resumeService.resumeSession(SID, false)).not.toBeNull();
    const row = await getDatabase().selectFrom('sessions').where('id', '=', SID).select('created_by').executeTakeFirstOrThrow();
    expect(row.created_by).toBe(PREV);
  });

  it('an ordinary resume of a session owned by the shared account mints each agent worker\'s MCP token for that owner', async () => {
    process.env.AUTH_MODE = 'multi-user';
    await getDatabase().updateTable('sessions').set({ created_by: SHARED }).where('id', '=', SID).execute();

    const resumed = await buildResumeService().resumeSession(SID, false);

    expect(resumed).not.toBeNull();
    expect(minted.map((m) => ({ ...m })).sort((a, b) => a.workerId.localeCompare(b.workerId))).toEqual([
      { sessionId: SID, workerId: 'w-agent-1', userId: SHARED },
      { sessionId: SID, workerId: 'w-agent-2', userId: SHARED },
    ]);
  });

  it(
    '[Issue #2390] an ordinary resume held in its resume hook cannot be overtaken by a concurrent conversion ' +
      'that reports converted while workers run as the previous owner',
    async () => {
      // 1. Hold the ordinary resume inside its resume hook, BEFORE setSession() is
      //    called: the session is not yet live in memory, and the DB row is still
      //    owned by PREV.
      let hookReached!: () => void;
      const hookGate = new Promise<void>((resolve) => { hookReached = resolve; });
      let releaseHook!: () => void;
      const hookRelease = new Promise<HookCommandResult | undefined>((resolve) => {
        releaseHook = () => resolve(undefined);
      });
      const spawnedAsCreatedBy: Array<string | undefined> = [];
      const resumeService = buildResumeService({
        hasSessionHookCommand: () => true,
        runSessionHookCommand: async () => {
          hookReached();
          return await hookRelease;
        },
        resolveSpawnUsername: async (createdBy) => {
          spawnedAsCreatedBy.push(createdBy);
          return 'testuser';
        },
      });
      const resumePromise = resumeService.resumeSession(SID, true);
      await hookGate;

      // 2. Start the conversion. Its own step-6 resume call is the SAME guarded
      //    `resumeSession` the ordinary external resume uses -- this is the exact
      //    production wiring the race exploits before the #2390 fix (the fixed
      //    wiring instead bypasses this guard via `resumeAsLifecycleLockHolder`,
      //    but that call site is unreachable once the fix's up-front lock check
      //    rejects the conversion before `run()` is ever entered -- see below).
      let convResumeReached!: () => void;
      const convResumeReachedGate = new Promise<void>((resolve) => { convResumeReached = resolve; });
      let releaseConvResume!: () => void;
      const convResumeRelease = new Promise<void>((resolve) => { releaseConvResume = resolve; });
      const service = buildConversionService(
        async () => {
          convResumeReached();
          await convResumeRelease;
          return resumeService.resumeSession(SID, true);
        },
        {
          // Share the REAL lock `resumeService` owns, matching production's
          // `SessionManager.acquireSessionLifecycleLock` / `.releaseSessionLifecycleLock`
          // wiring (`app-context.ts`): the race under test is specifically about
          // the two paths sharing ONE lock instance.
          acquireLifecycleLock: (id) => resumeService.acquireLifecycleLock(id, 'conversion'),
          releaseLifecycleLock: (id) => resumeService.releaseLifecycleLock(id),
        },
      );

      const convertPromise = service.convert(SID, { id: PREV, username: 'alice' });
      convertPromise.then(() => {}, () => {}); // never let this race entry become an unhandled rejection

      const raceOutcome = await Promise.race([
        convertPromise.then(() => 'resolved' as const, () => 'rejected' as const),
        convResumeReachedGate.then(() => 'reached-own-resume' as const),
      ]);

      if (raceOutcome === 'reached-own-resume') {
        // BUG REPRODUCED (expected on main without the #2390 fix): the conversion
        // committed and reached its own resume call before the ordinary resume
        // released its hook. Let the ordinary resume finish first (as the previous
        // owner, since its in-memory InternalSession was built before the commit),
        // then let the conversion's own resume observe that already-live session
        // and mistake it for its own successful resume.
        releaseHook();
        const resumed = await resumePromise;
        expect(resumed).not.toBeNull();
        // The ordinary resume activated its workers using the identity captured
        // BEFORE the conversion's commit -- the previous owner, not the shared
        // account the row now (incorrectly, from the ordinary resume's PoV) holds.
        // (Called once for the resume hook and once for the PTY activation.)
        expect(spawnedAsCreatedBy.length).toBeGreaterThan(0);
        expect(spawnedAsCreatedBy.every((c) => c === PREV)).toBe(true);

        releaseConvResume();
        const convertResult = await convertPromise;
        expect(convertResult.outcome).toBe('converted');
        throw new Error(
          'BUG REPRODUCED (expected on main without the #2390 fix): the conversion reported `converted` ' +
            'while the resumed session is still owned by the previous owner, with its workers running as ' +
            'that previous owner. This branch must never be reached once the shared lifecycle lock is implemented.',
        );
      }

      // Fixed behaviour: the conversion is rejected immediately (no wait), before
      // it ever reaches its own resume call -- `convResumeReachedGate` never wins
      // the race.
      expect(raceOutcome).toBe('rejected');
      await expect(convertPromise).rejects.toBeInstanceOf(SessionConversionConflictError);

      // The rejected conversion committed nothing: the row is still owned by PREV.
      const row = await getDatabase()
        .selectFrom('sessions')
        .where('id', '=', SID)
        .select('created_by')
        .executeTakeFirstOrThrow();
      expect(row.created_by).toBe(PREV);

      // The ordinary resume, undisturbed, completes normally as the previous owner.
      releaseHook();
      const resumed = await resumePromise;
      expect(resumed).not.toBeNull();
      expect(spawnedAsCreatedBy.length).toBeGreaterThan(0);
      expect(spawnedAsCreatedBy.every((c) => c === PREV)).toBe(true);
    },
  );
});
