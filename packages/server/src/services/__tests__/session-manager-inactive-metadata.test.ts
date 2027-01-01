/**
 * Topic-split test for `SessionManager`: the title edit and the branch sync of a
 * session that is not in memory, racing a resume or a deletion of it. Uses the
 * SQLite session repository, because what is left in the row is the thing under
 * test. The same two writes on a paused session with no race
 * are pinned in `session-manager-pause-saves.test.ts`.
 *
 * On unmodified main (66fdf1f1) these failed:
 * - "leaves a session resumed between the read and the write of a title edit intact";
 * - "leaves a session resumed between the read and the write of a branch sync intact";
 * - "does not bring back a session deleted between the read and the write of a title edit";
 * - "does not bring back a session deleted between the read and the write of a branch sync";
 * - "keeps a title edit made across a resume through the next save from memory";
 * - "keeps a branch sync made across a resume through the next save from memory";
 * - "answers success for a title edit that finds the resumed session pausing again";
 * - "answers success for a branch sync that finds the resumed session pausing again";
 * - "updates the git-diff worker once for a branch sync made across a resume".
 *
 * With the one-column write but without applying the edit to a session found in
 * memory afterwards, these failed: both "keeps a ... through the next save from
 * memory", both "answers success for a ... pausing again", and "updates the
 * git-diff worker once ...".
 *
 * Reach of the later assertions, measured on their own:
 * - applying the edit to memory twice fails both "keeps a ..." tests on the
 *   broadcast count;
 * - on main with the in-memory assertions removed, both "... pausing again"
 *   tests fail on `paused_at`: the whole-row write restores the earlier pause's.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Session } from '@agent-console/shared';
import { SessionResumeInProgressError } from '../../lib/errors.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import type { SessionLifecycleCallbacks } from '../session-lifecycle-types.js';
import type { ExecuteHookCommand } from '../session-manager.js';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
let sessionRepository: SqliteSessionRepository;
let jobQueue: JobQueue;
let importCounter = 0;

describe('SessionManager: metadata writes of a session that is not in memory', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    sessionRepository = new SqliteSessionRepository(getDatabase());
    jobQueue = new JobQueue(getDatabase());
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function createPausedSession(hooks: { executeHookCommand?: ExecuteHookCommand; resumeCommand?: string } = {}) {
    const module = (await import(`../session-manager.js?v=inactive-metadata-${++importCounter}`)) as typeof import('../session-manager.js');
    const manager = await module.SessionManager.create({
      sessionRepository,
      db: getDatabase(),
      jobQueue,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      executeHookCommand: hooks.executeHookCommand,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo', resumeCommand: hooks.resumeCommand }),
        getWorktreeIndexNumber: async () => 5,
      }),
    });
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: 'claude-code',
      title: 'old title',
    });
    expect(await manager.pauseSession(session.id, 'user')).toEqual({ paused: true });
    return { manager, sessionId: session.id };
  }

  /** Lets the next row read return only once released, so the write after it lands late. */
  function holdNextRead() {
    const findById = sessionRepository.findById.bind(sessionRepository);
    let open!: () => void;
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached!: () => void;
    const held = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let used = false;
    sessionRepository.findById = async (id) => {
      const row = await findById(id);
      if (!used) {
        used = true;
        reached();
        await released;
      }
      return row;
    };
    return { held, release: open };
  }

  function sessionRow(sessionId: string) {
    return getDatabase().selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();
  }

  function workerRows(sessionId: string) {
    return getDatabase()
      .selectFrom('workers')
      .select(['id', 'type', 'pid'])
      .where('session_id', '=', sessionId)
      .orderBy('id')
      .execute();
  }

  type Manager = Awaited<ReturnType<typeof createPausedSession>>['manager'];

  const paths = [
    {
      name: 'title edit',
      column: 'title' as const,
      field: 'title' as const,
      value: 'new title',
      write: (manager: Manager, id: string) => manager.updateSessionMetadata(id, { title: 'new title' }),
    },
    {
      name: 'branch sync',
      column: 'worktree_id' as const,
      field: 'worktreeId' as const,
      value: 'other-branch',
      write: (manager: Manager, id: string) => manager.syncBranchFromGit(id, 'other-branch'),
    },
  ];

  /** The edited value as clients see it. */
  function publicValue(session: Session | undefined, field: 'title' | 'worktreeId') {
    if (!session) return undefined;
    if (field === 'title') return session.title;
    return session.type === 'worktree' ? session.worktreeId : undefined;
  }

  function recordCallbacks(manager: Manager) {
    const updated: Session[] = [];
    const diffUpdates: string[] = [];
    const callbacks: SessionLifecycleCallbacks = {
      onSessionUpdated: (session) => updated.push(session),
      onDiffBaseCommitChanged: (_sessionId, workerId) => diffUpdates.push(workerId),
    };
    manager.setSessionLifecycleCallbacks(callbacks);
    return { updated, diffUpdates };
  }

  /** Lets the next save of a paused row commit, then holds its return. */
  function holdReturnOfPauseSave() {
    const save = sessionRepository.save.bind(sessionRepository);
    let open!: () => void;
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached!: () => void;
    const committed = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let used = false;
    sessionRepository.save = async (persisted, executor) => {
      await save(persisted, executor);
      if (!used && persisted.pausedAt) {
        used = true;
        reached();
        await released;
      }
    };
    return { committed, release: open };
  }

  for (const path of paths) {
    it(`keeps a ${path.name} made across a resume through the next save from memory`, async () => {
      const { manager, sessionId } = await createPausedSession();
      const read = holdNextRead();
      const writing = path.write(manager, sessionId);
      await read.held;

      expect(await manager.resumeSession(sessionId)).not.toBeNull();
      const recorded = recordCallbacks(manager);
      read.release();
      expect((await writing).success).toBe(true);
      const broadcastsForEdit = recorded.updated.filter((s) => publicValue(s, path.field) === path.value);

      const agent = (await workerRows(sessionId)).find((w) => w.type === 'agent')!;
      expect(await manager.renameWorker(sessionId, agent.id, 'renamed')).not.toBeNull();

      expect((await sessionRow(sessionId))?.[path.column]).toBe(path.value);
      expect(publicValue(manager.getSession(sessionId), path.field)).toBe(path.value);
      expect(broadcastsForEdit).toHaveLength(1);
    });

    it(`answers success for a ${path.name} that finds the resumed session pausing again`, async () => {
      const { manager, sessionId } = await createPausedSession();
      const read = holdNextRead();
      const writing = path.write(manager, sessionId);
      await read.held;

      expect(await manager.resumeSession(sessionId)).not.toBeNull();
      const save = holdReturnOfPauseSave();
      const pausing = manager.pauseSession(sessionId, 'user');
      await save.committed;
      const pausedAt = (await sessionRow(sessionId))?.paused_at;
      expect(pausedAt).toBeString();
      const recorded = recordCallbacks(manager);

      read.release();
      expect((await writing).success).toBe(true);
      // The live path ran (memory holds the value) and its save was refused (no broadcast).
      expect(manager.isPausing(sessionId)).toBe(true);
      expect(publicValue(manager.getSession(sessionId), path.field)).toBe(path.value);
      expect(recorded.updated).toEqual([]);

      save.release();
      expect(await pausing).toEqual({ paused: true });
      const row = await sessionRow(sessionId);
      expect(row?.server_pid).toBeNull();
      expect(row?.paused_at).toBe(pausedAt!);
      expect(row?.[path.column]).toBe(path.value);
    });

    it(`leaves a session resumed between the read and the write of a ${path.name} intact`, async () => {
      const { manager, sessionId } = await createPausedSession();
      const read = holdNextRead();
      const writing = path.write(manager, sessionId);
      await read.held;

      expect(await manager.resumeSession(sessionId)).not.toBeNull();
      const resumedWorkers = await workerRows(sessionId);
      expect(resumedWorkers.find((w) => w.type === 'agent')?.pid).toBeNumber();
      read.release();
      expect((await writing).success).toBe(true);

      const row = await sessionRow(sessionId);
      expect(row?.server_pid).toBe(process.pid);
      expect(row?.paused_at).toBeNull();
      expect(await workerRows(sessionId)).toEqual(resumedWorkers);
      expect(row?.[path.column]).toBe(path.value);
    });

    it(`does not bring back a session deleted between the read and the write of a ${path.name}`, async () => {
      const { manager, sessionId } = await createPausedSession();
      const read = holdNextRead();
      const writing = path.write(manager, sessionId);
      await read.held;

      expect(await manager.forceDeleteSession(sessionId)).toBe(true);
      expect(await sessionRow(sessionId)).toBeUndefined();
      read.release();
      const result = await writing;

      expect(await sessionRow(sessionId)).toBeUndefined();
      expect(await workerRows(sessionId)).toEqual([]);
      expect(result).toEqual({ success: false, error: 'session_not_found' });
    });
  }

  /** A paused session whose resume stays inside its resume command until released. */
  async function startHeldResume() {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let reached!: () => void;
    const running = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { manager, sessionId } = await createPausedSession({
      resumeCommand: 'docker compose start',
      executeHookCommand: async () => {
        reached();
        await finished;
        return { success: true };
      },
    });
    const resuming = manager.resumeSession(sessionId);
    await running;
    return { manager, sessionId, resuming, finish };
  }

  it('refuses a title edit while the resume command runs, and accepts it after the resume', async () => {
    const { manager, sessionId, resuming, finish } = await startHeldResume();
    const before = await sessionRow(sessionId);

    const refusal = await manager.updateSessionMetadata(sessionId, { title: 'new title' }).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(refusal).toBeInstanceOf(SessionResumeInProgressError);
    expect(refusal).toMatchObject({
      statusCode: 409,
      code: 'session_lifecycle_busy',
      message: `Session ${sessionId} is busy with another request: a resume is in progress. Try again once it finishes.`,
    });
    expect(await sessionRow(sessionId)).toEqual(before);

    finish();
    expect(await resuming).not.toBeNull();
    expect(manager.getSession(sessionId)?.title).toBe('old title');
    expect((await sessionRow(sessionId))?.title).toBe('old title');

    expect((await manager.updateSessionMetadata(sessionId, { title: 'new title' })).success).toBe(true);
    expect(manager.getSession(sessionId)?.title).toBe('new title');
    expect((await sessionRow(sessionId))?.title).toBe('new title');
  });

  it('fails a branch sync while the resume command runs, and accepts it after the resume', async () => {
    const { manager, sessionId, resuming, finish } = await startHeldResume();
    const before = await sessionRow(sessionId);

    expect(await manager.syncBranchFromGit(sessionId, 'other-branch')).toEqual({
      success: false,
      error: 'session_lifecycle_busy',
    });
    expect(await sessionRow(sessionId)).toEqual(before);

    finish();
    expect(await resuming).not.toBeNull();
    expect(publicValue(manager.getSession(sessionId), 'worktreeId')).toBe('feature');
    expect((await sessionRow(sessionId))?.worktree_id).toBe('feature');

    expect((await manager.syncBranchFromGit(sessionId, 'other-branch')).success).toBe(true);
    expect(publicValue(manager.getSession(sessionId), 'worktreeId')).toBe('other-branch');
    expect((await sessionRow(sessionId))?.worktree_id).toBe('other-branch');
  });

  for (const holder of ['conversion', 'prepare', 'parameters', 'deletion'] as const) {
    it(`does not refuse either edit while '${holder}' holds the lifecycle lock`, async () => {
      const { manager, sessionId } = await createPausedSession();
      if (holder === 'deletion') {
        expect(manager.acquireSessionDeletionLock(sessionId)).toBe(true);
      } else {
        expect(manager.acquireSessionLifecycleLock(sessionId, holder)).toBe(true);
      }

      expect((await manager.updateSessionMetadata(sessionId, { title: 'new title' })).success).toBe(true);
      expect((await manager.syncBranchFromGit(sessionId, 'other-branch')).success).toBe(true);

      const row = await sessionRow(sessionId);
      expect(row?.title).toBe('new title');
      expect(row?.worktree_id).toBe('other-branch');
    });
  }

  it('updates the git-diff worker once for a branch sync made across a resume', async () => {
    const { manager, sessionId } = await createPausedSession();
    const read = holdNextRead();
    const writing = manager.syncBranchFromGit(sessionId, 'other-branch');
    await read.held;

    expect(await manager.resumeSession(sessionId)).not.toBeNull();
    const diffWorkers = (await workerRows(sessionId)).filter((w) => w.type === 'git-diff');
    expect(diffWorkers).toHaveLength(1);
    const recorded = recordCallbacks(manager);
    read.release();
    expect((await writing).success).toBe(true);

    expect(recorded.diffUpdates).toEqual([diffWorkers[0].id]);
  });

  describe('setParentLink', () => {
    const link = { parentSessionId: 'new-parent', parentWorkerId: 'new-parent-worker' };
    const columns = { parent_session_id: 'new-parent', parent_worker_id: 'new-parent-worker' };

    it('writes the row of a paused session without bringing it into memory', async () => {
      const { manager, sessionId } = await createPausedSession();

      expect(await manager.setParentLink(sessionId, link)).toBe(true);

      expect(await sessionRow(sessionId)).toMatchObject({ ...columns, server_pid: null });
      expect(manager.getSession(sessionId)).toBeUndefined();
    });

    it('writes the row, memory and a broadcast of a running session', async () => {
      const { manager, sessionId } = await createPausedSession();
      expect(await manager.resumeSession(sessionId)).not.toBeNull();
      const recorded = recordCallbacks(manager);

      expect(await manager.setParentLink(sessionId, link)).toBe(true);

      expect(await sessionRow(sessionId)).toMatchObject(columns);
      expect(manager.getSession(sessionId)).toMatchObject(link);
      expect(recorded.updated).toHaveLength(1);
    });

    it('keeps a link written across a resume through the next save from memory', async () => {
      const { manager, sessionId } = await createPausedSession();
      const update = sessionRepository.update.bind(sessionRepository);
      sessionRepository.update = async (id, updates) => {
        // The resume reads the row before this write reaches it.
        expect(await manager.resumeSession(id)).not.toBeNull();
        return update(id, updates);
      };

      expect(await manager.setParentLink(sessionId, link)).toBe(true);

      expect(manager.getSession(sessionId)).toMatchObject(link);
      expect(await sessionRow(sessionId)).toMatchObject(columns);
    });

    it('writes nothing while a resume of the session is in progress', async () => {
      const { manager, sessionId, resuming, finish } = await startHeldResume();

      expect(await manager.setParentLink(sessionId, link)).toBe(false);

      expect((await sessionRow(sessionId))?.parent_session_id).toBeNull();
      finish();
      await resuming;
    });

    it('answers false for a session that does not exist', async () => {
      const { manager } = await createPausedSession();

      expect(await manager.setParentLink('no-such-session', link)).toBe(false);
    });

    it('puts memory back when the save of a running session fails', async () => {
      const { manager, sessionId } = await createPausedSession();
      expect(await manager.resumeSession(sessionId)).not.toBeNull();
      const recorded = recordCallbacks(manager);
      sessionRepository.save = async () => {
        throw new Error('disk full');
      };

      await expect(manager.setParentLink(sessionId, link)).rejects.toThrow('disk full');

      expect(manager.getSession(sessionId)?.parentSessionId).toBeUndefined();
      expect(recorded.updated).toEqual([]);
    });
  });
});
