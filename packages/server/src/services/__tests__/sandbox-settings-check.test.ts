/**
 * When settings are checked (Issue #2440): each trigger writes the TODO item
 * once, and a failing or slow check never fails or delays what triggered it.
 * Real SQLite and the context's own notifier through `createTestContext`; only
 * the settings reader and the PTY are faked.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  sandboxSettingsFinding,
  SandboxSettingsError,
  type SandboxSettingsFinding,
  type AuthUser,
} from '@agent-console/shared';
import { Hono } from 'hono';
import { setupMemfs, cleanupMemfs, createMockGitRepoFiles } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createTestContext, shutdownAppContext, type AppContext, type AppBindings } from '../../app-context.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import { createMcpApp } from '../../mcp/mcp-server.js';
import { auth } from '../../routes/auth.js';
import { onApiError } from '../../lib/error-handler.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { deleteWorktree } from '../worktree-deletion-service.js';
import { createWorktreeWithSession } from '../worktree-creation-service.js';
import { assertBashPermissionAllowed, BashPolicyUnresolvedError } from '../caller-command-execution.js';
import type { inspectEmbeddedAgentSandboxConfig } from '../embedded-agent-sandbox-config.js';
import { SandboxSettingsCheck, sessionSettingsSubject } from '../sandbox-settings-check.js';

const TEST_CONFIG_DIR = '/test/config';
const PROJECT_DIR = '/repo';
const USER_FILE = '/home/alice/.claude/settings.json';

const blocking = sandboxSettingsFinding('blocks', { file: USER_FILE, layer: 'user', problem: 'broken', fix: 'mend it' });
const weaker = sandboxSettingsFinding('weaker', { file: USER_FILE, layer: 'user', problem: 'ignored ask', fix: 'deny' });

/** An embedded-agent loop that does nothing until it is killed. */
const idleSpawn: SpawnAsUserFn = () => {
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (exit = resolve));
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const stream = () => new ReadableStream<Uint8Array>({ start: (controller) => void controllers.push(controller) });
  const stdin = { write: () => 0, end: () => 0, flush: () => 0 };
  return toSpawnAsUserResult({
    stdin,
    subprocess: {
      pid: 4242,
      exited,
      stdin,
      stdout: stream(),
      stderr: stream(),
      kill: () => {
        for (const controller of controllers.splice(0)) controller.close();
        exit(0);
      },
    },
  });
};

type Inspect = typeof inspectEmbeddedAgentSandboxConfig;
type Inspection = Awaited<ReturnType<Inspect>>;

const inspectionOf = (findings: SandboxSettingsFinding[]): Inspection => ({
  findings,
  config: null,
  checkedFiles: [USER_FILE],
  managedSettingsDropInDir: '/etc/claude-code/managed-settings.d',
});

describe('settings checks', () => {
  let ctx: AppContext;
  let findings: SandboxSettingsFinding[];
  /** When set, every read waits for it. */
  let held: Promise<void> | null;
  let inspected: Parameters<Inspect>[0][];
  /** Who creates the sessions, so the item has a creator to name. */
  let alice: string;
  let repositoryId: string;

  const inspect: Inspect = async (opts) => {
    inspected.push(opts);
    await held;
    return inspectionOf(findings);
  };

  const items = () => ctx.todoRepository.list({ scope: 'global' });

  /** Resolves once the TODO writer has been called. */
  async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('the condition never held');
      await Bun.sleep(5);
    }
  }

  beforeEach(async () => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', ...createMockGitRepoFiles(PROJECT_DIR) });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    resetProcessMock();
    resetGitMocks();
    mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('main'));
    findings = [];
    held = null;
    inspected = [];
    ctx = await createTestContext({
      ptyProvider: createMockPtyFactory().provider,
      inspectSandboxSettingsFn: inspect,
      // Activation's one read of the settings, as the real resolver reports it.
      resolveSandboxConfigFn: async (opts) => {
        opts.onInspection?.(inspectionOf(findings));
        throw new SandboxSettingsError(findings);
      },
      spawnAsUserFn: idleSpawn,
    });
    alice = (await ctx.userRepository.upsertByOsUid(1, 'alice', '/home/alice')).id;
    repositoryId = (await ctx.repositoryManager.registerRepository(PROJECT_DIR)).id;
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    cleanupMemfs();
  });

  const createSession = () =>
    ctx.sessionManager.createSession(
      { type: 'worktree', repositoryId, worktreeId: 'main', locationPath: PROJECT_DIR },
      { createdBy: alice },
    );

  /** A session that is paused, created while the settings were still fine. */
  async function pausedSession(): Promise<string> {
    const session = await createSession();
    await ctx.sandboxSettingsCheck.settled();
    await ctx.sessionManager.pauseSession(session.id);
    return session.id;
  }

  describe.each([
    {
      trigger: 'session create',
      arrange: async () => async () => (await createSession()).id,
    },
    {
      trigger: 'session resume',
      arrange: async () => {
        const id = await pausedSession();
        return async () => (await ctx.sessionManager.resumeSession(id))!.session.id;
      },
    },
  ])('$trigger', ({ arrange }) => {
    it('checks the session project and writes one item with the blocks findings only', async () => {
      const act = await arrange();
      findings = [blocking, weaker];
      inspected = [];

      await act();
      await ctx.sandboxSettingsCheck.settled();

      expect(inspected.map((opts) => opts.projectPath)).toEqual([PROJECT_DIR]);
      const written = await items();
      expect(written).toHaveLength(1);
      expect(written[0].body).toContain('mend it');
      expect(written[0].body).not.toContain('ignored ask');
    });

    it('does not wait for a slow check', async () => {
      const act = await arrange();
      findings = [blocking];
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));

      await act();
      expect(await items()).toHaveLength(0);

      release();
      await ctx.sandboxSettingsCheck.settled();
      expect(await items()).toHaveLength(1);
    });

    it('is not failed by a TODO write that throws', async () => {
      const act = await arrange();
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockRejectedValue(new Error('disk full'));

      expect(await act()).toBeString();
      await ctx.sandboxSettingsCheck.settled();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('is not held by a TODO write that never settles', async () => {
      const act = await arrange();
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockReturnValue(new Promise(() => {}));

      expect(await act()).toBeString();
      await until(() => create.mock.calls.length === 1);
    });
  });

  describe('a refusal in the server', () => {
    const refused = () => ({
      bashRules: 'unresolved' as const,
      sandboxConfig: { status: 'unresolved' as const, reason: 'r', findings: [blocking, weaker] },
    });

    it('a conditional wakeup check records its findings, once however often it refuses', async () => {
      const session = await createSession();
      await ctx.sandboxSettingsCheck.settled();
      findings = [blocking];

      const context = await ctx.conditionalWakeupManager.resolveCallerContext(session.id, 'worker', session, null);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => assertBashPermissionAllowed('echo hi', context)).toThrow(BashPolicyUnresolvedError);
      }
      await ctx.sandboxSettingsCheck.settled();

      expect(await items()).toHaveLength(1);
    });

    it('a repository hook command records its findings', async () => {
      const result = await ctx.worktreeService.executeHookCommand(
        'echo hi',
        PROJECT_DIR,
        { worktreeNum: 1, branch: 'main', repo: 'repo' },
        { callerKind: 'terminal-agent', originSessionId: null, isDesignatedOrchestrator: false, ...refused() },
        'alice',
      );
      await ctx.sandboxSettingsCheck.settled();

      expect(result.success).toBe(false);
      const written = await items();
      expect(written).toHaveLength(1);
      expect(written[0].body).toContain('mend it');
    });

    it('is not changed by a TODO write that throws', async () => {
      const create = spyOn(ctx.todoRepository, 'create').mockRejectedValue(new Error('disk full'));

      const result = await ctx.worktreeService.executeHookCommand(
        'echo hi',
        PROJECT_DIR,
        { worktreeNum: 1, branch: 'main', repo: 'repo' },
        { callerKind: 'terminal-agent', originSessionId: null, isDesignatedOrchestrator: false, ...refused() },
        'alice',
      );
      await ctx.sandboxSettingsCheck.settled();

      expect(result.error).toStartWith(`Refused: ${USER_FILE} cannot be applied`);
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe('embedded worker activation', () => {
    async function embeddedWorker() {
      const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
        { engine: 'claude-sdk', name: 'Stub', provider: { model: 'stub' } },
        alice,
      );
      const session = await ctx.sessionManager.createSession(
        { type: 'worktree', repositoryId, worktreeId: 'main', locationPath: PROJECT_DIR, embeddedAgentId: definition.id },
        { createdBy: alice },
      );
      await ctx.sandboxSettingsCheck.settled();
      const workerId = session.workers.find((w) => w.type === 'embedded-agent')!.id;
      return () => ctx.sessionManager.activateEmbeddedAgentWorker(session.id, workerId);
    }

    it('records the findings activation already has, weaker ones too, without a second read', async () => {
      const activate = await embeddedWorker();
      findings = [weaker];
      inspected = [];

      await activate();
      await ctx.sandboxSettingsCheck.settled();

      expect(inspected).toEqual([]);
      const written = await items();
      expect(written).toHaveLength(1);
      expect(written[0].body).toContain('ignored ask');
    });

    it('is not failed by a TODO write that throws', async () => {
      const activate = await embeddedWorker();
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockRejectedValue(new Error('disk full'));

      await activate();
      await ctx.sandboxSettingsCheck.settled();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('is not held by a TODO write that never settles', async () => {
      const activate = await embeddedWorker();
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockReturnValue(new Promise(() => {}));

      await activate();
      await until(() => create.mock.calls.length === 1);
    });
  });

  describe('multi-user login', () => {
    const originalAuthMode = process.env.AUTH_MODE;
    afterEach(() => {
      if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = originalAuthMode;
    });

    async function login(): Promise<{ status: number; body: unknown }> {
      const user: AuthUser = { id: alice, username: 'alice', homeDir: '/home/alice' };
      const app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', { ...ctx, userMode: { ...ctx.userMode, login: async () => ({ user, token: 't' }) } });
        await next();
      });
      app.onError(onApiError);
      app.route('/api/auth', auth);
      const response = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'secret' }),
      });
      return { status: response.status, body: await response.json() };
    }

    it('checks the user and managed layers only and writes one item', async () => {
      process.env.AUTH_MODE = 'multi-user';
      findings = [blocking, weaker];

      expect((await login()).status).toBe(200);
      await ctx.sandboxSettingsCheck.settled();

      expect(inspected).toHaveLength(1);
      expect(inspected[0]).toMatchObject({ username: 'alice' });
      expect(inspected[0].projectPath).toBeUndefined();
      expect(await items()).toHaveLength(1);
    });

    it('answers the same while the check never settles', async () => {
      const plain = await login();
      process.env.AUTH_MODE = 'multi-user';
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockReturnValue(new Promise(() => {}));

      expect(await login()).toEqual(plain);
      await until(() => create.mock.calls.length === 1);
    });

    it('answers the same when the TODO write throws', async () => {
      const plain = await login();
      process.env.AUTH_MODE = 'multi-user';
      findings = [blocking];
      const create = spyOn(ctx.todoRepository, 'create').mockRejectedValue(new Error('disk full'));

      expect(await login()).toEqual(plain);
      await ctx.sandboxSettingsCheck.settled();
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe('MCP', () => {
    const info = sandboxSettingsFinding('info', { file: USER_FILE, layer: 'user', problem: 'unused key', fix: 'drop' });

    async function mcp() {
      const app = new Hono().route(
        '',
        createMcpApp({
          ...ctx,
          createWorktreeWithSession,
          deleteWorktree,
          resolveEmbeddedAgentSandboxConfigFn: async () => {
            throw new SandboxSettingsError(findings);
          },
        }),
      );
      const session = await createSession();
      await ctx.sandboxSettingsCheck.settled();
      const workerId = session.workers.find((w) => w.type === 'agent')!.id;
      const token = ctx.mcpTokenRegistry.mint({ sessionId: session.id, workerId, userId: alice });
      let mcpSessionId = '';
      let id = 0;
      const send = async (method: string, params: unknown) => {
        const response = await app.request('/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${token}`,
            ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }),
        });
        mcpSessionId ||= response.headers.get('mcp-session-id') ?? '';
        return (await response.json()) as { result: { content: Array<{ text: string }> } };
      };
      await send('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      });
      const call = async (name: string, args: Record<string, unknown>) =>
        JSON.parse((await send('tools/call', { name, arguments: args })).result.content[0].text) as Record<
          string,
          unknown
        >;
      return { call, sessionId: session.id, workerId };
    }

    it('a refused run_process records its findings', async () => {
      const { call, sessionId, workerId } = await mcp();
      findings = [blocking];

      const refused = await call('run_process', { command: 'echo hi', sessionId, workerId });
      await ctx.sandboxSettingsCheck.settled();

      expect(refused.error).toStartWith(`Refused: ${USER_FILE} cannot be applied`);
      expect(await items()).toHaveLength(1);
    });

    it('check_sandbox_settings answers for the own session, with info findings, while commands are refused', async () => {
      const { call, sessionId, workerId } = await mcp();
      findings = [blocking, info];
      inspected = [];
      expect((await call('run_process', { command: 'echo hi', sessionId, workerId })).success).toBe(false);
      await ctx.sandboxSettingsCheck.settled();

      const checked = await call('check_sandbox_settings', {});

      expect(checked.username).toBe('alice');
      expect((checked.findings as SandboxSettingsFinding[]).map((f) => f.class)).toEqual(['blocks', 'info']);
      expect(inspected.map((opts) => opts.projectPath)).toEqual([PROJECT_DIR]);
      expect(await items()).toHaveLength(1);
    });

    it('check_sandbox_settings records weaker findings, as an embedded check', async () => {
      const { call } = await mcp();
      findings = [weaker];

      await call('check_sandbox_settings', {});

      expect(await items()).toHaveLength(1);
    });

    it("check_sandbox_settings refuses another session's id", async () => {
      const { call } = await mcp();

      expect(await call('check_sandbox_settings', { sessionId: 'someone-else' })).toHaveProperty('error');
    });
  });

  describe('SandboxSettingsCheck', () => {
    const subject = () => sessionSettingsSubject({ id: 's1', createdBy: alice }, 'alice');

    it('records an inspection the caller made without reading again', async () => {
      ctx.sandboxSettingsCheck.reportInspection('embedded', subject(), inspectionOf([weaker]));
      await ctx.sandboxSettingsCheck.settled();

      expect(await items()).toHaveLength(1);
      expect(inspected).toEqual([]);
    });

    it('an on-demand check returns every finding and writes the item before it returns', async () => {
      findings = [blocking];
      const info = sandboxSettingsFinding('info', { file: USER_FILE, layer: 'user', problem: 'p', fix: 'f' });
      findings.push(info);

      expect(await ctx.sandboxSettingsCheck.check('embedded', subject(), PROJECT_DIR)).toEqual([blocking, info]);
      expect(await items()).toHaveLength(1);
    });

    it('a reader that throws in the background is logged, not raised', async () => {
      let reports = 0;
      const check = new SandboxSettingsCheck({
        notifier: { report: async () => void reports++ },
        inspect: async () => {
          throw new Error('reader exploded');
        },
      });

      check.checkInBackground('other', { subject: subject() });
      await check.settled();
      expect(reports).toBe(0);
    });

    it('takes a session owner and the initiator as the acting user', () => {
      expect(sessionSettingsSubject({ id: 's', createdBy: 'shared', initiatedBy: 'bob' }, 'team')).toEqual({
        username: 'team',
        sessionId: 's',
        sessionOwnerUserId: 'shared',
        actingUserId: 'bob',
      });
    });
  });
});
