/**
 * Server-to-client boundary test: a multi-user login checks the user's
 * settings. Exercises the real `POST /api/auth/login` with the real
 * `MultiUserMode` -> the background settings check with the REAL reader ->
 * `SandboxSettingsNotifier` -> real `SqliteTodoRepository` -> the `/api/todos`
 * handler and the `todos-updated` broadcast.
 *
 * The credential check and the OS lookup are substituted, upstream of the
 * chain under test: the `pamtester`, `id` and `getent` subprocesses are faked.
 * The login name is the server process's own user, so the reader reads the
 * settings without elevation. `scripts/smoke/check-sandbox-settings-findings.ts`
 * is the real-credential tier, with a separate account and elevated reads.
 *
 * happy-dom drops `set-cookie` from every `Response` in this package, so the
 * token for reading the items comes from a second, direct call of the same
 * `MultiUserMode.login`. It does not pass the route, so it starts no check.
 *
 * Linux only: other platforms check credentials with other commands.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as os from 'node:os';
import * as v from 'valibot';

import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import {
  createTestApp,
  setupTestEnvironment,
  cleanupTestEnvironment,
} from '@agent-console/server/src/__tests__/test-utils';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { inspectEmbeddedAgentSandboxConfig } from '@agent-console/server/src/services/embedded-agent-sandbox-config';
import { MultiUserMode } from '@agent-console/server/src/services/user-mode';
import { AUTH_COOKIE_NAME } from '@agent-console/server/src/lib/auth-constants';

import { AppServerMessageSchema, TodosListResponseSchema, type AppServerMessage } from '@agent-console/shared';

const HOME_DIR = '/home/settings-login';
const SETTINGS_FILE = `${HOME_DIR}/.claude/settings.json`;
const PASSWORD = 'login-password';

const realSpawn = Bun.spawn;

describe.skipIf(os.platform() !== 'linux')('Client-Server Boundary: settings findings on login', () => {
  const { username, uid } = os.userInfo();
  const originalAuthMode = process.env.AUTH_MODE;
  let ctx: AppContext;
  let broadcasts: AppServerMessage[];
  /** The command name of every subprocess started while the fake is installed. */
  let spawned: string[];
  let restoreSpawn: (() => void) | undefined;

  function fakeOsSubprocesses(): void {
    expect(Bun.spawn).toBe(realSpawn);
    const exited = (stdout: string) => ({
      stdout: new Response(stdout).body,
      stdin: { write: () => {}, end: () => {} },
      exited: Promise.resolve(0),
      kill: () => {},
    });
    const outputs: Record<string, string> = {
      pamtester: '',
      id: `${uid}\n`,
      getent: `${username}:x:${uid}:${uid}::${HOME_DIR}:/bin/bash\n`,
    };
    const spy = spyOn(Bun, 'spawn').mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      // The three faked commands are started in the array form.
      const first = args[0];
      const command = Array.isArray(first) ? String(first[0]) : '';
      spawned.push(command);
      return command in outputs ? exited(outputs[command]) : realSpawn(...args);
    }) as typeof Bun.spawn);
    restoreSpawn = () => {
      spy.mockRestore();
      expect(Bun.spawn).toBe(realSpawn);
    };
  }

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({ [`${process.env.AGENT_CONSOLE_HOME}/.keep`]: '' });
    process.env.AUTH_MODE = 'multi-user';
    broadcasts = [];
    spawned = [];
    ctx = await createTestContext({
      ptyProvider: createMockPtyProvider(),
      broadcastToApp: (msg) => void broadcasts.push(msg),
      inspectSandboxSettingsFn: inspectEmbeddedAgentSandboxConfig,
    });
    // It needs the context's user repository, so it is set after the context.
    ctx.userMode = await MultiUserMode.create(createMockPtyProvider(), ctx.userRepository);
  });

  afterEach(async () => {
    await ctx.sandboxSettingsCheck.settled();
    restoreSpawn?.();
    restoreSpawn = undefined;
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  async function loginWithSettings(settings: string) {
    setupMemfs({
      [`${process.env.AGENT_CONSOLE_HOME}/.keep`]: '',
      [SETTINGS_FILE]: settings,
    });
    const app = await createTestApp(ctx);
    fakeOsSubprocesses();

    const login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const { user } = (await login.json()) as { user: { id: string } };
    await ctx.sandboxSettingsCheck.settled();

    // Each of the three was used, and nothing else was started.
    expect([...new Set(spawned)].sort()).toEqual(['getent', 'id', 'pamtester']);

    const reader = await ctx.userMode.login(username, PASSWORD);
    // happy-dom also drops a `Cookie` given in the init of a request, so it is set afterwards.
    const request = new Request('http://localhost/api/todos');
    request.headers.set('cookie', `${AUTH_COOKIE_NAME}=${reader?.token}`);
    const res = await app.request(request);
    expect(res.status).toBe(200);

    return { userId: user.id, todos: v.parse(TodosListResponseSchema, await res.json()).todos };
  }

  const todoUpdates = () =>
    broadcasts.filter((msg) => msg.type === 'todos-updated').map((msg) => v.parse(AppServerMessageSchema, msg));

  it('records the broken user settings file and announces it', async () => {
    const { userId, todos } = await loginWithSettings('{ not json');

    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ scope: 'global', status: 'open', sessionId: null, assigneeUserId: userId });
    expect(todos[0].title).toContain(SETTINGS_FILE);
    expect(todoUpdates()).toEqual([{ type: 'todos-updated', sessionId: null }]);
  });

  it('records nothing while the user settings file is valid', async () => {
    const { todos } = await loginWithSettings('{}');

    expect(todos).toEqual([]);
    expect(todoUpdates()).toEqual([]);
  });
});
