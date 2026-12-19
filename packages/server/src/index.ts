import { serveStatic, upgradeWebSocket, websocket } from 'hono/bun';
import { Hono } from 'hono';
import { api } from './routes/api.js';
import { webhooks } from './routes/webhooks.js';
import { artifactsViewer } from './routes/artifacts-viewer.js';
import { createMcpApp } from './mcp/mcp-server.js';
import { replyToInboundWebhook } from './services/inbound-webhook/reply.js';
import { createWorktreeWithSession } from './services/worktree-creation-service.js';
import { deleteWorktree } from './services/worktree-deletion-service.js';
import { setupWebSocketRoutes, broadcastToApp } from './websocket/routes.js';
import { onApiError } from './lib/error-handler.js';
import { createHttpLogger } from './lib/http-logger.js';
import {
  serverConfig,
  shouldWarnInsecureAuthCookie,
  shouldLogUnconfiguredPublicOrigin,
  shouldCheckEmbeddedAgentBunPath,
} from './lib/server-config.js';
import { initOutboundTls } from './lib/outbound-tls.js';
import { assessEmbeddedAgentBunPath } from './lib/embedded-agent-bun-path-check.js';
import { realpath, stat } from 'node:fs/promises';
import { rootLogger, createLogger } from './lib/logger.js';
import { getConfigDir } from './lib/config.js';
import { createAppContext, shutdownAppContext, type AppContext, type AppBindings } from './app-context.js';
import { schemaVersionHeaderMiddleware } from './middleware/schema-version-header.js';
import * as path from 'path';

const logger = createLogger('server');

// Log server PID on startup for debugging
logger.info({ pid: process.pid }, 'Server process starting');

// Application context - initialized before server starts
let appContext: AppContext | null = null;

/**
 * Graceful shutdown: stop all services and close connections.
 */
async function shutdown(): Promise<void> {
  if (appContext) {
    await shutdownAppContext(appContext);
    appContext = null;
  }
}

// Global error handlers to log crashes before process exits
process.on('uncaughtException', async (error) => {
  logger.fatal({ pid: process.pid, err: error }, 'Uncaught Exception');
  try {
    await shutdown();
  } catch (shutdownError) {
    logger.error({ err: shutdownError }, 'Error during shutdown after uncaught exception');
  }
  process.exit(1);
});

process.on('unhandledRejection', async (reason, promise) => {
  logger.fatal({ pid: process.pid, reason, promise }, 'Unhandled Rejection');
  try {
    await shutdown();
  } catch (shutdownError) {
    logger.error({ err: shutdownError }, 'Error during shutdown after unhandled rejection');
  }
  process.exit(1);
});

// Log when server receives termination signals
process.on('SIGTERM', async () => {
  logger.info({ pid: process.pid }, 'Server received SIGTERM');
  await shutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info({ pid: process.pid }, 'Server received SIGINT');
  await shutdown();
  process.exit(0);
});

const PORT = Number(serverConfig.PORT);

// Production mode: serve static files
const isProduction = serverConfig.NODE_ENV === 'production';

// Outbound TLS trust: a configured OUTBOUND_TLS_CA_FILE that cannot be read
// refuses to start (fail closed). Unset falls back silently.
try {
  initOutboundTls();
} catch (error) {
  logger.fatal({ err: error }, 'Failed to initialize outbound TLS trust');
  console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

// Initialize all services via AppContext BEFORE creating the Hono app
// This ensures services are available when routes are registered
try {
  appContext = await createAppContext({ broadcastToApp });
  logger.info('Application context initialized');
} catch (error) {
  logger.fatal({ err: error }, 'Failed to initialize application context');
  console.error('\nAPPLICATION INITIALIZATION FAILED\n');
  console.error('The application could not be initialized. This may be due to:');
  console.error('  - Corrupted database file');
  console.error('  - Insufficient disk space');
  console.error('  - Permission issues\n');
  console.error('To reset the database, delete the file:');
  console.error(`  rm ${getConfigDir()}/data.db\n`);
  process.exit(1);
}

// Create Hono app
const app = new Hono<AppBindings>();

// Global error handler
app.onError(onApiError);

// HTTP request logging middleware
// WebSocket upgrade routes (/ws/*) are excluded because pinoLogger attempts to
// set response headers, which fails on the immutable 101 Switching Protocols
// response. This causes WebSocket upgrades to hang or fail intermittently.
// See: https://github.com/honojs/hono/issues/2535
const httpLogger = createHttpLogger(rootLogger);
app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/ws/')) {
    return next();
  }
  // Type assertion needed: the wrapper middleware's context type (BlankEnv) does
  // not carry pinoLogger's Env<"logger"> constraint, but pinoLogger will set the
  // "logger" variable on the context at runtime regardless.
  return httpLogger(c as any, next);
});

// Inject AppContext into Hono request context for all routes.
app.use('*', async (c, next) => {
  c.set('appContext', appContext!);
  await next();
});

// Advertise the wire-schema version on every HTTP response. Runs before auth
// so 401 responses also carry the header.
app.use('*', schemaVersionHeaderMiddleware);

// Health check
app.get('/health', (c) => {
  return c.json({ status: 'ok' });
});

// Mount API routes
app.route('/api', api);

// Mount webhook routes for inbound integrations (e.g., GitHub webhooks)
app.route('/webhooks', webhooks);

// Mount the HTML artifact viewer shell (navigation jail).
// Deliberately top-level, NOT under `/api` (docs/design/html-artifacts.md
// §4) -- carries its own explicit authMiddleware since it doesn't inherit
// `/api`'s. MUST be registered BEFORE the SPA catch-all (`app.get('*', ...)`
// below): Hono matches routes in registration order, and `/artifacts/:id`
// would otherwise be silently shadowed by the SPA fallback in production,
// serving index.html instead of the jail shell.
app.route('/artifacts', artifactsViewer);

// Mount MCP endpoint (Streamable HTTP transport for AI agent tool integration)
const replyDeps = {
  endpoints: appContext.inboundWebhookEndpointRepository,
  db: appContext.db,
  now: appContext.now,
};
const mcpApp = createMcpApp({
  sessionManager: appContext.sessionManager,
  repositoryManager: appContext.repositoryManager,
  agentManager: appContext.agentManager,
  agentDirectory: appContext.agentDirectory,
  timerManager: appContext.timerManager,
  conditionalWakeupManager: appContext.conditionalWakeupManager,
  interactiveProcessManager: appContext.interactiveProcessManager,
  worktreeService: appContext.worktreeService,
  annotationService: appContext.annotationService,
  interSessionMessageService: appContext.interSessionMessageService,
  suggestSessionMetadata: appContext.suggestSessionMetadata,
  createWorktreeWithSession,
  deleteWorktree,
  userRepository: appContext.userRepository,
  artifactRepository: appContext.artifactRepository,
  bookmarkRepository: appContext.bookmarkRepository,
  sharedAccountRegistry: appContext.sharedAccountRegistry,
  todoRepository: appContext.todoRepository,
  broadcastToApp: appContext.broadcastToApp,
  fetchPullRequestUrl: appContext.fetchPullRequestUrl,
  findOpenPullRequest: appContext.findOpenPullRequest,
  mcpTokenRegistry: appContext.mcpTokenRegistry,
  replyToInboundWebhook: (input) => replyToInboundWebhook(input, replyDeps),
  sandboxSettingsCheck: appContext.sandboxSettingsCheck,
});
app.route('', mcpApp);

// Setup WebSocket routes AFTER service initialization but BEFORE SPA fallback
// WebSocket routes are not caught by the catch-all SPA handler
await setupWebSocketRoutes(app, upgradeWebSocket, appContext);

// Static file serving (production only)
// NOTE: Must be registered AFTER WebSocket routes to avoid catching /ws/* paths
let cachedIndexHtml: string | null = null;
if (isProduction) {
  const __dirname = path.dirname(new URL(import.meta.url).pathname);
  const publicDir = path.join(__dirname, './public');

  // Cache index.html at startup (avoid blocking event loop on every request)
  const indexPath = path.join(publicDir, 'index.html');
  cachedIndexHtml = await Bun.file(indexPath).text();

  // Serve static files from public directory
  app.use('/*', serveStatic({ root: publicDir }));

  // SPA fallback: serve cached index.html for any non-API/WS routes
  app.get('*', (c) => {
    return c.html(cachedIndexHtml!);
  });
}

logger.info(
  { port: PORT, env: isProduction ? 'production' : 'development', pid: process.pid },
  'Server starting'
);

if (shouldWarnInsecureAuthCookie()) {
  logger.warn(
    'AUTH_COOKIE_SECURE=false disables the Secure attribute on the auth cookie while NODE_ENV=production. ' +
    'The session cookie will be transmitted over plain HTTP. Only do this on a trusted private network ' +
    '(e.g. Cloudflare WARP / VPN); on an untrusted network this enables session hijack.'
  );
}

if (serverConfig.AGENT_CONSOLE_OS_SANDBOX === 'off') {
  logger.warn(
    "OS sandbox is off (default); settings' sandbox.enabled is not applied. " +
    'Bash permission rules still are. AGENT_CONSOLE_OS_SANDBOX=on turns it on (experimental).'
  );
}

if (shouldCheckEmbeddedAgentBunPath()) {
  try {
    const assessment = await assessEmbeddedAgentBunPath({
      configured: serverConfig.EMBEDDED_AGENT_BUN_PATH,
      selfExe: process.execPath,
      io: { realpath, stat },
    });
    for (const warning of assessment.warnings) {
      logger.warn(warning);
    }
  } catch (err) {
    // Never fatal: this is an advisory boot-time check, not a startup
    // precondition. Must never prevent the server from starting or block
    // PTY sessions.
    logger.warn({ err }, 'Failed to assess EMBEDDED_AGENT_BUN_PATH at boot (non-fatal)');
  }
}

if (shouldLogUnconfiguredPublicOrigin()) {
  logger.info(
    'AGENT_CONSOLE_PUBLIC_ORIGIN is not set. Tools that mint viewer URLs (e.g. create_html_artifact) will ' +
    'return relative paths only. Set AGENT_CONSOLE_PUBLIC_ORIGIN to the origin humans reach this server at ' +
    '(e.g. http://192.168.1.12:6340) to also receive absolute URLs.'
  );
}

const server = Bun.serve({
  fetch: app.fetch,
  port: PORT,
  hostname: serverConfig.HOST,
  websocket,
});

logger.info({ port: server.port }, 'Server listening');

// The bootstrap config's sessions need the listening server: a new agent calls the MCP server at start.
// Not awaited (it never throws), so a slow worktree creation cannot hold the rest of the start-up.
void appContext.startBootstrapSessions?.();
