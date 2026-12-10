import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Hono } from 'hono';
import type { AppBindings } from '../../app-context.js';
import { setupTestEnvironment, cleanupTestEnvironment, createTestApp } from '../../__tests__/test-utils.js';
import type { ConfigResponse, SkillDefinition } from '@agent-console/shared';
import type { MessageTemplateRepository } from '../../repositories/message-template-repository.js';
import type { InboundWebhookEndpointRepository } from '../../repositories/webhook-endpoint-repository.js';
import type { RepositoryManager } from '../../services/repository-manager.js';
import type { EmbeddedAgentManager } from '../../services/embedded-agent-manager.js';
import type { UserMode } from '../../services/user-mode.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import type { ArtifactRepository } from '../../repositories/artifact-repository.js';
import type { BookmarkRepository } from '../../repositories/bookmark-repository.js';
import { NotificationService } from '../../services/notification-service.js';
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import { serverConfig } from '../../lib/server-config.js';
import { createMockSystemCapabilities } from '../../__tests__/utils/mock-system-capabilities-helper.js';

describe('API route mounting', () => {
  let app: Hono<AppBindings>;

  beforeEach(async () => {
    await setupTestEnvironment();
    app = await createTestApp();
  });

  afterEach(async () => {
    await cleanupTestEnvironment();
  });

  it('should mount inbound-webhook-endpoints route at /api/repositories/:repositoryId/inbound-webhook-endpoints', async () => {
    app = await createTestApp({
      repositoryManager: { getRepository: (id: string) => (id === 'repo-1' ? { id } : undefined) } as Pick<RepositoryManager, 'getRepository'> as RepositoryManager,
      inboundWebhookEndpointRepository: { list: async () => [] } as Pick<InboundWebhookEndpointRepository, 'list'> as InboundWebhookEndpointRepository,
    });
    const res = await app.request('/api/repositories/repo-1/inbound-webhook-endpoints');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { endpoints: unknown[] };
    expect(body.endpoints).toEqual([]);

    expect((await app.request('/api/repositories/unknown/inbound-webhook-endpoints')).status).toBe(404);
  });

  it('should not mount the former global /api/inbound-webhook-endpoints route', async () => {
    const res = await app.request('/api/inbound-webhook-endpoints');

    expect(res.status).toBe(404);
  });

  it('should mount skills route at /api/skills', async () => {
    const res = await app.request('/api/skills');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: SkillDefinition[] };
    expect(Array.isArray(body.skills)).toBe(true);
  });

  it('should mount embedded-agents route at /api/embedded-agents', async () => {
    app = await createTestApp({
      embeddedAgentManager: { getAllServedEmbeddedAgents: () => [] } as Pick<EmbeddedAgentManager, 'getAllServedEmbeddedAgents'> as EmbeddedAgentManager,
    });
    const res = await app.request('/api/embedded-agents');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { embeddedAgents: unknown[] };
    expect(Array.isArray(body.embeddedAgents)).toBe(true);
  });

  it('should mount message-templates route at /api/message-templates', async () => {
    app = await createTestApp({
      messageTemplateRepository: { findAll: async () => [] } as Pick<MessageTemplateRepository, 'findAll'> as MessageTemplateRepository,
    });
    const res = await app.request('/api/message-templates');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { templates: unknown[] };
    expect(Array.isArray(body.templates)).toBe(true);
  });

  it('should mount artifacts route at /api/artifacts', async () => {
    app = await createTestApp({
      artifactRepository: { findByUserIds: async () => [] } as Pick<ArtifactRepository, 'findByUserIds'> as ArtifactRepository,
    });
    const res = await app.request('/api/artifacts');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { artifacts: unknown[] };
    expect(Array.isArray(body.artifacts)).toBe(true);
  });

  it('should mount bookmarks route at /api/bookmarks', async () => {
    app = await createTestApp({
      bookmarkRepository: { findByUserIds: async () => [] } as Pick<BookmarkRepository, 'findByUserIds'> as BookmarkRepository,
    });
    const res = await app.request('/api/bookmarks');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { bookmarks: unknown[] };
    expect(Array.isArray(body.bookmarks)).toBe(true);
  });

  it('should mount users route at /api/users, behind the auth middleware', async () => {
    const userRepository = { findAll: async () => [{ id: 'u1', username: 'alice', homeDir: '/home/alice' }] } as Pick<UserRepository, 'findAll'> as UserRepository;

    const authed = await createTestApp({ userRepository });
    const ok = await authed.request('/api/users');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ users: [{ id: 'u1', username: 'alice' }] });

    const unauthenticated = await createTestApp({
      userRepository,
      userMode: { authenticate: () => null } as Pick<UserMode, 'authenticate'> as UserMode,
    });
    expect((await unauthenticated.request('/api/users')).status).toBe(401);
  });

  it('should mount notifications route at /api/notifications', async () => {
    const notificationService = new NotificationService({
      artifactRepository: { findByUserId: async () => [] },
      jobs: { getJobs: async () => [] },
      todoRepository: { listAgentCommentsFor: async () => [] },
      cursorRepository: { getCursor: async () => null, advance: async (_userId, lastSeenAt) => lastSeenAt },
    });
    app = await createTestApp({ notificationService });
    const res = await app.request('/api/notifications');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; lastSeenAt: string | null; unreadCount: number };
    expect(body).toEqual({ items: [], lastSeenAt: null, unreadCount: 0 });
  });

  it('should mount shared-accounts route at /api/shared-accounts', async () => {
    // AUTH_MODE defaults to 'none' in tests, so the route's own gate applies
    // -- this confirms the route is MOUNTED (reachable), not that it is
    // enabled; the enabled-path behavior is covered by
    // routes/__tests__/shared-accounts.test.ts.
    const res = await app.request('/api/shared-accounts');
    expect(res.status).toBe(400);
  });
});

describe('API unknown-path fallthrough', () => {
  beforeEach(async () => {
    await setupTestEnvironment();
  });

  afterEach(async () => {
    await cleanupTestEnvironment();
  });

  // Mirrors index.ts's production SPA fallback shape: `app.get('*', ...)`,
  // registered after /api. Without the api router's own catch-all, an unknown
  // /api path would land here and answer 200 HTML.
  function withSpaFallback(app: Hono<AppBindings>): Hono<AppBindings> {
    app.get('*', (c) => c.html('<html>SPA index.html</html>'));
    return app;
  }

  it('answers a JSON 404 (not the SPA page) for an unknown authenticated GET', async () => {
    const app = withSpaFallback(await createTestApp());
    const res = await app.request('/api/no-such-route');
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain('<html');
    expect(JSON.parse(text)).toEqual({ error: 'Not Found' });
  });

  it('still answers 401 for an unauthenticated request to an unknown path (auth runs first)', async () => {
    const app = withSpaFallback(await createTestApp({
      userMode: { authenticate: () => null } as Pick<UserMode, 'authenticate'> as UserMode,
    }));
    const res = await app.request('/api/no-such-route');
    expect(res.status).toBe(401);
  });

  it('leaves known routes untouched', async () => {
    const app = withSpaFallback(await createTestApp());
    const res = await app.request('/api/skills');
    expect(res.status).toBe(200);
  });
});

describe('GET /api/config — sharedAccountsAvailable', () => {
  beforeEach(async () => {
    await setupTestEnvironment();
  });

  afterEach(async () => {
    await cleanupTestEnvironment();
  });

  it('returns sharedAccountsAvailable: false when the registry is disabled', async () => {
    // The default test app uses SharedAccountRegistry.createDisabled() — no
    // override needed. This case mirrors AGENT_CONSOLE_SHARED_USERNAME unset.
    const app = await createTestApp({
      systemCapabilities: createMockSystemCapabilities(),
    });

    const res = await app.request('/api/config');

    expect(res.status).toBe(200);
    const body = (await res.json()) as ConfigResponse;
    expect(body.sharedAccountsAvailable).toBe(false);
    // The set of shared-account user-ids must NOT leak into the response.
    // Boundary contract: only the boolean gate is exposed.
    expect(body).not.toHaveProperty('sharedAccountIds');
    expect(body).not.toHaveProperty('sharedAccounts');
    // VS Code capability fields are always present in the response so the
    // client can decide how to render the "Open in VS Code" affordance.
    expect(body.capabilities.vscode).toBe(false);
    expect(body.capabilities.vscodeOpenMode).toBe('local-spawn');
    expect(body.capabilities.vscodeRemoteHost).toBeNull();
    // serverPort is exposed so clients can compose absolute URLs (e.g. MCP endpoint).
    expect(body.serverPort).toBe(Number(serverConfig.PORT));
    expect(Number.isFinite(body.serverPort)).toBe(true);
  });

  it('returns sharedAccountsAvailable: true when the registry is enabled', async () => {
    // Construct an enabled registry by stubbing the OS lookup + user repository
    // + a one-row SharedAccountRepository, so createFromDb() returns an
    // instance with a configured shared account.
    const fakeUserRepository = {
      upsertByOsUid: async () => ({
        id: 'shared-user-uuid',
        username: 'sharedusr',
        homeDir: '/home/sharedusr',
      }),
      findById: async () => null,
      getPreferences: async () => null,
      setPreferences: async () => true,
      findByUsername: async () => null,
      findAll: async () => [],
      getOsUidById: async () => 9999,
      refreshOsIdentity: async (id: string, username: string, homeDir: string) => ({ id, username, homeDir }),
    } satisfies UserRepository;
    const enabledRegistry = await SharedAccountRegistry.createFromDb({
      sharedAccountRepository: {
        list: async () => [{ userId: 'shared-user-uuid', username: 'sharedusr', createdAt: new Date().toISOString(), createdBy: null }],
        register: async () => {},
        unregister: async () => true,
        countBoundRepositories: async () => 0,
        countSessions: async () => 0,
      },
      userRepository: fakeUserRepository,
      lookupOsUser: async () => ({ uid: 9999, homeDir: '/home/sharedusr' }),
    });

    const app = await createTestApp({
      sharedAccountRegistry: enabledRegistry,
      systemCapabilities: createMockSystemCapabilities(),
    });

    const res = await app.request('/api/config');

    expect(res.status).toBe(200);
    const body = (await res.json()) as ConfigResponse;
    expect(body.sharedAccountsAvailable).toBe(true);
    // Boundary contract: still no exposure of the underlying user-id set.
    expect(body).not.toHaveProperty('sharedAccountIds');
    expect(body).not.toHaveProperty('sharedAccounts');
  });
});

describe('GET /api/config — deployedSha', () => {
  beforeEach(async () => {
    await setupTestEnvironment();
  });

  afterEach(async () => {
    await cleanupTestEnvironment();
  });

  it('returns deployedSha: null when no deploy marker was read at startup', async () => {
    const app = await createTestApp({
      systemCapabilities: createMockSystemCapabilities(),
    });

    const res = await app.request('/api/config');

    expect(res.status).toBe(200);
    const body = (await res.json()) as ConfigResponse;
    expect(body.deployedSha).toBeNull();
  });

  it('returns the injected deployedSha when the app context carries one', async () => {
    const app = await createTestApp({
      systemCapabilities: createMockSystemCapabilities(),
      deployedSha: 'abc123def456',
    });

    const res = await app.request('/api/config');

    expect(res.status).toBe(200);
    const body = (await res.json()) as ConfigResponse;
    expect(body.deployedSha).toBe('abc123def456');
  });
});

describe('API router registration order', () => {
  // A route appended after the catch-all would be shadowed by it, and the
  // unknown-path 404 test would stay green. Pin the catch-all as the last
  // registration.
  it('keeps the ALL "/*" catch-all as the last registered route', async () => {
    const { api } = await import('../api.js');
    const last = api.routes.at(-1);
    expect(last?.method).toBe('ALL');
    expect(last?.path).toBe('/*');
  });

  // The same-origin guard must run before the auth routes and authMiddleware,
  // so it is the first registration and a refused request answers 403, not 401.
  it('registers the same-origin guard first, ahead of the auth routes', async () => {
    const { api } = await import('../api.js');
    const first = api.routes[0];
    expect(first?.method).toBe('ALL');
    expect(first?.path).toBe('/*');
    const authIndex = api.routes.findIndex((r) => r.path.startsWith('/auth'));
    expect(authIndex).toBeGreaterThan(0);
  });

  it('answers 403 (not 401) to a cross-site request when the caller is unauthenticated', async () => {
    const app = await createTestApp({
      userMode: { authenticate: () => null } as Pick<UserMode, 'authenticate'> as UserMode,
    });
    const foreign = await app.request('/api/message-templates', {
      method: 'POST',
      headers: { Host: 'console.test', Origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);

    // Control: the same request without the cross-site marker reaches authMiddleware.
    const control = await app.request('/api/message-templates', {
      method: 'POST',
      headers: { Host: 'console.test', 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(control.status).toBe(401);
  });
});
