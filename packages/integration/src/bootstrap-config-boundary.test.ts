/**
 * Boundary test: an endpoint the bootstrap config created works on the shipping receive path.
 *
 * Real `AppContext` (real SQLite, real `RepositoryManager`, real endpoint repository) -> `runBootstrap`
 * with the config and the secret read from real files -> the real `POST /webhooks/in/:id` route. The
 * route accepts a request signed with the file's secret and refuses one signed with another secret.
 *
 * And a restart prompt reaches the shipping delivery seam: the session pass over a real `SessionManager`
 * with a running bound session, the real ports and notification outbox, and a mock PTY.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';

import { setupTestEnvironment, cleanupTestEnvironment, getTestConfigDir } from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyFactory, createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { v2Body } from '@agent-console/server/src/__tests__/utils/inbound-webhook-body';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppBindings, AppContext } from '@agent-console/server/src/app-context';
import { webhooks } from '@agent-console/server/src/routes/webhooks';
import { runBootstrap } from '@agent-console/server/src/services/bootstrap/apply';
import { runBootstrapSessions } from '@agent-console/server/src/services/bootstrap/apply-sessions';
import { loadBootstrapConfig } from '@agent-console/server/src/services/bootstrap/config';
import { createBootstrapSessionDeps } from '@agent-console/server/src/services/bootstrap/session-ports';
import { createWorktreeWithSession } from '@agent-console/server/src/services/worktree-creation-service';
import { SqliteBootstrapBindingRepository } from '@agent-console/server/src/repositories/sqlite-bootstrap-binding-repository';

const TEST_REPO_PATH = '/test/bootstrap-repo';
const ENDPOINT_ID = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
const FILE_SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const OTHER_SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;

const CONFIG_TEXT = `version: 1
repositories:
  - key: app
    path: ${TEST_REPO_PATH}
inboundWebhooks:
  - id: ${ENDPOINT_ID}
    repository: app
    label: alerts
    instruction: Handle the alert
    secretFile: /run/secrets/alerts
`;

function sign(secret: string, id: string, ts: string, body: string): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')}`;
}

describe('Bootstrap config: the created endpoint on the real receive route', () => {
  let ctx: AppContext;
  let app: Hono<AppBindings>;
  let reads: Record<string, string>;

  beforeEach(async () => {
    await setupTestEnvironment();
    ctx = await createTestContext({ ptyProvider: createMockPtyProvider() });
    setupMemfs({
      [`${getTestConfigDir()}/.keep`]: '',
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
    });
    reads = { '/etc/bootstrap.yaml': CONFIG_TEXT, '/run/secrets/alerts': `${FILE_SECRET}\n` };
    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', ctx);
      await next();
    });
    app.route('/webhooks', webhooks);
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  async function bootstrap(): Promise<void> {
    await runBootstrap({
      file: '/etc/bootstrap.yaml',
      dryRun: false,
      repositories: ctx.repositoryManager,
      bindings: new SqliteBootstrapBindingRepository(ctx.db),
      endpoints: ctx.inboundWebhookEndpointRepository,
      readTextFile: async (p) => {
        const text = reads[p];
        if (text === undefined) throw new Error('ENOENT');
        return text;
      },
    });
  }

  async function post(secret: string, webhookId: string) {
    const body = JSON.stringify(v2Body({ message: 'hello' }));
    const ts = String(Math.floor(Date.now() / 1000));
    return app.request(`/webhooks/in/${ENDPOINT_ID}`, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': ts,
        'webhook-signature': sign(secret, webhookId, ts, body),
      },
    });
  }

  it('creates the repository and the endpoint, accepts the file secret and refuses another', async () => {
    await bootstrap();

    const repos = ctx.repositoryManager.getAllRepositories();
    expect(repos.map((r) => r.path)).toEqual([TEST_REPO_PATH]);
    const endpoint = await ctx.inboundWebhookEndpointRepository.findWithSecretById(ENDPOINT_ID);
    expect(endpoint?.repositoryId).toBe(repos[0]!.id);

    expect((await post(FILE_SECRET, 'Ev-good')).status).toBe(200);
    expect((await post(OTHER_SECRET, 'Ev-bad')).status).toBe(401);
  });

  it('a second start changes nothing', async () => {
    await bootstrap();
    const reposBefore = await ctx.db.selectFrom('repositories').selectAll().execute();
    const endpointsBefore = await ctx.db.selectFrom('inbound_webhook_endpoints').selectAll().execute();
    const bindingsBefore = await ctx.db.selectFrom('bootstrap_bindings').selectAll().execute();

    await bootstrap();

    expect(await ctx.db.selectFrom('repositories').selectAll().execute()).toEqual(reposBefore);
    expect(await ctx.db.selectFrom('inbound_webhook_endpoints').selectAll().execute()).toEqual(endpointsBefore);
    expect(await ctx.db.selectFrom('bootstrap_bindings').selectAll().execute()).toEqual(bindingsBefore);
    expect((await post(FILE_SECRET, 'Ev-again')).status).toBe(200);
  });
});

describe('Bootstrap config: the restart prompt on the real delivery seam', () => {
  const RESTART = 'RESTART-PROMPT-BOUNDARY-TEXT';
  const SUMMARY =
    'Operator instruction from the bootstrap config (prompts.onRestart), sent because the server restarted. Carry out the instruction in prompt.';
  const ptyFactory = createMockPtyFactory();
  let ctx: AppContext;

  beforeEach(async () => {
    await setupTestEnvironment();
    ptyFactory.reset();
    ctx = await createTestContext({ ptyProvider: ptyFactory.provider });
    setupMemfs({
      [`${getTestConfigDir()}/.keep`]: '',
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
    });
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  /** A running session bound under `watch`, and a way to run the session pass over it with a given prompt. */
  async function boundSession() {
    const owner = ctx.userMode.authenticate(() => undefined)!;
    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: TEST_REPO_PATH, agentId: 'claude-code' },
      { createdBy: owner.id },
    );
    const bindings = new SqliteBootstrapBindingRepository(ctx.db);
    await bindings.create({ kind: 'session', key: 'watch', resourceId: session.id, now: new Date().toISOString() });

    return async (prompt: string) => {
      const loaded = await loadBootstrapConfig('/cfg.yaml', async () =>
        JSON.stringify({
          version: 1,
          repositories: [{ key: 'app', path: TEST_REPO_PATH }],
          sessions: [{ key: 'watch', repository: 'app', branch: 'ops/watch', prompts: { onRestart: prompt } }],
        }),
      );
      if (!loaded.ok) throw new Error(`fixture rejected: ${loaded.reason}`);
      const logs: Array<{ obj: object; msg: string }> = [];
      const record = (obj: object, msg: string) => void logs.push({ obj, msg });

      await runBootstrapSessions({
        handoff: {
          config: loaded.config,
          dryRun: false,
          repositories: new Map([['app', { decision: 'exists', resourceId: 'unused-for-an-existing-session' }]]),
        },
        multiUser: false,
        deps: createBootstrapSessionDeps({
          bindings,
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
        logger: { info: record, warn: record, error: record },
      });
      return logs.find((l) => l.msg === 'Bootstrap: exists')?.obj;
    };
  }

  const storedRows = () => ctx.db.selectFrom('deferred_worker_notifications').selectAll().execute();
  const typedNotices = () =>
    ptyFactory.instances.flatMap((pty) => pty.writtenData).filter((data) => data.includes('[internal:'));

  // Mutation (M1): sending `internal-message` with a path instead of the new kind (session-ports.ts) fails
  // this test, "a prompt still waiting from an earlier start is replaced, not sent twice", and, in
  // embedded-agent-restart-prompt-notification-boundary.test.ts, "a restart prompt sent through the bootstrap
  // port reaches the worker as a user message holding the text".
  it('a running bound session gets exactly one internal-restart-prompt notification holding the text', async () => {
    const pass = await boundSession();

    expect(await pass(RESTART)).toMatchObject({ restartPromptQueued: true });

    const rows = await storedRows();
    const typed = typedNotices();
    expect(rows.length + typed.length).toBe(1);
    const notice = typed[0] ?? rows[0]!.params_json;
    expect(notice).toContain('internal:restart-prompt');
    expect(notice).toContain('bootstrap');
    expect(notice).toContain(SUMMARY);
    expect(notice).toContain(RESTART);
    expect(notice).not.toContain('/messages/');
  });

  // Mutation (M2): dropping `replaceSourceId` from the notice in session-ports.ts fails this test, "a prompt
  // still waiting from an earlier start is replaced, not sent twice".
  it('a prompt still waiting from an earlier start is replaced, not sent twice', async () => {
    const pass = await boundSession();
    await pass('EARLIER-START-PROMPT');
    // Presence control: the earlier notice is waiting, not typed, so there is something to replace.
    expect(await storedRows()).toHaveLength(1);
    expect(typedNotices()).toEqual([]);

    await pass(RESTART);

    const rows = await storedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('internal-restart-prompt');
    expect(rows[0]!.source_id).toBe('bootstrap:onRestart:watch');
    expect(rows[0]!.params_json).toContain(RESTART);
    expect(typedNotices()).toEqual([]);
  });
});
