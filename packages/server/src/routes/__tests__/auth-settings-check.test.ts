/**
 * The login trigger of the settings check (Issue #2440): a multi-user login
 * writes the TODO item once, and a failing or slow check never changes or
 * delays the response. Real SQLite and the context's own notifier through
 * `createTestContext`; only the settings reader and the PTY are faked.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { sandboxSettingsFinding, type SandboxSettingsFinding, type AuthUser } from '@agent-console/shared';
import { Hono } from 'hono';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { createTestContext, shutdownAppContext, type AppContext, type AppBindings } from '../../app-context.js';
import { onApiError } from '../../lib/error-handler.js';
import type { inspectEmbeddedAgentSandboxConfig } from '../../services/embedded-agent-sandbox-config.js';
import { auth } from '../auth.js';

const TEST_CONFIG_DIR = '/test/config';
const USER_FILE = '/home/alice/.claude/settings.json';

const blocking = sandboxSettingsFinding('blocks', { file: USER_FILE, layer: 'user', problem: 'broken', fix: 'mend it' });
const weaker = sandboxSettingsFinding('weaker', { file: USER_FILE, layer: 'user', problem: 'ignored ask', fix: 'deny' });

type Inspect = typeof inspectEmbeddedAgentSandboxConfig;

describe('settings check at multi-user login', () => {
  const originalAuthMode = process.env.AUTH_MODE;
  let ctx: AppContext;
  let findings: SandboxSettingsFinding[];
  let inspected: Parameters<Inspect>[0][];
  let alice: string;

  const inspect: Inspect = async (opts) => {
    inspected.push(opts);
    return {
      findings,
      config: null,
      checkedFiles: [USER_FILE],
      managedSettingsDropInDir: '/etc/claude-code/managed-settings.d',
      sandboxEnabledBySettings: false,
    };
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
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    resetProcessMock();
    findings = [];
    inspected = [];
    ctx = await createTestContext({
      ptyProvider: createMockPtyFactory().provider,
      inspectSandboxSettingsFn: inspect,
    });
    alice = (await ctx.userRepository.upsertByOsUid(1, 'alice', '/home/alice')).id;
  });

  afterEach(async () => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
    await shutdownAppContext(ctx);
    cleanupMemfs();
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
