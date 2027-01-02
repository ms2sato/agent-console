/**
 * When settings are checked (Issue #2440): each trigger writes the TODO item
 * once, and a failing or slow check never fails or delays what triggered it.
 * Real SQLite and the context's own notifier through `createTestContext`; only
 * the settings reader and the PTY are faked.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  sandboxSettingsFinding,
  inspectClaudeSettingsLayer,
  SandboxSettingsError,
  type SandboxSettingsFinding,
} from '@agent-console/shared';
import { Hono } from 'hono';
import { vol } from 'memfs';
import { setupMemfs, cleanupMemfs, createMockGitRepoFiles } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createTestContext, shutdownAppContext, type AppContext } from '../../app-context.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import { createMcpApp } from '../../mcp/mcp-server.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { deleteWorktree } from '../worktree-deletion-service.js';
import { createWorktreeWithSession } from '../worktree-creation-service.js';
import { assertBashPermissionAllowed, BashPolicyUnresolvedError } from '../caller-command-execution.js';
import {
  resolveEmbeddedAgentSandboxConfig,
  type inspectEmbeddedAgentSandboxConfig,
} from '../embedded-agent-sandbox-config.js';
import { REINSPECTION_QUIET_MS, SandboxSettingsCheck, sessionSettingsSubject } from '../sandbox-settings-check.js';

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
  sandboxEnabledBySettings: false,
});

describe('settings checks', () => {
  let ctx: AppContext;
  let findings: SandboxSettingsFinding[];
  /** What activation's read of the settings finds, when it differs from `findings`. */
  let atActivation: SandboxSettingsFinding[] | null;
  /** When set, every read waits for it. */
  let held: Promise<void> | null;
  /** When set, activation resolves through this instead of the fake above. */
  let activationResolver: typeof resolveEmbeddedAgentSandboxConfig | null;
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
    atActivation = null;
    held = null;
    activationResolver = null;
    inspected = [];
    ctx = await createTestContext({
      ptyProvider: createMockPtyFactory().provider,
      inspectSandboxSettingsFn: inspect,
      // Activation's one read of the settings, as the real resolver reports it.
      resolveSandboxConfigFn: async (opts) => {
        if (activationResolver) return activationResolver(opts);
        opts.onInspection?.(inspectionOf(atActivation ?? findings));
        throw new SandboxSettingsError(atActivation ?? findings);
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
    await ctx.sessionManager.pauseSession(session.id, 'user');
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

    it('nothing of a broken file reaches the refusal, the item or the check result', async () => {
      const { call, sessionId, workerId } = await mcp();
      findings = inspectClaudeSettingsLayer(
        '{"env": SECRETMARKER}',
        { slashAnchorDir: '/home/alice/.claude', homeDir: '/home/alice', cwd: PROJECT_DIR },
        { kind: 'user', filePath: USER_FILE },
      ).findings;

      const refused = await call('run_process', { command: 'echo hi', sessionId, workerId });
      await ctx.sandboxSettingsCheck.settled();
      const written = await items();
      const checked = await call('check_sandbox_settings', {});

      expect(refused.error).toContain('the file is not valid JSON: syntax error');
      expect(written).toHaveLength(1);
      expect(checked.findings).toHaveLength(1);
      expect(JSON.stringify([findings, refused, written, checked])).not.toContain('SECRETMARKER');
    });

    it('check_sandbox_settings answers a failure with a fixed sentence', async () => {
      const { call } = await mcp();
      const check = spyOn(ctx.sandboxSettingsCheck, 'check').mockRejectedValue(new Error('SECRETMARKER'));

      const result = await call('check_sandbox_settings', {});
      check.mockRestore();

      expect(result).toEqual({ error: 'The settings check failed; see the server log.' });
    });

    it('a tokenless run_process on a dormant embedded worker writes the item an activation writes', async () => {
      // The real resolver over memfs for both paths; only the OS-user lookup is faked.
      const resolve: typeof resolveEmbeddedAgentSandboxConfig = (opts) =>
        resolveEmbeddedAgentSandboxConfig({
          ...opts,
          lookupOsUserFn: async () => ({ uid: 1234, homeDir: '/home/alice' }),
          osSandbox: true,
        });
      activationResolver = resolve;
      vol.mkdirSync('/home/alice/.claude', { recursive: true });
      vol.writeFileSync(
        USER_FILE,
        JSON.stringify({ sandbox: { enabled: 'yes' }, permissions: { ask: ['Read(~/private/**)'] } }),
      );
      const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
        { engine: 'claude-sdk', name: 'Stub', provider: { model: 'stub' } },
        alice,
      );
      const createWorker = async () => {
        const session = await ctx.sessionManager.createSession(
          { type: 'worktree', repositoryId, worktreeId: 'main', locationPath: PROJECT_DIR, embeddedAgentId: definition.id },
          { createdBy: alice },
        );
        await ctx.sandboxSettingsCheck.settled();
        return { sessionId: session.id, workerId: session.workers.find((w) => w.type === 'embedded-agent')!.id };
      };
      const activated = await createWorker();
      const dormant = await createWorker();

      await ctx.sessionManager.activateEmbeddedAgentWorker(activated.sessionId, activated.workerId);
      await ctx.sandboxSettingsCheck.settled();
      const [fromActivation] = await items();
      expect(fromActivation!.body).toContain('## Every command is refused');
      expect(fromActivation!.body).toContain('## Restrictions that agent-console does not enforce');
      await ctx.todoRepository.resolve(fromActivation!.id, { text: 'cleared by the test', resolvedByUserId: null });

      const app = new Hono().route(
        '',
        createMcpApp({ ...ctx, createWorktreeWithSession, deleteWorktree, resolveEmbeddedAgentSandboxConfigFn: resolve }),
      );
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
      const post = (body: unknown, mcpSessionId = '') =>
        app.request('/mcp', {
          method: 'POST',
          headers: { ...headers, ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}) },
          body: JSON.stringify(body),
        });
      const initialized = await post({
        jsonrpc: '2.0',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
        id: 1,
      });
      await post(
        { jsonrpc: '2.0', method: 'tools/call', params: { name: 'run_process', arguments: { command: 'echo hi', ...dormant } }, id: 2 },
        initialized.headers.get('mcp-session-id') ?? '',
      );
      await ctx.sandboxSettingsCheck.settled();

      const fromRunProcess = (await items()).filter((item) => item.id !== fromActivation!.id);
      expect(fromRunProcess.map(({ title, body }) => ({ title, body }))).toEqual([
        { title: fromActivation!.title, body: fromActivation!.body },
      ]);
    });

    it("check_sandbox_settings refuses another session's id", async () => {
      const { call } = await mcp();

      expect(await call('check_sandbox_settings', { sessionId: 'someone-else' })).toHaveProperty('error');
    });
  });

  describe("a refusal that replays an embedded worker's stored resolution", () => {
    const PROJECT_FILE = `${PROJECT_DIR}/.claude/settings.json`;
    const placeholder = sandboxSettingsFinding('blocks', {
      file: '~alice/.claude/settings.json',
      layer: 'user',
      problem: 'no home',
      fix: 'make one',
    });
    const inProject = sandboxSettingsFinding('blocks', {
      file: PROJECT_FILE,
      layer: 'project',
      problem: 'broken at activation',
      fix: 'mend the project',
    });

    /** An activated embedded worker that stored an unresolved policy, and a tokenless `run_process` on it. */
    async function replaying(stored: SandboxSettingsFinding[]) {
      atActivation = stored;
      findings = [];
      const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
        { engine: 'claude-sdk', name: 'Stub', provider: { model: 'stub' } },
        alice,
      );
      const session = await createSession();
      const workerId = (await ctx.sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: definition.id,
      }))!.id;
      await ctx.sessionManager.activateEmbeddedAgentWorker(session.id, workerId);
      await ctx.sandboxSettingsCheck.settled();

      const app = new Hono().route(
        '',
        createMcpApp({ ...ctx, createWorktreeWithSession, deleteWorktree }),
      );
      let mcpSessionId = '';
      let id = 0;
      const send = async (method: string, params: unknown) => {
        const response = await app.request('/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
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
      inspected = [];
      return async () =>
        JSON.parse(
          (
            await send('tools/call', {
              name: 'run_process',
              arguments: { command: 'echo hi', sessionId: session.id, workerId },
            })
          ).result.content[0].text,
        ) as { success: boolean; error: string };
    }

    const statuses = async () => (await items()).map((item) => [item.title.split(': ')[1], item.status]);

    it('does not retire the home-less placeholder', async () => {
      const refuse = await replaying([inProject]);
      await ctx.sandboxSettingsCheck.check('other', sessionSettingsSubject({ id: 's', createdBy: alice }, 'alice'), undefined);
      findings = [placeholder];
      await ctx.sandboxSettingsCheck.check('other', sessionSettingsSubject({ id: 's', createdBy: alice }, 'alice'), undefined);

      expect((await refuse()).success).toBe(false);
      await ctx.sandboxSettingsCheck.settled();

      expect(await statuses()).toContainEqual([placeholder.file, 'open']);
    });

    it('creates no item for a file that was fixed and whose item was resolved', async () => {
      const refuse = await replaying([inProject]);
      const [open] = await items();
      await ctx.todoRepository.resolve(open.id, { resolvedByUserId: alice });

      const refused = await refuse();
      await ctx.sandboxSettingsCheck.settled();

      // The worker's own refusal text still names what activation found.
      expect(refused.error).toStartWith(`Refused: ${PROJECT_FILE} cannot be applied`);
      expect(inspected.map((opts) => [opts.username, opts.projectPath])).toEqual([['alice', PROJECT_DIR]]);
      expect(await statuses()).toEqual([[PROJECT_FILE, 'done']]);
    });

    it('creates the item of a file that broke after activation, from a fresh read', async () => {
      const refuse = await replaying([inProject]);
      findings = [blocking];

      await refuse();
      await ctx.sandboxSettingsCheck.settled();

      const written = (await items()).find((item) => item.title.endsWith(USER_FILE));
      expect(written?.body).toContain('mend it');
    });

    it('reads once for a burst of refusals', async () => {
      const refuse = await replaying([inProject]);

      for (let attempt = 0; attempt < 20; attempt++) expect((await refuse()).success).toBe(false);
      await ctx.sandboxSettingsCheck.settled();

      expect(inspected).toHaveLength(1);
    });

    it('refuses the same way while the fresh read hangs', async () => {
      const refuse = await replaying([inProject]);
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));

      const refused = await refuse();

      expect(refused.success).toBe(false);
      expect(refused.error).toStartWith(`Refused: ${PROJECT_FILE} cannot be applied`);
      release();
      await ctx.sandboxSettingsCheck.settled();
    });

    it('refuses the same way when the fresh read throws', async () => {
      const refuse = await replaying([inProject]);
      held = Promise.reject(new Error('reader exploded'));
      held.catch(() => {});

      const refused = await refuse();
      await ctx.sandboxSettingsCheck.settled();

      expect(inspected).toHaveLength(1);
      expect(refused.success).toBe(false);
      expect(refused.error).toStartWith(`Refused: ${PROJECT_FILE} cannot be applied`);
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

    it('re-inspects a user and project once until the quiet time after it has passed', async () => {
      const expiries: Array<{ expire: () => void; ms: number }> = [];
      let reads = 0;
      let release!: () => void;
      const reading = new Promise<void>((resolve) => (release = resolve));
      const check = new SandboxSettingsCheck({
        notifier: { report: async () => {} },
        inspect: async () => {
          reads++;
          await reading;
          return inspectionOf([]);
        },
        scheduleExpiry: (expire, ms) => void expiries.push({ expire, ms }),
      });
      const request = (username = 'alice', projectPath = PROJECT_DIR) =>
        check.reinspectInBackground({ subject: { ...subject(), username }, projectPath });

      for (let attempt = 0; attempt < 20; attempt++) request();
      await until(() => reads === 1);
      // In flight: nothing is scheduled to expire yet.
      expect(expiries).toEqual([]);
      release();
      await check.settled();
      request();
      await check.settled();
      expect(reads).toBe(1);
      expect(expiries.map((expiry) => expiry.ms)).toEqual([REINSPECTION_QUIET_MS]);
      expect(REINSPECTION_QUIET_MS).toBeGreaterThanOrEqual(10_000);

      request('bob');
      request('alice', '/other');
      await check.settled();
      expect(reads).toBe(3);

      expiries[0].expire();
      request();
      await check.settled();
      expect(reads).toBe(4);
    });

    it('holds the quiet time after a re-inspection that failed too', async () => {
      let reads = 0;
      const check = new SandboxSettingsCheck({
        notifier: { report: async () => {} },
        inspect: async () => {
          reads++;
          throw new Error('reader exploded');
        },
        scheduleExpiry: () => {},
      });

      for (let attempt = 0; attempt < 2; attempt++) {
        check.reinspectInBackground({ subject: subject(), projectPath: PROJECT_DIR });
        await check.settled();
      }
      expect(reads).toBe(1);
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
