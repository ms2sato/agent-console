/**
 * Topic-split test for `SessionOwnershipConversionService` (Issue #2384): what the
 * RENDERED agent commands contain after a conversion.
 *
 * The conversion service runs against the real database, the resume goes through
 * the real `SessionPauseResumeService` and the real `WorkerManager` (mock PTY
 * provider), so the assertions read the command each PTY was actually given:
 *  - on the conversion's own resume, and
 *  - on an ordinary resume after the server stopped between the commit and the resume.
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
import { SessionOwnershipConversionService } from '../session-ownership-conversion-service.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import type { InternalSession } from '../internal-types.js';
import type { Session } from '@agent-console/shared';

const CONFIG_DIR = '/test/config';
const LOCATION = '/test/project';
const SID = 'session-1';
const PREV = 'user-prev';
const SHARED = 'user-shared';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

describe('SessionOwnershipConversionService: rendered agent commands', () => {
  const ptyFactory = createMockPtyFactory(30000);
  let agentManager: AgentManager;
  let promptWrites: string[];

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${CONFIG_DIR}/.keep`]: '', [LOCATION]: null });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    await initializeDatabase(':memory:');
    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    ptyFactory.reset();
    promptWrites = [];

    const ts = new Date().toISOString();
    for (const id of [PREV, SHARED]) {
      await db
        .insertInto('users')
        .values({ id, os_uid: null, username: id, home_dir: `/home/${id}`, created_at: ts, updated_at: ts })
        .execute();
    }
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
    await closeDatabase();
    cleanupMemfs();
  });

  /** A real worker manager whose prompt-file write goes through a recording fake (no subprocess). */
  function buildWorkerManager(): WorkerManager {
    const fake = (async (callOpts: { command: string; stdin?: string }) => {
      if (callOpts.command.includes('cat >')) promptWrites.push(callOpts.stdin ?? '');
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
    }) as unknown as typeof import('../privilege-elevation.js').runAsUser;
    const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
    return new WorkerManager(userMode, agentManager, new WorkerOutputFileManager(), undefined, undefined, fake);
  }

  /** The real resume service over the real repository and the real worker manager. */
  function buildResumeService(): SessionPauseResumeService {
    const sessions = new Map<string, InternalSession>();
    const sessionRepository = new SqliteSessionRepository(getDatabase());
    const deps: SessionPauseResumeDeps = {
      getSession: (id) => sessions.get(id),
      setSession: (id, session) => { sessions.set(id, session); },
      deleteSession: (id) => { sessions.delete(id); },
      sessionRepository,
      workerManager: buildWorkerManager(),
      deactivateEmbeddedAgentWorker: async () => {},
      activateEmbeddedAgentWorker: async () => {},
      pathExists: async () => true,
      getRepositoryEnvVars: async () => ({}),
      getPathResolverForSession: () => new SessionDataPathResolver(`${CONFIG_DIR}/_quick`, CONFIG_DIR),
      toPublicSession: (s) => buildWorktreeSession({ id: s.id }) as Session,
      toPersistedSessionWithServerPid: (s, serverPid) => buildPersistedWorktreeSession({ id: s.id, locationPath: s.locationPath, serverPid, workers: [] }),
      persistedToPublicSession: (p) => buildWorktreeSession({ id: p.id }) as Session,
      getWorkerActivityState: () => undefined,
      getSessionLifecycleCallbacks: () => undefined,
      getWebSocketCallbacks: () => null,
      notificationManager: null,
      messageService: { clearSession: mock(() => {}) } as unknown as SessionPauseResumeDeps['messageService'],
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
      appendRestoreBoundaryMarker: async () => {},
    };
    return new SessionPauseResumeService(deps);
  }

  function buildConversionService(resume: () => Promise<{ session: Session } | null>): SessionOwnershipConversionService {
    const db = getDatabase();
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
      readMemo: async () => 'memo for the new account',
      conditionalWakeups: { listWakeups: () => [], deleteWakeupsBySession: () => 0 },
      bootstrapSafeDirectory: async () => {},
    });
  }

  function renderedCommands(): string[] {
    return ptyFactory.instances.map((pty) => {
      const command = pty.writtenData.find((d) => d.endsWith('\r'));
      expect(command).toBeDefined();
      return command!;
    });
  }

  /** Both workers render a command with a NEW id: no `-c`, no `--resume`, no sentinel. */
  function expectFreshConversationCommands(commands: string[]) {
    expect(commands).toHaveLength(2);
    const ids = commands.map((command) => {
      expect(command).not.toContain(FRESH_START_SDK_SESSION_ID);
      expect(command).not.toContain('reserved:');
      expect(command).not.toMatch(/\s'?-c'?(\s|$)/);
      expect(command).not.toContain('--resume');
      expect(command).not.toContain('old-conversation');
      const match = command.match(/--session-id '([^']+)'/);
      expect(match).not.toBeNull();
      expect(match![1]).toMatch(UUID_RE);
      return match![1];
    });
    expect(new Set(ids).size).toBe(2);
  }

  it("the conversion's own resume renders a new session id for both terminal agent workers, and the handoff reaches exactly one", async () => {
    const resumeService = buildResumeService();
    const service = buildConversionService(() => resumeService.resumeSession(SID, false));

    const result = await service.convert(SID, { id: PREV, username: 'alice' });

    expect(result.outcome).toBe('converted');
    expectFreshConversationCommands(renderedCommands());
    // Exactly one of the two commands carries the prompt, and it is the handoff.
    expect(promptWrites).toHaveLength(1);
    expect(promptWrites[0]).toContain('converted from a personal session');
    expect(promptWrites[0]).toContain('memo for the new account');
    expect(promptWrites[0]).not.toContain('original task');
    expect(renderedCommands().filter((c) => c.includes('$(cat'))).toHaveLength(1);
  });

  it('an ordinary resume after a stop between the commit and the resume produces the same fresh start and handoff', async () => {
    // The server "dies" inside the conversion's resume: the commit is done, nothing else is.
    let resumeReached!: () => void;
    const reached = new Promise<void>((resolve) => { resumeReached = resolve; });
    const service = buildConversionService(() => {
      resumeReached();
      return new Promise<never>(() => {}); // never settles
    });
    void service.convert(SID, { id: PREV, username: 'alice' });
    await reached;

    // What the database holds now is what a restarted server finds.
    const row = await getDatabase().selectFrom('sessions').where('id', '=', SID).selectAll().executeTakeFirstOrThrow();
    expect(row.created_by).toBe(SHARED);
    const workers = await getDatabase().selectFrom('workers').where('session_id', '=', SID).select(['id', 'sdk_session_id']).execute();
    expect(workers.map((w) => w.sdk_session_id)).toEqual([FRESH_START_SDK_SESSION_ID, FRESH_START_SDK_SESSION_ID]);
    expect(ptyFactory.instances).toHaveLength(0);

    // Ordinary resume, by a brand-new resume service and worker manager.
    const resumed = await buildResumeService().resumeSession(SID, false);

    expect(resumed).not.toBeNull();
    expectFreshConversationCommands(renderedCommands());
    expect(promptWrites).toHaveLength(1);
    expect(promptWrites[0]).toContain('converted from a personal session');
    expect(renderedCommands().filter((c) => c.includes('$(cat'))).toHaveLength(1);
  });
});
