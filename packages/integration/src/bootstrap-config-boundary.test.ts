/**
 * Boundary test: an endpoint the bootstrap config created works on the shipping receive path.
 *
 * Real `AppContext` (real SQLite, real `RepositoryManager`, real endpoint repository) -> `runBootstrap`
 * with the config and the secret read from real files -> the real `POST /webhooks/in/:id` route. The
 * route accepts a request signed with the file's secret and refuses one signed with another secret.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';

import { setupTestEnvironment, cleanupTestEnvironment, getTestConfigDir } from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { v2Body } from '@agent-console/server/src/__tests__/utils/inbound-webhook-body';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppBindings, AppContext } from '@agent-console/server/src/app-context';
import { webhooks } from '@agent-console/server/src/routes/webhooks';
import { runBootstrap } from '@agent-console/server/src/services/bootstrap/apply';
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
