/**
 * The bootstrap's session pass wired to the real services: real SQLite, a real scratch git repository
 * (with a local `origin`, because the pass creates worktrees from the remote ref), the real
 * `createWorktreeWithSession`, the real `SessionManager` and `TimerManager`. The only double is the PTY
 * provider (`createMockPtyProvider`): no agent process is started, and what the agent would have been
 * typed is read from the mock PTY's written data. It needs a real directory and real git, so it runs in
 * the second (real-fs) `bun test` invocation listed in `package.json`, and calls `assertRealFs` first.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTestContext, shutdownAppContext, type AppContext } from '../../../app-context.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import { assertRealFs } from '../../../__tests__/utils/memfs-detection.js';
import { createMockPtyFactory } from '../../../__tests__/utils/mock-pty.js';
import { createScratchGitRepo, type ScratchGitRepo } from '../../../__tests__/utils/scratch-git.js';
import { createWorktreeWithSession } from '../../worktree-creation-service.js';
import { runBootstrapSessions } from '../apply-sessions.js';
import { loadBootstrapConfig } from '../config.js';
import { createBootstrapSessionDeps } from '../session-ports.js';
import type { BootstrapHandoff } from '../apply.js';
import type { BootstrapLogger } from '../report.js';

const PROMPT = 'FIRST-PROMPT-FOR-THE-AGENT';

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

  beforeEach(async () => {
    await assertRealFs('session-ports-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bootstrap-sessions-')));
    originalHome = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = path.join(workDir, 'agent-console-home');
    origin = await createScratchGitRepo({ parentDir: workDir, name: 'origin-' });
    source = await createScratchGitRepo({ parentDir: workDir, name: 'source-' });
    await source.git(['remote', 'add', 'origin', origin.dir]);
    await source.git(['push', 'origin', 'HEAD:main']);
    await source.git(['fetch', 'origin']);
    await source.git(['remote', 'set-head', 'origin', 'main']).catch(() => undefined);
    ptyFactory.reset();
    ctx = await createTestContext({ ptyProvider: ptyFactory.provider });
    logs = [];
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    await source.cleanup();
    await origin.cleanup();
    await rm(workDir, { recursive: true, force: true });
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
  });

  it('a branch left behind with no session fails the entry and creates no second worktree (real git)', async () => {
    const { handoff: h } = await handoff();
    await source.git(['branch', 'ops/watch', 'main']);

    await runPass(h);

    expect(logs.find((l) => l.msg === 'Bootstrap: entry failed')?.obj.reason).toBe('branch already exists and no session uses it');
    expect(await ctx.db.selectFrom('bootstrap_bindings').select('key').execute()).toEqual([]);
    expect(await ctx.sessionRepository.findAllSessionRefs()).toEqual([]);
  });
});
