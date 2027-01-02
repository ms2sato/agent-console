/**
 * A server start through `SessionManager.create`: the start-up pass, the orphan
 * cleanup after it, the auto-resume and a later resume.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import * as fsPromises from 'fs/promises';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { buildPersistedQuickSession, buildPersistedAgentWorker } from '../../__tests__/utils/build-test-data.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { closeDatabase, initializeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { rootLogger } from '../../lib/logger.js';
import type { FolderChecker } from '../../lib/folder-check.js';
import type { SessionRepository } from '../../repositories/index.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { SessionFolderUnavailableError } from '../../lib/errors.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SingleUserMode } from '../user-mode.js';
import { SessionManager } from '../session-manager.js';
import { SessionPauseResumeService } from '../session-pause-resume-service.js';

const CONFIG_DIR = '/test/config';
const FOLDER = '/test/folder';
const OUTPUT_FILE = new SessionDataPathResolver(`${CONFIG_DIR}/_quick`, CONFIG_DIR).getOutputFilePath('s1', 'w1');

const REAL_STAT = fsPromises.stat;

describe('SessionManager start', () => {
  const ptyFactory = createMockPtyFactory();
  const sessionRepository = () => new JsonSessionRepository(`${CONFIG_DIR}/sessions.json`);
  let jobQueue: JobQueue;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${CONFIG_DIR}/.keep`]: '', [OUTPUT_FILE]: 'history' });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    await initializeDatabase(':memory:');
    jobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    resetGitMocks();
    ptyFactory.reset();
    await sessionRepository().save(
      buildPersistedQuickSession({
        id: 's1',
        locationPath: FOLDER,
        serverPid: 12345,
        dataScope: 'quick',
        dataScopeSlug: null,
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: CLAUDE_CODE_AGENT_ID, pid: null })],
      }),
    );
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function startServer(
    options: { repository?: SessionRepository; checkFolder?: FolderChecker } = {},
  ): Promise<SessionManager> {
    return SessionManager.create({
      ...(options.checkFolder && { checkFolder: options.checkFolder }),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      sessionRepository: options.repository ?? sessionRepository(),
      jobQueue,
      agentManager: await AgentManager.create(new SqliteAgentRepository(getDatabase())),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => undefined,
        getWorktreeIndexNumber: async () => 0,
      },
    });
  }

  async function expectKeptAsPaused(manager: SessionManager): Promise<void> {
    const row = await sessionRepository().findById('s1');
    expect(row?.pausedAt).toBeDefined();
    expect(row?.serverPid).toBeNull();
    expect(manager.getSession('s1')).toBeUndefined();
    expect(ptyFactory.instances).toHaveLength(0);
    expect(await fsPromises.readFile(OUTPUT_FILE, 'utf-8')).toBe('history');
  }

  it('keeps a session with a missing folder as paused, and resumes it once the folder is back', async () => {
    const manager = await startServer();

    await expectKeptAsPaused(manager);
    await expect(manager.resumeSession('s1')).rejects.toThrow(SessionFolderUnavailableError);

    await fsPromises.mkdir(FOLDER, { recursive: true });
    const resumed = await manager.resumeSession('s1');

    expect(resumed?.session.id).toBe('s1');
    expect(ptyFactory.instances).toHaveLength(1);
  });

  for (const code of ['EACCES', 'EIO']) {
    it(`keeps a session whose folder check fails with ${code} as paused`, async () => {
      expect(fsPromises.stat).toBe(REAL_STAT);
      const spy = spyOn(fsPromises, 'stat').mockImplementation((async (...args: unknown[]) => {
        if (args[0] === FOLDER) throw Object.assign(new Error(code), { code });
        return (REAL_STAT as (...a: unknown[]) => unknown)(...args);
      }) as typeof fsPromises.stat);
      try {
        const manager = await startServer();

        await expectKeptAsPaused(manager);
      } finally {
        spy.mockRestore();
      }
      expect(fsPromises.stat).toBe(REAL_STAT);
    });
  }

  it('keeps a session whose owner server ends during the start as paused, with its output files', async () => {
    await fsPromises.mkdir(FOLDER, { recursive: true });
    mockProcess.markAlive(12345);
    const repository = sessionRepository();
    const realSave = repository.save.bind(repository);
    // The owner is alive for the start-up pass, which saves the row untouched, and gone after it.
    spyOn(repository, 'save').mockImplementation(async (session, executor) => {
      mockProcess.markDead(12345);
      await realSave(session, executor);
    });

    const manager = await startServer({ repository });

    await expectKeptAsPaused(manager);
    expect((await repository.findPaused()).map((s) => s.id)).toEqual(['s1']);
    expect(await jobQueue.getJobs()).toEqual([]);
  });

  describe('auto-resume log', () => {
    let infoSpy: Mock<typeof rootLogger.info>;
    let errorSpy: Mock<typeof rootLogger.error>;

    beforeEach(async () => {
      await fsPromises.mkdir(FOLDER, { recursive: true });
      infoSpy = spyOn(rootLogger, 'info');
      errorSpy = spyOn(rootLogger, 'error');
      // An earlier file's unrestored spy is returned as-is with its calls.
      infoSpy.mockClear();
      errorSpy.mockClear();
    });

    afterEach(() => {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    });

    const logged = (spy: Mock<typeof rootLogger.info>, message: string): unknown[] =>
      spy.mock.calls.filter((call) => call[1] === message).map((call) => call[0]);

    it('says a session was resumed when the resume returned it', async () => {
      const manager = await startServer();

      expect(manager.getSession('s1')).toBeDefined();
      expect(logged(infoSpy, 'Auto-resumed previously active session')).toEqual([{ sessionId: 's1' }]);
      expect(logged(errorSpy, 'Failed to auto-resume session')).toEqual([]);
      expect(logged(infoSpy, 'Auto-resume completed')).toEqual([{ resumed: 1, failed: 0 }]);
    });

    it('says the resume failed when it returned no session', async () => {
      const spy = spyOn(SessionPauseResumeService.prototype, 'resumeSession').mockResolvedValueOnce(null);
      try {
        await startServer();
      } finally {
        spy.mockRestore();
      }

      expect(logged(infoSpy, 'Auto-resumed previously active session')).toEqual([]);
      expect(logged(errorSpy, 'Failed to auto-resume session')).toEqual([{ sessionId: 's1', reason: 'no_session' }]);
      expect(logged(infoSpy, 'Auto-resume completed')).toEqual([{ resumed: 0, failed: 1 }]);
    });

    it('logs the code of a resume whose terminal cannot start', async () => {
      ptyFactory.spawn.mockImplementationOnce(() => {
        throw new Error('injected spawn failure');
      });

      const manager = await startServer();

      expect(manager.getSession('s1')).toBeUndefined();
      expect(logged(errorSpy, 'Failed to auto-resume session')).toEqual([
        { sessionId: 's1', code: 'session_start_failed', err: expect.any(Error) },
      ]);
      expect(logged(infoSpy, 'Auto-resume completed')).toEqual([{ resumed: 0, failed: 1 }]);
    });

    it('logs a fixed reason and the refusal sentence, without the error object, for a refused agent command', async () => {
      const agents = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
      const agent = await agents.registerAgent({
        name: 'refused-on-continue',
        commandTemplate: 'run {{prompt}}',
        continueTemplate: 'run {{extra:a\tb}}',
      });
      await sessionRepository().save(
        buildPersistedQuickSession({
          id: 's1',
          locationPath: FOLDER,
          serverPid: 12345,
          dataScope: 'quick',
          dataScopeSlug: null,
          workers: [buildPersistedAgentWorker({ id: 'w1', agentId: agent.id, pid: null })],
        }),
      );

      await startServer();

      expect(logged(errorSpy, 'Failed to auto-resume session')).toEqual([
        {
          sessionId: 's1',
          reason: 'agent_command_refused',
          refusal: 'The value of extra contains a control character and cannot be used in the agent command.',
        },
      ]);
      expect(logged(infoSpy, 'Auto-resume completed')).toEqual([{ resumed: 0, failed: 1 }]);
    });

    it('counts a resume that throws as failed', async () => {
      let checks = 0;
      // Visible for the start-up pass, gone when the resume checks it again.
      const checkFolder: FolderChecker = async () => ({ outcome: checks++ === 0 ? 'ok' : 'missing' });

      await startServer({ checkFolder });

      expect(logged(infoSpy, 'Auto-resumed previously active session')).toEqual([]);
      expect(logged(errorSpy, 'Failed to auto-resume session')).toEqual([
        { sessionId: 's1', code: 'session_folder_missing', err: expect.any(SessionFolderUnavailableError) },
      ]);
      expect(logged(infoSpy, 'Auto-resume completed')).toEqual([{ resumed: 0, failed: 1 }]);
    });
  });
});
