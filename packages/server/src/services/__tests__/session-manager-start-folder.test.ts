/**
 * A server start over a session whose folder is not visible, through
 * `SessionManager.create` with the default folder check: the start-up pass, the
 * orphan cleanup after it, the auto-resume and a later resume.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fsPromises from 'fs/promises';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { buildPersistedQuickSession, buildPersistedAgentWorker } from '../../__tests__/utils/build-test-data.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { closeDatabase, initializeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { SessionFolderUnavailableError } from '../../lib/errors.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SingleUserMode } from '../user-mode.js';
import { SessionManager } from '../session-manager.js';

const CONFIG_DIR = '/test/config';
const FOLDER = '/test/folder';
const OUTPUT_FILE = new SessionDataPathResolver(`${CONFIG_DIR}/_quick`, CONFIG_DIR).getOutputFilePath('s1', 'w1');

const REAL_STAT = fsPromises.stat;

describe('SessionManager start with a folder that is not visible', () => {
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

  async function startServer(): Promise<SessionManager> {
    return SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      sessionRepository: sessionRepository(),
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
});
