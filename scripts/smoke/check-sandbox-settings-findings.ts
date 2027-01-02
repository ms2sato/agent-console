#!/usr/bin/env bun
/**
 * Real-environment smoke for sandbox settings findings (Issue #2440; spec:
 * docs/design/embedded-agent-os-sandbox.md, "Settings findings"): an OS user
 * whose `~/.claude/settings.json` has a trailing comma logs in and starts an
 * embedded session.
 *
 * Usage (inside the verification container, as the service user):
 *   bun scripts/smoke/check-sandbox-settings-findings.ts <username> [password]
 *
 *   username  a test account listed in /etc/agent-console-verification-accounts
 *   password  defaults to `<username>-password`, the verification image's own
 *
 * With no arguments it prints the usage line and SKIPS (exit 0).
 *
 * What it asserts:
 *   1. the login makes exactly one TODO item, assigned to that user, naming the
 *      file, the line and the column; the session creation and the worker's
 *      activation add no second one;
 *   2. a real `Bash` call of the embedded worker is refused with a text that
 *      names the file, the trailing comma and the fix, and does not run;
 *   3. after the file is fixed, the next check (another login) resolves the
 *      item;
 *   4. control for (2): a new worker's same `touch`, into the same directory,
 *      now runs, so the marker was absent because of the settings.
 *
 * It overwrites the user's `~/.claude/settings.json` and restores it (and
 * removes the file or directory it created), also on SIGINT. It refuses to run
 * where the verification image's account list does not name the user.
 *
 * Real: `POST /api/auth/login` with `pamtester`, `POST /api/sessions`,
 * `GET /api/todos`, `MultiUserMode`, the elevated reads of the settings files,
 * the elevated embedded-agent subprocess and its `Bash` tool.
 *
 * Recorded proxies (pre-pr-completeness.md Q13), none inside the chain under
 * test: an in-process `AppContext` on a disposable data root (not the image's
 * running server); a loopback stub as the model provider, so nothing is billed;
 * the worker is activated and messaged through `SessionManager`, not the
 * WebSocket.
 *
 * Exit codes: 0 passed or skipped; 1 an assertion failed or the user's files
 * were not restored; 2 the smoke could not run.
 */
import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import type { AppContext } from '../../packages/server/src/app-context.js';
import type { UserRepository } from '../../packages/server/src/repositories/user-repository.js';
import type { Todo } from '../../packages/shared/src/schemas/todo.js';

const USAGE = 'usage: bun scripts/smoke/check-sandbox-settings-findings.ts <username> [password]';
const ACCOUNT_LIST = '/etc/agent-console-verification-accounts';
const SETTINGS_TODO_ID_PREFIX = 'sandbox-settings:';
const WAIT_MS = 60_000;

const BROKEN_SETTINGS = '{\n  "permissions": {\n    "deny": ["Bash(rm:*)"],\n  }\n}\n';
const COMMA_LINE = 3;
const COMMA_COLUMN = BROKEN_SETTINGS.split('\n')[COMMA_LINE - 1].length;
const FIXED_SETTINGS = '{\n  "permissions": {\n    "deny": ["Bash(rm:*)"]\n  }\n}\n';

class SmokeSetupError extends Error {}

const failures: string[] = [];

function check(cond: boolean, label: string, seen: unknown): void {
  const text = JSON.stringify(seen) ?? String(seen);
  const shown = text.length > 500 ? `${text.slice(0, 500)}...` : text;
  console.log(`  ${cond ? 'OK  ' : 'FAIL'}  ${label} (observed: ${shown})`);
  if (!cond) failures.push(label);
}

async function withDeadline<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SmokeSetupError(`${what} did not finish in ${WAIT_MS}ms`)), WAIT_MS);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

const sseEvent = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;

/** One `Bash` call, then (once its result is in the history) a final text. */
function stubResponse(command: string, hasToolResult: boolean): Response {
  const delta = hasToolResult
    ? { content: 'done' }
    : { tool_calls: [{ index: 0, id: 'call_0', function: { name: 'Bash', arguments: JSON.stringify({ command }) } }] };
  const body =
    sseEvent({ choices: [{ delta, finish_reason: null }] }) +
    sseEvent({ choices: [{ delta: {}, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] }) +
    'data: [DONE]\n\n';
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (args.length === 0) {
    console.log(`SKIP: no target user. ${USAGE}`);
    return;
  }
  const [username, password = `${args[0]}-password`] = args;
  if (args.length > 2 || !/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) {
    console.error(USAGE);
    process.exit(2);
  }
  const accounts = existsSync(ACCOUNT_LIST) ? readFileSync(ACCOUNT_LIST, 'utf-8').split('\n') : [];
  if (!accounts.includes(username) || username === os.userInfo().username) {
    console.error(
      `Cannot run: '${username}' must be an account listed in ${ACCOUNT_LIST} and not the invoking user. ` +
        'This smoke rewrites that account\'s ~/.claude/settings.json; run it in the verification container.',
    );
    process.exit(2);
  }

  process.env.AUTH_MODE = 'multi-user';
  process.chdir('/');

  // Deferred: these read the environment set above when they are loaded.
  const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
  const { api } = await import('../../packages/server/src/routes/api.js');
  const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
  const { inspectEmbeddedAgentSandboxConfig } = await import(
    '../../packages/server/src/services/embedded-agent-sandbox-config.js'
  );
  const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
  const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');
  const { MultiUserMode } = await import('../../packages/server/src/services/user-mode.js');
  const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
  const { runAsUser, shellEscape } = await import('../../packages/server/src/services/privilege-elevation.js');
  const honoEntry = Bun.resolveSync('hono', path.join(import.meta.dir, '../../packages/server/src'));
  const { Hono } = (await import(honoEntry)) as typeof import('../../packages/server/node_modules/hono');

  const asUser = async (command: string, stdin?: string): Promise<string> => {
    const result = await runAsUser({ username, command, stdin, timeoutMs: WAIT_MS });
    if (result.timedOut || result.exitCode !== 0) {
      throw new SmokeSetupError(`as ${username}: ${command} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
    return result.stdout;
  };

  // The account's files as they are now, restored byte for byte at the end.
  const home = (await asUser('printf %s "$HOME"')).trim();
  const settingsDir = `${home}/.claude`;
  const settingsFile = `${settingsDir}/settings.json`;
  const exists = async (target: string): Promise<boolean> =>
    (await asUser(`if [ -e ${shellEscape(target)} ]; then echo yes; else echo no; fi`)).trim() === 'yes';
  const hadDir = await exists(settingsDir);
  const original = (await exists(settingsFile)) ? (await asUser(`base64 -- ${shellEscape(settingsFile)}`)).trim() : null;

  const writeSettings = (content: string) =>
    asUser(`mkdir -p -- ${shellEscape(settingsDir)} && cat > ${shellEscape(settingsFile)}`, content);

  const restoreAccount = async (): Promise<void> => {
    if (original !== null) {
      await asUser(`base64 -d > ${shellEscape(settingsFile)}`, original);
      const now = (await asUser(`base64 -- ${shellEscape(settingsFile)}`)).trim();
      check(now === original, `${settingsFile} restored to its original content`, now === original);
      return;
    }
    await asUser(`rm -f -- ${shellEscape(settingsFile)}`);
    if (!hadDir && (await exists(settingsDir))) await asUser(`rmdir -- ${shellEscape(settingsDir)}`);
    check(!(await exists(hadDir ? settingsFile : settingsDir)), 'the files this smoke created are removed', home);
  };

  let ctx: AppContext | undefined;
  let appServer: ReturnType<typeof Bun.serve> | undefined;
  let stubServer: ReturnType<typeof Bun.serve> | undefined;
  let configDir: string | undefined;
  let workDir: string | undefined;
  let prevUmask: number | undefined;
  const sessionIds: string[] = [];

  let cleanupRun: Promise<void> | undefined;
  const cleanup = (): Promise<void> =>
    (cleanupRun ??= (async () => {
      const step = async (what: string, work: () => Promise<unknown> | unknown): Promise<void> => {
        try {
          await work();
        } catch (err) {
          check(false, `cleanup: ${what}`, err instanceof Error ? err.message : String(err));
        }
      };
      for (const id of sessionIds) await step(`delete session ${id}`, () => ctx?.sessionManager.forceDeleteSession(id));
      await step('restore the account', restoreAccount);
      await step('settle the settings checks', () => ctx && withDeadline('the settings checks', ctx.sandboxSettingsCheck.settled()));
      await step('shut the context down', () => ctx && shutdownAppContext(ctx));
      await step('stop the servers', () => {
        appServer?.stop(true);
        stubServer?.stop(true);
      });
      if (prevUmask !== undefined) process.umask(prevUmask);
      for (const dir of [configDir, workDir]) {
        if (dir) await step(`remove ${dir}`, () => rm(dir, { recursive: true, force: true }));
      }
    })());
  process.on('SIGINT', () => {
    void cleanup().then(() => process.exit(130));
  });

  try {
    const homeResult = await createDisposableMultiUserHome('ac-settings-findings-home-');
    if (!homeResult.ok) throw new SmokeSetupError(homeResult.reason);
    configDir = homeResult.path;
    prevUmask = homeResult.prevUmask;
    process.env.AGENT_CONSOLE_HOME = configDir;

    // The target user must read this directory (its project settings are looked
    // up there, and a permission error would be a second finding) and write the
    // marker into it (else the marker's absence would say nothing).
    workDir = await mkdtemp(path.join(os.tmpdir(), 'ac-settings-findings-cwd-'));
    await chmod(workDir, 0o1777);

    const apiKeyRef = 'smoke-settings-findings-key';
    await writeFile(path.join(configDir, 'provider-keys.json'), JSON.stringify({ [apiKeyRef]: `fake-${randomUUID()}` }), {
      mode: 0o600,
    });

    // The login route writes users through the user mode; it must be the same
    // repository the context reads, which only exists after the context does.
    const users = (): UserRepository => {
      if (!ctx) throw new SmokeSetupError('the context is not built yet');
      return ctx.userRepository;
    };
    const lateUsers: UserRepository = {
      upsertByOsUid: (...a) => users().upsertByOsUid(...a),
      findById: (...a) => users().findById(...a),
      findAll: () => users().findAll(),
      findByUsername: (...a) => users().findByUsername(...a),
      getOsUidById: (...a) => users().getOsUidById(...a),
      refreshOsIdentity: (...a) => users().refreshOsIdentity(...a),
      getPreferences: (...a) => users().getPreferences(...a),
      setPreferences: (...a) => users().setPreferences(...a),
    };
    const userMode = await MultiUserMode.create(bunPtyProvider, lateUsers);

    let mcpBaseUrl = '';
    // The test context reads no settings unless a reader is passed.
    ctx = await createTestContext({
      userMode,
      getMcpBaseUrl: () => mcpBaseUrl,
      inspectSandboxSettingsFn: inspectEmbeddedAgentSandboxConfig,
    });
    const context = ctx;

    const app = new Hono<import('../../packages/server/src/app-context.js').AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', context);
      await next();
    });
    app.route('/api', api);
    app.route(
      '',
      createMcpApp({
        isManagedSession: () => false,
        sessionManager: context.sessionManager,
        repositoryManager: context.repositoryManager,
        agentManager: context.agentManager,
        agentDirectory: context.agentDirectory,
        timerManager: context.timerManager,
        conditionalWakeupManager: context.conditionalWakeupManager,
        interactiveProcessManager: context.interactiveProcessManager,
        worktreeService: context.worktreeService,
        annotationService: context.annotationService,
        interSessionMessageService: context.interSessionMessageService,
        suggestSessionMetadata: context.suggestSessionMetadata,
        createWorktreeWithSession,
        deleteWorktree,
        userRepository: context.userRepository,
        artifactRepository: context.artifactRepository,
        bookmarkRepository: context.bookmarkRepository,
        broadcastToApp: context.broadcastToApp,
        fetchPullRequestUrl: context.fetchPullRequestUrl,
        findOpenPullRequest: context.findOpenPullRequest,
        mcpTokenRegistry: context.mcpTokenRegistry,
        sandboxSettingsCheck: context.sandboxSettingsCheck,
      }),
    );
    appServer = Bun.serve({ fetch: app.fetch, port: 0 });
    mcpBaseUrl = `http://localhost:${appServer.port}/mcp`;

    const touch = (marker: string) => `touch ${shellEscape(marker)}`;
    const refusedMarker = path.join(workDir, 'refused-marker');
    const controlMarker = path.join(workDir, 'control-marker');
    let command = touch(refusedMarker);
    stubServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as { messages?: Array<{ role?: string }> };
        return stubResponse(command, (body.messages ?? []).some((m) => m.role === 'tool'));
      },
    });

    let cookie = '';
    const request = async (method: string, url: string, body?: unknown): Promise<Response> =>
      app.request(url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async <T>(method: string, url: string, status: number, body?: unknown): Promise<T> => {
      const res = await request(method, url, body);
      if (res.status !== status) {
        throw new SmokeSetupError(`${method} ${url} answered ${res.status}: ${await res.text()}`);
      }
      return (await res.json()) as T;
    };
    const settled = () => withDeadline('the settings checks', context.sandboxSettingsCheck.settled());

    /** Logs in through the real route and waits for the checks that started. */
    const login = async (): Promise<string> => {
      cookie = '';
      const res = await request('POST', '/api/auth/login', { username, password });
      if (res.status !== 200) throw new SmokeSetupError(`login of ${username} answered ${res.status}`);
      cookie = /auth_token=[^;]+/.exec(res.headers.get('set-cookie') ?? '')?.[0] ?? '';
      if (!cookie) throw new SmokeSetupError('login set no auth_token cookie');
      await settled();
      return ((await res.json()) as { user: { id: string } }).user.id;
    };

    const settingsItems = async (): Promise<Todo[]> =>
      (await json<{ todos: Todo[] }>('GET', '/api/todos?scope=global', 200)).todos.filter((t) =>
        t.id.startsWith(SETTINGS_TODO_ID_PREFIX),
      );

    console.log('==> a settings file with a trailing comma, then login');
    await writeSettings(BROKEN_SETTINGS);
    const userId = await login();
    const [item, ...others] = await settingsItems();
    if (!item) throw new Error('the login made no settings TODO item');
    check(others.length === 0, 'exactly one settings TODO item', 1 + others.length);
    check(item.assigneeUserId === userId, 'it is assigned to the user', item.assigneeUserId);
    check(item.status === 'open', 'it is open', item.status);
    check(item.title.includes(settingsFile), 'its title names the file', item.title);
    check(
      item.body.includes(`line ${COMMA_LINE}, column ${COMMA_COLUMN}`),
      'its body names the line and column of the trailing comma',
      item.body,
    );

    const { embeddedAgent } = await json<{ embeddedAgent: { id: string } }>('POST', '/api/embedded-agents', 201, {
      name: `settings-findings-smoke-${process.pid}`,
      engine: 'openai-api',
      enabledTools: ['Bash'],
      provider: { baseUrl: `http://127.0.0.1:${stubServer.port}/v1`, model: 'smoke-model', apiKeyRef },
    });

    /** A new embedded session, one turn, and that turn's `Bash` result. */
    const runBash = async (): Promise<{ ok: unknown; result: unknown }> => {
      const { session } = await json<{ session: { id: string; workers: Array<{ id: string; type: string }> } }>(
        'POST',
        '/api/sessions',
        201,
        { type: 'quick', locationPath: workDir, embeddedAgentId: embeddedAgent.id },
      );
      sessionIds.push(session.id);
      const worker = session.workers.find((w) => w.type === 'embedded-agent');
      if (!worker) throw new SmokeSetupError('the session has no embedded-agent worker');

      const events = async (): Promise<Array<Record<string, unknown>>> => {
        const history = await context.sessionManager.getWorkerOutputHistory(session.id, worker.id);
        return (history?.data ?? '').split('\n').flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
      };
      const waitFor = async (what: string, type: string): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + WAIT_MS;
        while (Date.now() < deadline) {
          const seen = await events();
          const failed = seen.find((e) => e.type === 'fatal' || e.type === 'turn-error');
          if (failed) throw new SmokeSetupError(`${what}: ${JSON.stringify(failed)}`);
          const found = seen.find((e) => e.type === type);
          if (found) return found;
          await Bun.sleep(200);
        }
        throw new SmokeSetupError(`${what} did not happen in ${WAIT_MS}ms`);
      };

      await context.sessionManager.activateEmbeddedAgentWorker(session.id, worker.id);
      await waitFor('the worker becoming ready', 'ready');
      const sent = await context.sessionManager.sendEmbeddedAgentUserMessage(session.id, worker.id, 'run it');
      if (!sent.ok) throw new SmokeSetupError(`the message was not accepted: ${JSON.stringify(sent)}`);
      const toolResult = await waitFor('the Bash call', 'tool-result');
      await settled();
      return { ok: toolResult.ok, result: toolResult.result };
    };

    console.log('==> an embedded session and a real Bash call');
    const refused = await runBash();
    const text = typeof refused.result === 'string' ? refused.result : '';
    check(refused.ok === false, 'the Bash call failed', refused.ok);
    check(text.startsWith(`Refused: ${settingsFile} cannot be applied`), 'the refusal names the file', text);
    check(text.includes(`a trailing comma at ${COMMA_LINE}:${COMMA_COLUMN}`), 'the refusal names the defect', text);
    check(text.includes('Fix: Make the file plain JSON: remove the trailing commas.'), 'the refusal gives the fix', text);
    check(!existsSync(refusedMarker), 'the command did not run', refusedMarker);
    const afterSession = await settingsItems();
    check(
      afterSession.length === 1 && afterSession[0].id === item.id && afterSession[0].status === 'open',
      'the session and the activation added no second item, and it is still open',
      afterSession.map((t) => [t.id, t.status]),
    );

    console.log('==> fix the file, then the next check');
    await writeSettings(FIXED_SETTINGS);
    await login();
    const afterFix = await settingsItems();
    check(
      afterFix.length === 1 && afterFix[0].id === item.id && afterFix[0].status === 'done',
      'the item is resolved (done), and it is still the only one',
      afterFix.map((t) => [t.id, t.status]),
    );

    console.log('==> control: the same command in a new session, with the fixed file');
    command = touch(controlMarker);
    const allowed = await runBash();
    check(allowed.ok === true, 'the Bash call succeeded', allowed);
    check(existsSync(controlMarker), 'the command ran and could write the marker', controlMarker);
  } finally {
    await cleanup();
  }
}

if (import.meta.main) {
  main()
    .then(() => {
      console.log(failures.length === 0 ? '\nPASSED' : `\nFAILED: ${failures.join('; ')}`);
      // Explicit: the context can leave handles open.
      process.exit(failures.length === 0 ? 0 : 1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(err instanceof SmokeSetupError ? 2 : 1);
    });
}
