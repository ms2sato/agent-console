/**
 * The bootstrap's session pass wired to the real services: real SQLite, a real scratch git repository
 * (with a local `origin`, because the pass creates worktrees from the remote ref), the real
 * `createWorktreeWithSession`, the real `SessionManager` and `TimerManager`. The only double is the PTY
 * provider (`createMockPtyProvider`): no agent process is started, and what the agent would have been
 * typed is read from the mock PTY's written data. It needs a real directory and real git, so it runs in
 * the second (real-fs) `bun test` invocation listed in `package.json`, and calls `assertRealFs` first.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTestContext, shutdownAppContext, type AppContext } from '../../../app-context.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import { assertRealFs } from '../../../__tests__/utils/memfs-detection.js';
import { createMockPtyFactory } from '../../../__tests__/utils/mock-pty.js';
import { createScratchGitRepo, type ScratchGitRepo } from '../../../__tests__/utils/scratch-git.js';
import { getCurrentBranch } from '../../../lib/git.js';
import { createWorktreeWithSession } from '../../worktree-creation-service.js';
import { deleteWorktree } from '../../worktree-deletion-service.js';
import { runBootstrapSessions } from '../apply-sessions.js';
import { loadBootstrapConfig } from '../config.js';
import { createBootstrapSessionDeps } from '../session-ports.js';
import type { BootstrapHandoff } from '../apply.js';
import type { BootstrapLogger } from '../report.js';

const PROMPT = 'FIRST-PROMPT-FOR-THE-AGENT';

// Above the 5 s default: full boots on a real disk plus child processes (one case measured 1.4 to 3.3 s under ordinary load).
const BOOT_TIMEOUT_MS = 30_000;

describe('bootstrap session pass against the real services', () => {
  let workDir: string;
  let origin: ScratchGitRepo;
  let source: ScratchGitRepo;
  let ctx: AppContext;
  let originalHome: string | undefined;
  let logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }>;
  const ptyFactory = createMockPtyFactory();

  const logger: BootstrapLogger = {
    info: (obj, msg) => void logs.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj, msg) => void logs.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => void logs.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };

  // Each step of the fixture registers its own undo as soon as it has happened, so a setup that fails half
  // way is still cleaned up by afterEach (and a step that never ran has nothing to undo).
  let cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    cleanups = [];
    await assertRealFs('session-ports-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bootstrap-sessions-')));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    originalHome = process.env.AGENT_CONSOLE_HOME;
    cleanups.push(async () => {
      if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
      else process.env.AGENT_CONSOLE_HOME = originalHome;
    });
    process.env.AGENT_CONSOLE_HOME = path.join(workDir, 'agent-console-home');
    // Empty, and told to accept a push to its checked-out branch: two scratch repositories that each made
    // their own initial commit would have different root commits whenever the clock ticked between them.
    origin = await createScratchGitRepo({ parentDir: workDir, name: 'origin-', initialCommit: false });
    cleanups.push(() => origin.cleanup());
    await origin.git(['config', 'receive.denyCurrentBranch', 'ignore']);
    source = await createScratchGitRepo({ parentDir: workDir, name: 'source-' });
    cleanups.push(() => source.cleanup());
    await source.git(['remote', 'add', 'origin', origin.dir]);
    await source.git(['push', 'origin', 'HEAD:main']);
    await source.git(['fetch', 'origin']);
    await source.git(['remote', 'set-head', 'origin', 'main']).catch(() => undefined);
    ptyFactory.reset();
    ctx = await createTestContext({ ptyProvider: ptyFactory.provider });
    cleanups.push(() => shutdownAppContext(ctx));
    logs = [];
  }, BOOT_TIMEOUT_MS);

  afterEach(async () => {
    // Last registered, first undone; one failing undo does not stop the others.
    for (const undo of cleanups.reverse()) await undo().catch(() => undefined);
    cleanups = [];
  });

  async function handoff(): Promise<{ handoff: BootstrapHandoff; repositoryId: string }> {
    const repo = await ctx.repositoryManager.registerRepository(source.dir);
    const text = JSON.stringify({
      version: 1,
      repositories: [{ key: 'app', path: source.dir }],
      sessions: [
        {
          key: 'watch',
          repository: 'app',
          branch: 'ops/watch',
          baseBranch: 'main',
          prompts: { onCreate: PROMPT },
          timers: [{ key: 'hourly', intervalSeconds: 3600, action: 'check things' }],
        },
      ],
    });
    const loaded = await loadBootstrapConfig('/cfg.yaml', async () => text);
    if (!loaded.ok) throw new Error(`fixture rejected: ${loaded.reason}`);
    return {
      repositoryId: repo.id,
      handoff: {
        config: loaded.config,
        dryRun: false,
        repositories: new Map([['app', { decision: 'exists', resourceId: repo.id }]]),
      },
    };
  }

  async function runPass(h: BootstrapHandoff) {
    logs = [];
    await runBootstrapSessions({
      handoff: h,
      multiUser: false,
      deps: createBootstrapSessionDeps({
        bindings: new SqliteBootstrapBindingRepository(ctx.db),
        sessionRepository: ctx.sessionRepository,
        sessionManager: ctx.sessionManager,
        interSessionMessageService: ctx.interSessionMessageService,
        repositoryManager: ctx.repositoryManager,
        agentDirectory: ctx.agentDirectory,
        worktreeService: ctx.worktreeService,
        userMode: ctx.userMode,
        timerManager: ctx.timerManager,
        createWorktreeWithSession,
      }),
      logger,
    });
  }

  /** The agent is started with its first prompt in a prompt file: count the files that carry it. */
  async function promptFilesCarryingPrompt(): Promise<number> {
    const dir = path.join(process.env.AGENT_CONSOLE_HOME!, 'prompts');
    const names = await readdir(dir).catch(() => [] as string[]);
    const texts = await Promise.all(names.map((n) => readFile(path.join(dir, n), 'utf8')));
    return texts.filter((t) => t.includes(PROMPT)).length;
  }

  it('creates the worktree, session and timer, and a second run finds them and sends no second prompt', async () => {
    const { handoff: h } = await handoff();

    await runPass(h);

    const rows = await ctx.db.selectFrom('bootstrap_bindings').select(['kind', 'key', 'resource_id']).orderBy('kind').execute();
    expect(rows.map((r) => `${r.kind}:${r.key}`)).toEqual(['session:watch', 'timer:watch/hourly']);
    const sessionId = rows.find((r) => r.kind === 'session')!.resource_id;
    const session = ctx.sessionManager.getSession(sessionId);
    expect(session?.type).toBe('worktree');
    expect((await stat((session as { locationPath: string }).locationPath)).isDirectory()).toBe(true);
    expect((await ctx.sessionRepository.findAllSessionRefs()).map((r) => r.id)).toEqual([sessionId]);
    expect(ctx.timerManager.listTimers(sessionId)).toHaveLength(1);
    expect(await ctx.db.selectFrom('timers').select('id').execute()).toHaveLength(1);
    expect(logs.filter((l) => l.level === 'error' || l.msg === 'Bootstrap: entry failed')).toEqual([]);
    expect(await promptFilesCarryingPrompt()).toBe(1);
    const spawnsAfterFirstRun = ptyFactory.instances.length;

    await runPass(h);

    expect(logs.filter((l) => l.msg === 'Bootstrap: exists').map((l) => l.obj.key).sort()).toEqual(['watch', 'watch/hourly']);
    expect(ptyFactory.instances).toHaveLength(spawnsAfterFirstRun);
    expect(await promptFilesCarryingPrompt()).toBe(1);
    expect(await ctx.db.selectFrom('timers').select('id').execute()).toHaveLength(1);
    expect(await ctx.db.selectFrom('bootstrap_bindings').select('key').execute()).toHaveLength(2);
  }, BOOT_TIMEOUT_MS);

  async function firstRun() {
    const { handoff: h } = await handoff();
    await runPass(h);
    const sessionBinding = await ctx.db.selectFrom('bootstrap_bindings').select('resource_id').where('kind', '=', 'session').executeTakeFirstOrThrow();
    return { h, sessionId: sessionBinding.resource_id };
  }

  it('with the session binding rows deleted, a rerun adopts the session by repository and branch: no new session, no second prompt, same id bound again', async () => {
    const { h, sessionId } = await firstRun();
    const spawned = ptyFactory.instances.length;
    await ctx.db.deleteFrom('bootstrap_bindings').where('kind', '=', 'session').execute();

    await runPass(h);

    expect(logs.find((l) => l.msg === 'Bootstrap: adopted')?.obj).toMatchObject({ key: 'watch', resourceId: sessionId });
    expect((await ctx.sessionRepository.findAllSessionRefs()).map((r) => r.id)).toEqual([sessionId]);
    expect(ptyFactory.instances).toHaveLength(spawned);
    expect(await promptFilesCarryingPrompt()).toBe(1);
    const rebound = await ctx.db.selectFrom('bootstrap_bindings').select('resource_id').where('kind', '=', 'session').execute();
    expect(rebound.map((r) => r.resource_id)).toEqual([sessionId]);
  }, BOOT_TIMEOUT_MS);

  it('a session that was paused since is left alone: no resume, no new PTY, no prompt', async () => {
    const { h, sessionId } = await firstRun();
    await ctx.sessionManager.pauseSession(sessionId, 'user');
    expect(ctx.sessionManager.getSession(sessionId)).toBeUndefined();
    const spawned = ptyFactory.instances.length;

    await runPass(h);

    expect(logs.find((l) => l.msg === 'Bootstrap: exists' && l.obj.key === 'watch')?.obj.resourceId).toBe(sessionId);
    expect(logs.filter((l) => l.level === 'error' || l.msg === 'Bootstrap: entry failed')).toEqual([]);
    expect(ctx.sessionManager.getSession(sessionId)).toBeUndefined();
    expect(ptyFactory.instances).toHaveLength(spawned);
    // Pausing removed the first prompt file; a resume or a re-created agent would write one again.
    expect(await promptFilesCarryingPrompt()).toBe(0);
    expect(await ctx.db.selectFrom('bootstrap_bindings').select('key').execute()).toHaveLength(2);
  }, BOOT_TIMEOUT_MS);

  it('R4: a bound session that is gone (row, worktree and branch removed) is created again and both bindings are repointed', async () => {
    const { h, sessionId } = await firstRun();
    const locationPath = (ctx.sessionManager.getSession(sessionId) as unknown as { locationPath: string }).locationPath;
    await ctx.sessionManager.deleteSession(sessionId);
    await source.git(['worktree', 'remove', '--force', locationPath]);
    await source.git(['branch', '-D', 'ops/watch']);
    expect(await ctx.sessionRepository.findAllSessionRefs()).toEqual([]);
    const spawnedBefore = ptyFactory.instances.length;

    await runPass(h);

    expect(logs.filter((l) => l.msg === 'Bootstrap: recreated').map((l) => l.obj.key).sort()).toEqual(['watch', 'watch/hourly']);
    const rows = await ctx.db.selectFrom('bootstrap_bindings').select(['kind', 'resource_id']).orderBy('kind').execute();
    const newSessionId = rows.find((r) => r.kind === 'session')!.resource_id;
    expect(newSessionId).not.toBe(sessionId);
    expect((await ctx.sessionRepository.findAllSessionRefs()).map((r) => r.id)).toEqual([newSessionId]);
    expect(ctx.timerManager.listTimers(newSessionId)).toHaveLength(1);
    // Deleting the old session removed its prompt file; the new session wrote its own.
    expect(await promptFilesCarryingPrompt()).toBe(1);
    expect(ptyFactory.instances.length).toBeGreaterThan(spawnedBefore);
  }, BOOT_TIMEOUT_MS);

  const LEFTOVER_REASON =
    'a branch with this name already exists and no session uses it; delete the leftover branch and restart';

  it('R4, the branch is still there: delete through the UI delete service call, run again: same branch, tip unchanged, new session on it', async () => {
    const { h, sessionId } = await firstRun();
    const oldPath = (ctx.sessionManager.getSession(sessionId) as unknown as { locationPath: string }).locationPath;
    // One commit on the branch, in the session's worktree.
    await writeFile(path.join(oldPath, 'work.txt'), 'work in progress\n');
    await source.git(['-C', oldPath, 'add', 'work.txt']);
    await source.git(['-C', oldPath, 'commit', '-m', 'work']);
    const tipBefore = await source.git(['rev-parse', 'refs/heads/ops/watch']);
    const mainTip = await source.git(['rev-parse', 'refs/heads/main']);
    expect(tipBefore).not.toBe(mainTip);

    // The same service call the worktree delete route makes (DELETE /api/repositories/:id/worktrees/*): it
    // removes the worktree and the session and leaves the branch.
    const deleted = await deleteWorktree(
      { repoId: (await ctx.repositoryManager.getAllRepositories())[0]!.id, worktreePath: oldPath, force: false, requestUsername: null },
      {
        worktreeService: ctx.worktreeService,
        sessionManager: ctx.sessionManager,
        repositoryManager: ctx.repositoryManager,
        findOpenPullRequest: async () => null,
        getCurrentBranch,
      },
    );
    expect(deleted.success).toBe(true);
    expect(await ctx.sessionRepository.findAllSessionRefs()).toEqual([]);
    await expect(stat(oldPath)).rejects.toThrow();
    expect(await source.git(['rev-parse', 'refs/heads/ops/watch'])).toBe(tipBefore);

    await runPass(h);

    // This test fails if the R4 path passes `baseBranch` to the worktree creation: git would then be asked
    // for `worktree add -b ops/watch ...` on a branch that exists, and the entry would fail (or, with a
    // reset, the tip would move off the commit above).
    expect(logs.filter((l) => l.msg === 'Bootstrap: entry failed')).toEqual([]);
    const recreated = logs.find((l) => l.msg === 'Bootstrap: recreated' && l.obj.key === 'watch');
    expect(recreated?.obj.branchReused).toBe(true);
    const newSessionId = recreated!.obj.resourceId as string;
    expect(newSessionId).not.toBe(sessionId);
    const newPath = (ctx.sessionManager.getSession(newSessionId) as unknown as { locationPath: string }).locationPath;
    expect(newPath).not.toBe(oldPath);
    expect(await source.git(['-C', newPath, 'branch', '--show-current'])).toBe('ops/watch');
    expect(await source.git(['rev-parse', 'refs/heads/ops/watch'])).toBe(tipBefore);
    expect(await source.git(['-C', newPath, 'log', '-1', '--format=%s'])).toBe('work');
    expect(JSON.stringify(logs)).not.toContain('ops/watch');
  }, BOOT_TIMEOUT_MS);

  it('a first-time entry whose branch exists with no binding fails: branch tip unchanged, no worktree added', async () => {
    const { handoff: h } = await handoff();
    await source.git(['branch', 'ops/watch', 'main']);
    const tip = await source.git(['rev-parse', 'refs/heads/ops/watch']);
    const worktreesBefore = await source.git(['worktree', 'list', '--porcelain']);

    await runPass(h);

    expect(logs.find((l) => l.msg === 'Bootstrap: entry failed')?.obj.reason).toBe(LEFTOVER_REASON);
    expect(await source.git(['rev-parse', 'refs/heads/ops/watch'])).toBe(tip);
    expect(await source.git(['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
    expect(await ctx.db.selectFrom('bootstrap_bindings').select('key').execute()).toEqual([]);
    expect(await ctx.sessionRepository.findAllSessionRefs()).toEqual([]);
  }, BOOT_TIMEOUT_MS);

  it('End Session keeps the worktree: the next run starts the new session on that same worktree, file still there, no second worktree', async () => {
    const { h, sessionId } = await firstRun();
    const oldPath = (ctx.sessionManager.getSession(sessionId) as unknown as { locationPath: string }).locationPath;
    await writeFile(path.join(oldPath, 'uncommitted.txt'), 'not committed\n');
    await ctx.sessionManager.forceDeleteSession(sessionId);
    const worktreesBefore = await source.git(['worktree', 'list', '--porcelain']);

    await runPass(h);

    // This test fails if step (i) of R4 is skipped: the pass would then try to attach the branch to a new
    // worktree, git would refuse (the branch is checked out in the old one), and the entry would fail.
    expect(logs.filter((l) => l.msg === 'Bootstrap: entry failed')).toEqual([]);
    const recreated = logs.find((l) => l.msg === 'Bootstrap: recreated' && l.obj.key === 'watch');
    expect(recreated?.obj.worktreeReused).toBe(true);
    expect(recreated?.obj.branchReused).toBeUndefined();
    const newSessionId = recreated!.obj.resourceId as string;
    expect(newSessionId).not.toBe(sessionId);
    const newSession = ctx.sessionManager.getSession(newSessionId) as unknown as { locationPath: string };
    expect(newSession.locationPath).toBe(oldPath);
    expect(await readFile(path.join(oldPath, 'uncommitted.txt'), 'utf8')).toBe('not committed\n');
    expect(await source.git(['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
    const binding = await new SqliteBootstrapBindingRepository(ctx.db).find('session', 'watch');
    expect(binding?.resourceId).toBe(newSessionId);
    // The prompt of the entry is sent again, as for any recreated session.
    expect(await promptFilesCarryingPrompt()).toBe(1);
  }, BOOT_TIMEOUT_MS);

  it('a different session already sits on the old worktree: the entry fails, the binding keeps the old id, that session is untouched', async () => {
    const { h, sessionId } = await firstRun();
    const oldPath = (ctx.sessionManager.getSession(sessionId) as unknown as { locationPath: string }).locationPath;
    await ctx.sessionManager.forceDeleteSession(sessionId);
    // A person starts their own session in that directory (a quick session: it does not carry the branch,
    // so the by-branch adoption does not see it, and only the path check does).
    const owner = ctx.userMode.authenticate(() => undefined)!;
    const human = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: oldPath, agentId: 'claude-code' },
      { createdBy: owner.id },
    );
    const worktreesBefore = await source.git(['worktree', 'list', '--porcelain']);

    await runPass(h);

    expect(logs.find((l) => l.msg === 'Bootstrap: entry failed' && l.obj.key === 'watch')).toBeDefined();
    const binding = await new SqliteBootstrapBindingRepository(ctx.db).find('session', 'watch');
    expect(binding?.resourceId).toBe(sessionId);
    expect((await ctx.sessionRepository.findAllSessionRefs()).map((r) => r.id)).toEqual([human.id]);
    expect(ctx.sessionManager.getSession(human.id)).toBeDefined();
    expect(await source.git(['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
  }, BOOT_TIMEOUT_MS);

  /** One parent and one child, applied once. */
  async function familyFirstRun() {
    const { handoff: h } = await handoff();
    const [parent] = h.config.sessions;
    parent!.timers = [];
    parent!.children = [{ key: 'helper', branch: 'ops/helper', baseBranch: 'main' }];
    await runPass(h);
    return { h, parentId: await boundId('watch'), childId: await boundId('helper') };
  }

  async function boundId(key: string): Promise<string> {
    return (await new SqliteBootstrapBindingRepository(ctx.db).find('session', key))!.resourceId;
  }

  async function storedLink(sessionId: string) {
    return ctx.db
      .selectFrom('sessions')
      .select(['parent_session_id', 'parent_worker_id'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
  }

  const agentWorkerOf = async (sessionId: string): Promise<string> =>
    (await ctx.sessionManager.getPersistedSession(sessionId))!.workers.find((w) => w.type === 'agent')!.id;

  async function messageFiles(): Promise<string[]> {
    const home = process.env.AGENT_CONSOLE_HOME!;
    const names = await readdir(home, { recursive: true });
    return names.filter((n) => n.includes('messages/') && n.endsWith('.md')).map((n) => path.join(home, n));
  }

  it('a deleted parent: the running child is re-linked in its row and in memory, and gets the message file and notice', async () => {
    const { h, parentId, childId } = await familyFirstRun();
    await ctx.sessionManager.forceDeleteSession(parentId);

    await runPass(h);

    const newParent = await boundId('watch');
    expect(newParent).not.toBe(parentId);
    const link = { parentSessionId: newParent, parentWorkerId: await agentWorkerOf(newParent) };
    expect(await storedLink(childId)).toEqual({
      parent_session_id: link.parentSessionId,
      parent_worker_id: link.parentWorkerId,
    });
    expect(ctx.sessionManager.getSession(childId)).toMatchObject(link);
    const files = await messageFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toContain(path.join('messages', childId, await agentWorkerOf(childId)));
    expect(await readFile(files[0]!, 'utf8')).toContain('your parent session was created again');
    const notices = await ctx.db.selectFrom('deferred_worker_notifications').selectAll().execute();
    const typed = ptyFactory.instances.flatMap((pty) => pty.writtenData).join('');
    // Typed into the terminal already, or recorded for the outbox to deliver.
    expect(typed + JSON.stringify(notices)).toContain(newParent);
    expect(logs.find((l) => l.msg === 'Bootstrap: exists' && l.obj.key === 'helper')?.obj.parentLinkUpdated).toBe(true);
  }, BOOT_TIMEOUT_MS);

  it('a paused child: its row is re-linked and the message is stored for its resume', async () => {
    const { h, parentId, childId } = await familyFirstRun();
    await ctx.sessionManager.pauseSession(childId, 'user');
    await ctx.sessionManager.forceDeleteSession(parentId);

    await runPass(h);

    const newParent = await boundId('watch');
    expect((await storedLink(childId)).parent_session_id).toBe(newParent);
    expect(ctx.sessionManager.getSession(childId)).toBeUndefined();
    const rows = await ctx.db.selectFrom('deferred_worker_notifications').selectAll().where('session_id', '=', childId).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'internal-message' });
    expect(JSON.stringify(rows[0])).toContain(newParent);
  }, BOOT_TIMEOUT_MS);

  it('a child linked to a session that is paused, not in memory, is left alone: the store is asked', async () => {
    const { h, childId } = await familyFirstRun();
    const repositoryId = [...h.repositories.values()][0]!.resourceId!;
    const owner = ctx.userMode.authenticate(() => undefined)!;
    const other = await ctx.sessionManager.createSession(
      { type: 'worktree', repositoryId, worktreeId: 'other', locationPath: workDir, agentId: 'claude-code' },
      { createdBy: owner.id },
    );
    const link = { parentSessionId: other.id, parentWorkerId: other.workers.find((w) => w.type === 'agent')!.id };
    await ctx.sessionManager.setParentLink(childId, link);
    await ctx.sessionManager.pauseSession(other.id, 'user');
    expect(ctx.sessionManager.getSession(other.id)).toBeUndefined();

    await runPass(h);

    expect((await storedLink(childId)).parent_session_id).toBe(other.id);
    expect(await messageFiles()).toEqual([]);
  }, BOOT_TIMEOUT_MS);
});
