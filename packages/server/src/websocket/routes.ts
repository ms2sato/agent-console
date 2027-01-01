import { Hono } from 'hono';
import type {
  WorkerServerMessage,
  WorkerErrorCode,
  AgentActivityState,
  AppServerMessage,
  GitDiffWorker,
} from '@agent-console/shared';
import { WS_READY_STATE, WS_CLOSE_CODE, API_SCHEMA_VERSION } from '@agent-console/shared';
import type { WSContext, WSMessageReceive } from 'hono/ws';
import type { UpgradeWebSocket } from 'hono/ws';
import type { AppContext } from '../app-context.js';
import { createWorkerMessageHandler } from './worker-handler.js';
import { handleHistoryRangeRequest } from './history-range-handler.js';
import { HistoryInFlightLimiter, reportHistoryOverCap } from './history-in-flight-limiter.js';
import { raceWithTimeout } from '../lib/race-with-timeout.js';
import { handleFileViewerConnection, handleFileViewerDisconnection, handleFileViewerMessage, initializeFileViewerHandlers } from './file-viewer-handler.js';
import { subscribeToFileChanges } from '../services/file-watch-service.js';
import { assertCanOperateSession } from '../lib/session-access.js';
import { handleGitDiffConnection, handleGitDiffMessage, handleGitDiffDisconnection, updateGitDiffBaseCommit, initializeGitDiffHandlers } from './git-diff-handler.js';
import { getCookie } from 'hono/cookie';
import type { Context } from 'hono';
import { AUTH_COOKIE_NAME } from '../lib/auth-constants.js';
import { createLogger, rootLogger } from '../lib/logger.js';
import { crossSiteRefusal, CROSS_SITE_REFUSED_ERROR } from '../middleware/same-origin-guard.js';
import { getServerPid } from '../lib/config.js';
import { serverConfig } from '../lib/server-config.js';
import { ForbiddenError, ServerStoppingError, SessionDeletingError, SessionPausingError } from '../lib/errors.js';
import { sendSessionsSync, createAppMessageHandler } from './app-handler.js';
import { BufferedWebSocketSender } from './buffered-ws-sender.js';
import { liveReadyState } from './socket-key.js';
import { WebSocketConnectionRegistry } from './connection-registry.js';
import { withRepositoryRemote } from '../lib/repository-remote.js';
import { resolveSpawnUsername } from '../services/resolve-spawn-username.js';
import {
  EmbeddedAgentActivationError,
  GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE,
  AGENT_STOPPING_MESSAGE,
} from '../services/embedded-agent-worker-service.js';
import { ActivationSupersededError } from '../services/worker-manager.js';

const logger = createLogger('websocket');

/**
 * Extract string or ArrayBuffer data from a WebSocket message event.
 * WSMessageReceive includes Blob and SharedArrayBuffer which don't occur
 * with Bun's WebSocket adapter, but we handle them for type safety.
 */
export function extractMessageData(data: WSMessageReceive): string | ArrayBuffer {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return data;
  // SharedArrayBuffer - copy to ArrayBuffer for compatibility
  // This path is not expected with Bun's WebSocket adapter
  if (data instanceof SharedArrayBuffer) {
    const copy = new ArrayBuffer(data.byteLength);
    new Uint8Array(copy).set(new Uint8Array(data));
    return copy;
  }
  // Blob - shouldn't happen with Bun, but handle defensively
  return '';
}

// Module-level registry instance used by exported functions.
// Initialized once in setupWebSocketRoutes() and shared by broadcastToApp/notifySessionDeleted.
let registry = new WebSocketConnectionRegistry();

/** A git-diff socket that is still resolving its spawn user: a worker-wide teardown records its cause here. */
interface PendingGitDiffSetup {
  /**
   * Why the teardown ran, captured when it ran: the deletion marker may be gone by the time the setup resumes.
   * `null` means no teardown has run, so the setup is still valid.
   */
  invalidationCause: 'pause' | 'session-deletion' | 'worker-deletion' | null;
}
const pendingGitDiffSetups = new Map<string, Set<PendingGitDiffSetup>>();
const workerSetupKey = (sessionId: string, workerId: string): string => `${sessionId}\0${workerId}`;

// Store the server PID at module load time for server restart detection
const currentServerPid = getServerPid();

/**
 * Byte cap for an embedded-agent `embedded-user-message.text` payload.
 * Aligned with `WIRE_EVENT_MAX_BYTES` in `packages/embedded-agent/src/agent-loop.ts`
 * (the loop's own wire cap for `assistant-message.text` / tool-call `args`,
 * per docs/design/embedded-agent-worker.md's 256 KiB figure) -- there is no
 * more specific precedent for user-authored chat text, so the same figure is
 * reused for consistency across both directions of the channel.
 */
export const EMBEDDED_USER_MESSAGE_MAX_BYTES = 262144; // 256 KiB

/**
 * Length cap for an embedded-agent `embedded-user-message.clientMessageId`.
 * The value is persisted verbatim into the output file per message, so an
 * unbounded client-supplied string must not reach disk. 64 chars is plenty
 * for a UUID (36 chars) with headroom for other id schemes.
 */
export const EMBEDDED_CLIENT_MESSAGE_ID_MAX_LENGTH = 64;

/**
 * Broadcast a message to all connected app clients.
 * Used for real-time updates like session lifecycle events and async operation results.
 * Messages are queued for clients that are still syncing initial state.
 */
export function broadcastToApp(msg: AppServerMessage): void {
  const msgStr = JSON.stringify(msg);
  const deadClients: WSContext[] = [];

  for (const client of registry.getAppClients()) {
    // Queue messages for clients that are still syncing initial state
    if (registry.isSyncing(client)) {
      const result = registry.queueSyncMessage(client, msg);
      if (result === 'overflow') {
        // Queue overflow: too many events during initial sync.
        // Close the connection to force a full reconnect + fresh sync,
        // rather than silently dropping messages and leaving the client stale.
        const queue = registry.getSyncQueue(client);
        logger.warn({ queueSize: queue?.length ?? 0 }, 'Sync queue overflow, forcing client reconnect for full re-sync');
        registry.removeAppClient(client);
        try {
          client.close(WS_CLOSE_CODE.INTERNAL_ERROR, 'Sync queue overflow');
        } catch {
          // Connection may already be closed
        }
      }
      continue;
    }

    // Skip clients not in OPEN state
    const readyState = liveReadyState(client);
    if (readyState !== undefined && readyState !== WS_READY_STATE.OPEN) {
      deadClients.push(client);
      continue;
    }

    try {
      client.send(msgStr);
    } catch (e) {
      logger.warn({ err: e }, 'Failed to send to app client, removing');
      deadClients.push(client);
    }
  }

  // Clean up dead clients
  if (deadClients.length > 0) {
    for (const client of deadClients) {
      registry.removeAppClient(client);
    }
    logger.debug({ removed: deadClients.length, remaining: registry.appClientCount }, 'Cleaned up dead app clients');
  }
}

/**
 * Notify all Worker WebSocket connections for a session about a lifecycle event
 * (deletion, pause, etc.). Sends an error message with the given code, an exit message,
 * and closes all connections for the session.
 */
function notifySessionWorkerConnections(
  sessionId: string,
  options: {
    errorMessage: string;
    errorCode: WorkerErrorCode;
    exitCode: number;
    closeReason: string;
    logAction: string;
  }
): void {
  const connections = registry.getWorkerConnectionsBySession(sessionId);
  if (!connections || connections.size === 0) {
    logger.debug({ sessionId, action: options.logAction }, 'No worker connections to notify');
    return;
  }

  const connectionCount = connections.size;

  for (const ws of connections) {
    try {
      const errorMsg: WorkerServerMessage = {
        type: 'error',
        message: options.errorMessage,
        code: options.errorCode,
      };
      ws.send(JSON.stringify(errorMsg));

      const exitMsg: WorkerServerMessage = { type: 'exit', exitCode: options.exitCode, signal: null };
      ws.send(JSON.stringify(exitMsg));

      ws.close(WS_CLOSE_CODE.NORMAL_CLOSURE, options.closeReason);
    } catch (err) {
      logger.debug({ sessionId, err }, `Error notifying worker connection of session ${options.logAction}`);
    }
  }

  registry.removeSessionConnections(sessionId);

  logger.info({ sessionId, notifiedConnections: connectionCount }, `Notified worker connections of session ${options.logAction}`);
}

/**
 * Notify all Worker WebSocket connections for a session that the session has been deleted.
 * Called by SessionManager before deleting the session.
 */
export function notifySessionDeleted(sessionId: string): void {
  notifySessionWorkerConnections(sessionId, {
    errorMessage: 'Session has been deleted',
    errorCode: 'SESSION_DELETED',
    exitCode: 1,
    closeReason: 'Session deleted',
    logAction: 'deletion',
  });
}

/**
 * Notify all Worker WebSocket connections for a session that the session has been paused.
 * Called by SessionManager before pausing the session.
 */
export function notifySessionPaused(sessionId: string): void {
  notifySessionWorkerConnections(sessionId, {
    errorMessage: 'Session has been paused',
    errorCode: 'SESSION_PAUSED',
    exitCode: 0,
    closeReason: 'Session paused',
    logAction: 'pause',
  });
}

/**
 * Close all open Worker WebSocket connections for a worker with the dedicated
 * `WORKER_RESTARTED` (4001) code, forcing a reconnect. Used on worker restart:
 * restart installs a new worker object without rebinding already-attached
 * sockets' callbacks, so an attached client would otherwise never receive a
 * new-epoch message. The reconnect lands on the new incarnation and gets the new
 * epoch via the initial `history` response (terminal-history-paging.md §3.4 / §4.5).
 *
 * The code must NOT be `NORMAL_CLOSURE` (1000): the client treats 1000 as a
 * deliberate no-reconnect close (SESSION_DELETED semantics; see
 * `websocket-reconnect.ts` NO_RECONNECT_CLOSE_CODES), which would strand the
 * terminal at "disconnected". 4001 is outside that set, so the client reconnects.
 */
function closeWorkerSocketsForRestart(sessionId: string, workerId: string): void {
  const connections = registry.getWorkerConnections(sessionId, workerId);
  if (!connections || connections.size === 0) {
    return;
  }

  // Snapshot before closing — onClose mutates the registry set.
  for (const ws of Array.from(connections)) {
    try {
      ws.close(WS_CLOSE_CODE.WORKER_RESTARTED, 'worker restarted');
    } catch (e) {
      logger.warn({ sessionId, workerId, err: e }, 'Failed to close worker socket on restart');
    }
  }

  logger.info({ sessionId, workerId, connectionCount: connections.size }, 'Closed worker sockets for restart');
}

/**
 * Names of all required callback configuration calls that must complete
 * before WebSocket connections can be properly handled.
 * Used by assertFullyInitialized() to detect missing initialization steps.
 */
const REQUIRED_INIT_STEPS = [
  'setSessionExistsCallback',
  'setGlobalActivityCallback',
  'setGlobalWorkerExitCallback',
  'setSessionLifecycleCallbacks',
  'setWebSocketCallbacks',
  'setAgentLifecycleCallbacks',
  'setEmbeddedAgentLifecycleCallbacks',
  'setRepositoryLifecycleCallbacks',
] as const;

/**
 * Assert that all required initialization steps have been completed.
 * Throws a clear error if any step was missed, enabling early failure
 * instead of silent misbehavior when a callback is not wired up.
 */
function assertFullyInitialized(completedSteps: Set<string>): void {
  const missingSteps = REQUIRED_INIT_STEPS.filter(step => !completedSteps.has(step));
  if (missingSteps.length > 0) {
    throw new Error(
      `WebSocket routes initialization incomplete. Missing steps: ${missingSteps.join(', ')}. ` +
      'All callback configurations must be set before WebSocket connections are accepted.'
    );
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function setupWebSocketRoutes(
  app: Hono<any>,
  // Uses Hono's UpgradeWebSocket type directly from hono/ws.
  // The `any` type parameter matches Hono's own export: `UpgradeWebSocket<any>`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  upgradeWebSocket: UpgradeWebSocket<any>,
  appContext: AppContext,
  /** Optional registry injection for testing. Production uses the module-level instance. */
  registryOverride?: WebSocketConnectionRegistry
) {
  // Replace the module-level registry if an override is provided (for testing)
  if (registryOverride) {
    registry = registryOverride;
  } else {
    // Fresh registry for each setup call (important for test isolation when no override)
    registry = new WebSocketConnectionRegistry();
  }

  const { sessionManager, notificationManager, agentManager, embeddedAgentManager, repositoryManager, annotationService } = appContext;

  // Initialize git-diff handlers with injected dependencies
  const { getDiffData, getFileLines, resolveRef, resolveBaseSpec, startWatching } = await import('../services/git-diff-service.js');
  initializeGitDiffHandlers({
    getDiffData,
    resolveRef,
    resolveBaseSpec,
    startWatching,
    getFileLines,
    annotationService,
  });

  initializeFileViewerHandlers({ subscribe: subscribeToFileChanges });

  // Track which initialization steps have been completed
  const completedSteps = new Set<string>();

  // Create worker message handler with the properly initialized sessionManager
  const handleWorkerMessage = createWorkerMessageHandler({ sessionManager });

  // Set up session exists callback for notification manager
  // This allows debounce callbacks to validate session existence without circular dependencies
  notificationManager.setSessionExistsCallback((sessionId) => {
    return sessionManager.getSession(sessionId) !== undefined;
  });
  completedSteps.add('setSessionExistsCallback');

  // Set up global activity callback to broadcast to all app clients
  sessionManager.setGlobalActivityCallback((sessionId, workerId, state) => {
    appContext.conversionPrepareState.onActivity(sessionId, workerId, state);
    broadcastToApp({
      type: 'worker-activity',
      sessionId,
      workerId,
      activityState: state,
    });

    // Send notification for activity state changes
    const session = sessionManager.getSession(sessionId);
    if (session) {
      const worker = session.workers.find(w => w.id === workerId);
      // A worker whose terminal has ended goes `idle` to clear `asking`; there is no agent to report
      // as idle, and its exit has its own notification.
      const terminalEnded = worker?.type === 'agent' && !worker.activated;
      if (worker && !terminalEnded) {
        notificationManager.onActivityChange(
          {
            id: sessionId,
            title: session.title,
            worktreeId: session.type === 'worktree' ? session.worktreeId : null,
            repositoryId: session.type === 'worktree' ? session.repositoryId : null,
          },
          { id: workerId },
          state
        );
      }
    }
  });
  completedSteps.add('setGlobalActivityCallback');

  // Set up global worker exit callback to send notifications
  sessionManager.setGlobalWorkerExitCallback((sessionId, workerId, exitCode, reason) => {
    // An idle eviction is a deliberate resource decision the user is meant not
    // to notice: the worker stays logically alive and the next message wakes
    // it. Notifying would ping the owner once per idle threshold, per idle
    // worker, forever. `managed` and `unexpected` still notify exactly as
    // before.
    if (reason === 'evicted') return;
    const session = sessionManager.getSession(sessionId);
    if (session) {
      notificationManager.onWorkerExit(
        {
          id: sessionId,
          title: session.title,
          worktreeId: session.type === 'worktree' ? session.worktreeId : null,
          repositoryId: session.type === 'worktree' ? session.repositoryId : null,
        },
        { id: workerId },
        exitCode
      );
    }
  });
  completedSteps.add('setGlobalWorkerExitCallback');

  // Set up session lifecycle callbacks to broadcast to all app clients
  sessionManager.setSessionLifecycleCallbacks({
    onSessionCreated: (session) => {
      logger.debug({ sessionId: session.id }, 'Broadcasting session-created');
      broadcastToApp({ type: 'session-created', session });
    },
    onSessionUpdated: (session) => {
      logger.debug({ sessionId: session.id }, 'Broadcasting session-updated');
      broadcastToApp({ type: 'session-updated', session });
    },
    onSessionDeleted: (sessionId) => {
      logger.debug({ sessionId }, 'Broadcasting session-deleted');
      broadcastToApp({ type: 'session-deleted', sessionId });
    },
    onWorkerActivated: (sessionId, workerId) => {
      logger.debug({ sessionId, workerId }, 'Broadcasting worker-activated');
      broadcastToApp({ type: 'worker-activated', sessionId, workerId });
    },
    onWorkerRestarted: (sessionId, workerId, activityState) => {
      logger.debug({ sessionId, workerId }, 'Broadcasting worker-restarted');
      broadcastToApp({ type: 'worker-restarted', sessionId, workerId, activityState });
      // Force any attached worker sockets to reconnect onto the new incarnation
      // so they receive the new epoch (the app-ws event above is a UX fast-path
      // only and can be missed). See terminal-history-paging.md §3.4 / §4.5.
      closeWorkerSocketsForRestart(sessionId, workerId);
    },
    onSessionPaused: (session) => {
      logger.debug({ sessionId: session.id }, 'Broadcasting session-paused');
      broadcastToApp({ type: 'session-paused', session });
    },
    onSessionResumed: (session, activityStates) => {
      logger.debug({ sessionId: session.id }, 'Broadcasting session-resumed');
      broadcastToApp({ type: 'session-resumed', session, activityStates });
    },
    onDiffBaseCommitChanged: (sessionId, workerId, newBaseCommit) => {
      logger.debug({ sessionId, workerId }, 'Updating git-diff base commit via WebSocket');
      updateGitDiffBaseCommit(workerId, newBaseCommit).catch((err) => {
        logger.error({ sessionId, workerId, err }, 'Failed to update diff base commit via WebSocket');
      });
    },
    onMemoUpdated: (sessionId, content) => {
      logger.debug({ sessionId }, 'Broadcasting memo-updated');
      broadcastToApp({ type: 'memo-updated', sessionId, content });
    },
  });
  completedSteps.add('setSessionLifecycleCallbacks');

  // Wire WebSocket callbacks to break circular dependency
  // SessionManager needs these to notify clients during session deletion and message broadcast
  sessionManager.setWebSocketCallbacks({
    notifySessionDeleted,
    notifySessionPaused,
    broadcastToApp,
    // Service teardown (pause, final delete, worker delete) has no socket: it stops every connection of the worker.
    stopWorkerWatching: (sessionId, workerId) => {
      // A git-diff socket still resolving its spawn user has registered nothing yet: invalidate it, so it
      // does not start a watch after this teardown (see the git-diff onOpen branch).
      const pendingSetups = pendingGitDiffSetups.get(workerSetupKey(sessionId, workerId));
      if (pendingSetups) {
        const cause = sessionManager.isDeleting(sessionId)
          ? 'session-deletion'
          : sessionManager.isPausing(sessionId)
            ? 'pause'
            : 'worker-deletion';
        for (const setup of pendingSetups) {
          setup.invalidationCause = cause;
        }
        pendingGitDiffSetups.delete(workerSetupKey(sessionId, workerId));
      }
      handleGitDiffDisconnection(sessionId, workerId).catch((err) => {
        logger.error({ sessionId, workerId, err }, 'Error stopping git-diff watching');
      });
      handleFileViewerDisconnection(sessionId, workerId);
    },
  });
  completedSteps.add('setWebSocketCallbacks');

  // Set up agent lifecycle callbacks to broadcast to all app clients
  agentManager.setLifecycleCallbacks({
    onAgentCreated: (agent) => {
      logger.debug({ agentId: agent.id }, 'Broadcasting agent-created');
      broadcastToApp({ type: 'agent-created', agent });
    },
    onAgentUpdated: (agent) => {
      logger.debug({ agentId: agent.id }, 'Broadcasting agent-updated');
      broadcastToApp({ type: 'agent-updated', agent });
    },
    onAgentDeleted: (agentId) => {
      logger.debug({ agentId }, 'Broadcasting agent-deleted');
      broadcastToApp({ type: 'agent-deleted', agentId });
    },
  });
  completedSteps.add('setAgentLifecycleCallbacks');

  // Set up embedded-agent lifecycle callbacks to broadcast to all app clients
  embeddedAgentManager.setLifecycleCallbacks({
    onEmbeddedAgentCreated: (embeddedAgent) => {
      logger.debug({ embeddedAgentId: embeddedAgent.id }, 'Broadcasting embedded-agent-created');
      broadcastToApp({ type: 'embedded-agent-created', embeddedAgent });
    },
    onEmbeddedAgentUpdated: (embeddedAgent) => {
      logger.debug({ embeddedAgentId: embeddedAgent.id }, 'Broadcasting embedded-agent-updated');
      broadcastToApp({ type: 'embedded-agent-updated', embeddedAgent });
    },
    onEmbeddedAgentDeleted: (embeddedAgentId) => {
      logger.debug({ embeddedAgentId }, 'Broadcasting embedded-agent-deleted');
      broadcastToApp({ type: 'embedded-agent-deleted', embeddedAgentId });
    },
  });
  completedSteps.add('setEmbeddedAgentLifecycleCallbacks');

  // Set up repository lifecycle callbacks to broadcast to all app clients
  // Created/updated callbacks are async to enrich with remoteUrl before broadcasting
  repositoryManager.setLifecycleCallbacks({
    onRepositoryCreated: async (repository) => {
      const enriched = await withRepositoryRemote(repository);
      logger.debug({ repositoryId: repository.id }, 'Broadcasting repository-created');
      broadcastToApp({ type: 'repository-created', repository: enriched });
    },
    onRepositoryUpdated: async (repository) => {
      const enriched = await withRepositoryRemote(repository);
      logger.debug({ repositoryId: repository.id }, 'Broadcasting repository-updated');
      broadcastToApp({ type: 'repository-updated', repository: enriched });
    },
    onRepositoryNameChanged: (repository) => {
      logger.debug({ repositoryId: repository.id }, 'Re-broadcasting live sessions after repository rename');
      sessionManager.notifyRepositorySessionsUpdated(repository.id);
    },
    onRepositoryDeleted: (repositoryId) => {
      logger.debug({ repositoryId }, 'Broadcasting repository-deleted');
      broadcastToApp({ type: 'repository-deleted', repositoryId });
    },
    onOrchestratorDesignationChanged: (repositoryId, orchestratorSessionIds, changedSessionId, action) => {
      logger.debug(
        { repositoryId, orchestratorSessionIds, changedSessionId, action },
        'Broadcasting orchestrator-designation-changed'
      );
      broadcastToApp({
        type: 'orchestrator-designation-changed',
        repositoryId,
        orchestratorSessionIds,
        changedSessionId,
        action,
      });
    },
  });
  completedSteps.add('setRepositoryLifecycleCallbacks');

  // Verify all initialization steps completed before accepting connections
  assertFullyInitialized(completedSteps);

  // Create dependency object for app handlers
  const appDeps = {
    primeActiveSessionUsernames: () => sessionManager.primeActiveSessionUsernames(),
    getAllSessions: () => sessionManager.getAllSessions(),
    getAllPausedSessions: () => sessionManager.getAllPausedSessions(),
    getWorkerActivityState: (sessionId: string, workerId: string) => sessionManager.getWorkerActivityState(sessionId, workerId),
    getAllAgents: async () => agentManager.getAllAgents(),
    getAllRepositories: () => repositoryManager.getAllRepositories(),
    logger,
  };

  // Create app message handler with dependencies
  const handleAppMessage = createAppMessageHandler(appDeps);

  /**
   * Pre-upgrade same-origin check for WebSocket routes. An upgrade is a GET,
   * so the /api guard's safe-method pass-through does not apply: the header
   * rule runs for every handshake. A refusal is an HTTP 403 before the
   * upgrade, so no socket is created.
   */
  function wsSameOriginGuard(c: Context, next: () => Promise<void>): Response | Promise<void> {
    const refusal = crossSiteRefusal({
      fetchSite: c.req.header('Sec-Fetch-Site'),
      origin: c.req.header('Origin'),
      host: c.req.header('Host'),
    });
    if (refusal !== null) {
      rootLogger.debug(
        { service: 'same-origin-guard', path: c.req.path, reason: refusal },
        'Cross-site WebSocket upgrade refused',
      );
      return c.json({ error: CROSS_SITE_REFUSED_ERROR }, 403);
    }
    return next();
  }

  /**
   * HTTP-level auth guard for WebSocket routes.
   * Rejects unauthenticated requests with 401 BEFORE the WebSocket upgrade,
   * preventing unauthorized connections from being established.
   * In single-user mode, authenticate() always returns a user so this never blocks.
   */
  function wsAuthGuard(c: Context, next: () => Promise<void>): Response | Promise<void> {
    const authUser = appContext.userMode.authenticate(() => getCookie(c, AUTH_COOKIE_NAME));
    if (!authUser) {
      return c.text('Authentication required', 401);
    }
    return next();
  }

  /**
   * Pre-upgrade access check for a file-viewer worker's socket. The viewer's
   * REST routes check that the caller may operate the session; the live
   * channel discloses file names, so it asks the same question BEFORE the
   * upgrade (403 here, not a worker error code). Other worker types pass
   * through untouched.
   */
  function fileViewerAccessGuard(c: Context, next: () => Promise<void>): Response | Promise<void> {
    const session = sessionManager.getSession(c.req.param('sessionId') ?? '');
    const worker = session?.workers.find((w) => w.id === c.req.param('workerId'));
    if (!session || worker?.type !== 'file-viewer') {
      return next();
    }
    const authUser = appContext.userMode.authenticate(() => getCookie(c, AUTH_COOKIE_NAME));
    if (!authUser) {
      return c.text('Authentication required', 401);
    }
    try {
      assertCanOperateSession(
        session,
        authUser,
        appContext.sharedAccountRegistry,
        serverConfig.AUTH_MODE,
        'Only the session owner can view this session\'s files',
      );
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.text(err.message, 403);
      }
      throw err;
    }
    return next();
  }

  // App WebSocket endpoint for real-time state synchronization
  app.get(
    '/ws/app',
    wsSameOriginGuard,
    wsAuthGuard,
    upgradeWebSocket((_c) => {
      return {
        onOpen(_event: Event, ws: WSContext) {
          // Advertise the wire-schema version as the very first frame, before
          // any sync data, so the client can detect a server/client schema
          // mismatch and reload before it attempts to parse newer payloads.
          // Guard the send: if the socket is already closing this must not throw
          // and abort the rest of onOpen (client registration + initial sync).
          try {
            ws.send(JSON.stringify({ type: 'schema-version', version: API_SCHEMA_VERSION }));
          } catch (e) {
            logger.warn({ err: e }, 'Failed to send schema-version frame');
          }

          logger.info('App WebSocket connected, sending initial sync');

          // Add to clients immediately but mark as syncing to prevent race conditions
          // This ensures lifecycle events that occur during sync are properly queued
          registry.addAppClient(ws);
          registry.startSyncing(ws);

          // Send all sync operations
          Promise.all([
            sendSessionsSync(ws, appDeps),
            Promise.resolve().then(() => {
              const allAgents = agentManager.getAllAgents();
              const agentsSyncMsg: AppServerMessage = {
                type: 'agents-sync',
                agents: allAgents,
              };
              ws.send(JSON.stringify(agentsSyncMsg));
              logger.debug({ agentCount: allAgents.length }, 'Sent agents-sync');
            }),
            Promise.resolve().then(async () => {
              const allRepositories = repositoryManager.getAllRepositories();
              const enrichedRepositories = await Promise.all(allRepositories.map(withRepositoryRemote));
              const repositoriesSyncMsg: AppServerMessage = {
                type: 'repositories-sync',
                repositories: enrichedRepositories,
              };
              ws.send(JSON.stringify(repositoriesSyncMsg));
              logger.debug({ repoCount: enrichedRepositories.length }, 'Sent repositories-sync');
            }),
          ]).then(() => {
            // Replay queued messages that were broadcast during sync
            const queuedMessages = registry.getSyncQueue(ws);
            if (queuedMessages && queuedMessages.length > 0) {
              logger.debug({ count: queuedMessages.length }, 'Replaying queued messages after sync');
              for (const queuedMsg of queuedMessages) {
                try {
                  ws.send(JSON.stringify(queuedMsg));
                } catch (e) {
                  logger.warn({ err: e }, 'Failed to send queued message');
                  break; // Stop if connection has issues
                }
              }
            }
            registry.stopSyncing(ws);

            logger.debug({ clientCount: registry.appClientCount }, 'App WebSocket ready for broadcasts');
          }).catch((err) => {
            // On error, clean up syncing state (client will be fully removed on close/error)
            registry.stopSyncing(ws);
            logger.error({ err }, 'Failed to send initial sync');
          });
        },
        onMessage(event: MessageEvent<WSMessageReceive>, ws: WSContext) {
          handleAppMessage(ws, extractMessageData(event.data));
        },
        onClose(_event: CloseEvent, ws: WSContext) {
          registry.removeAppClient(ws);
          logger.info({ clientCount: registry.appClientCount }, 'App WebSocket disconnected');
        },
      };
    })
  );

  // WebSocket endpoint for worker connection
  app.get(
    '/ws/session/:sessionId/worker/:workerId',
    wsSameOriginGuard,
    wsAuthGuard,
    fileViewerAccessGuard,
    upgradeWebSocket((c) => {
      const sessionId = c.req.param('sessionId');
      const workerId = c.req.param('workerId');

      // Track connection ID for this WebSocket (used to detach callbacks on close)
      let connectionId: string | null = null;

      // Buffered sender for this connection, stored in outer scope so onClose/onError can dispose it
      let sender: BufferedWebSocketSender | null = null;

      // Flag to prevent setupStreamWorkerHandlers from running after WebSocket is already closed
      let connectionClosed = false;

      // One in-flight counter for both history message types on this connection
      // (request-history and request-history-range contend for the same
      // per-worker output lock).
      const historyLimiter = new HistoryInFlightLimiter(serverConfig.WORKER_WS_HISTORY_MAX_IN_FLIGHT);

      // Helper function to set up stream-worker (PTY or embedded-agent) handlers
      // after async activation/restore. Shared by both worker shapes because
      // the byte-offset/epoch/connectionCallbacks framing is content-agnostic
      // (isStreamWorker, worker-types.ts).
      //
      // Responsibilities: create the buffered sender, register connection
      // callbacks so NEW output starting from this point is delivered live,
      // send a server-restarted notification when applicable (PTY revive
      // only), and push the current activity state for agent / embedded-agent
      // workers. History is pull-based and NOT sent here: the client requests
      // it separately via a `request-history` message (handled in onMessage,
      // shared across all stream worker types) once it needs it -- e.g. when
      // the tab becomes visible.
      // @param wasRestored - true if PTY was restored (was hibernated), false if already active.
      //   Always false for embedded-agent workers (no restore path — every
      //   activation is restart-semantics; a fresh epoch, not an explicit
      //   server-restarted push, is what tells the client to invalidate cache).
      async function setupStreamWorkerHandlers(ws: WSContext, workerType: string, connectionStartTime: number, wasRestored: boolean) {
        if (connectionClosed) {
          return;
        }

        logger.info({ sessionId, workerId, workerType, wasRestored }, 'Worker WebSocket connected');

        // Create buffered sender for this connection
        sender = new BufferedWebSocketSender(
          ws,
          () => liveReadyState(ws),
          logger,
          workerId,
          50, // flush interval (ms)
          serverConfig.WORKER_OUTPUT_FLUSH_THRESHOLD,
        );

        // Register callbacks for new output
        connectionId = sessionManager.attachWorkerCallbacks(sessionId, workerId, {
          onData: (data, offset, epoch) => {
            sender?.send({ type: 'output', data, offset, epoch });
          },
          onExit: (exitCode, signal, reason) => {
            sender?.send({ type: 'exit', exitCode, signal, reason });
          },
          onActivityChange: (state: AgentActivityState) => {
            sender?.send({ type: 'activity', state });
          },
          // Transcript Restore (#1123) fast-path push -- see
          // EmbeddedAgentWorkerService. Reads the current epoch at send-time
          // (via getEmbeddedAgentRestoreInfo) rather than trusting the
          // callback's own info, so a stale epoch can never be sent.
          onRestoreInfo: () => {
            const info = sessionManager.getEmbeddedAgentRestoreInfo(sessionId, workerId);
            if (info) sender?.send({ type: 'restore-info', ...info });
          },
        });

        // Store connection metadata for cleanup in onClose/onError
        // This ensures callbacks are cleaned up even if close happens before connectionId is set in outer scope
        if (connectionId) {
          registry.setConnectionMetadata(ws, { sessionId, workerId, connectionId });
        }

        // If worker was restored (PTY was hibernated and is now active), send server-restarted notification
        // This tells the client to invalidate cached terminal state and request fresh history
        if (wasRestored) {
          sender?.send({ type: 'server-restarted', serverPid: currentServerPid });
          logger.info({ sessionId, workerId, serverPid: currentServerPid }, 'Sent server-restarted notification');
        }

        // History is now sent on-demand via request-history message (Pull model)
        // Client should send request-history when the tab becomes visible and needs history

        // Send current activity state on connection (for agent / embedded-agent
        // workers). Embedded-agent activity is loop-emitted and broadcast at
        // the END of activate() (see EmbeddedAgentWorkerService), which
        // happens BEFORE this connection's callbacks are attached above — a
        // freshly-connecting client would otherwise miss that broadcast, so
        // the current state is pushed explicitly here.
        if (workerType === 'agent' || workerType === 'embedded-agent') {
          const activityState = sessionManager.getWorkerActivityState(sessionId, workerId);
          if (activityState) {
            sender?.send({ type: 'activity', state: activityState });
          }
        }

        // Transcript Restore (#1123) bootstrap re-delivery: authoritative
        // path, fires for EVERY connection during the incarnation's
        // lifetime (not just the one that triggered activation) -- see
        // docs/design/embedded-agent-worker.md "Transcript Restore" § UI.
        if (workerType === 'embedded-agent' && !connectionClosed) {
          const restoreInfo = sessionManager.getEmbeddedAgentRestoreInfo(sessionId, workerId);
          if (restoreInfo) {
            sender?.send({ type: 'restore-info', ...restoreInfo });
          }
        }

        // Log total connection time
        const connectionEndTime = performance.now();
        const totalConnectionDuration = connectionEndTime - connectionStartTime;
        logger.info(
          { sessionId, workerId, workerType, durationMs: totalConnectionDuration.toFixed(2) },
          'Worker WebSocket connection completed'
        );
      }

      /**
       * Send error message to client before closing connection.
       * Error message includes a user-friendly message and optional error code.
       */
      function sendErrorAndClose(
        ws: WSContext,
        message: string,
        code: WorkerErrorCode,
        closeCode: number = WS_CLOSE_CODE.NORMAL_CLOSURE
      ): void {
        try {
          // Send error message first so client knows what went wrong
          const errorMsg: WorkerServerMessage = { type: 'error', message, code };
          ws.send(JSON.stringify(errorMsg));
          // Then send exit message for proper cleanup
          const exitMsg: WorkerServerMessage = { type: 'exit', exitCode: 1, signal: null };
          ws.send(JSON.stringify(exitMsg));
          ws.close(closeCode, message);
        } catch {
          // Ignore send/close errors (connection may already be closed)
        }
      }

      /**
       * Refuse a socket that onOpen has already registered. onOpen registers the socket before its checks run,
       * and a refused socket must not stay in the session's connection set: the deletion or pause sweep has
       * already run or will not run again, so nothing else would remove it. Idempotent for a socket the sweep
       * already removed.
       */
      function refuseOpenedSocket(ws: WSContext, message: string, code: WorkerErrorCode): void {
        registry.removeWorkerConnection(sessionId, workerId, ws);
        sendErrorAndClose(ws, message, code);
      }

      function refuseSocketOfDeletedSession(ws: WSContext): void {
        refuseOpenedSocket(ws, 'Session has been deleted', 'SESSION_DELETED');
      }

      /**
       * Send a non-fatal error message to the client WITHOUT closing the
       * socket. Used for embedded-agent activation failures and message
       * rejections (turn-in-progress, unsupported PTY messages) — per the
       * architect pre-directive (#1021), every spec error-table row must be
       * user-readable and must NOT silently close the connection.
       */
      function sendWorkerError(ws: WSContext, message: string, code: WorkerErrorCode): void {
        try {
          const errorMsg: WorkerServerMessage = { type: 'error', message, code };
          ws.send(JSON.stringify(errorMsg));
        } catch {
          // Ignore send errors (connection may already be closed)
        }
      }

      /**
       * Clean up all resources for a worker WebSocket connection.
       * Shared by onClose and onError to avoid duplicated cleanup logic.
       * @returns The effective connection ID used for callback detachment (for logging)
       */
      function cleanupWorkerConnection(ws: WSContext, sid: string, wid: string): string | null {
        connectionClosed = true;

        // Dispose buffered sender to clear flush timer and prevent stale sends
        sender?.dispose();

        // Get connection ID from metadata map as well as closure variable
        // This ensures cleanup works even if close/error happens during async setup
        const metadata = registry.getConnectionMetadata(ws);
        const effectiveConnectionId = connectionId || metadata?.connectionId || null;

        // Remove from connection tracking (both session-level, worker-level, and metadata)
        registry.removeWorkerConnection(sid, wid, ws);

        // Detach worker-specific resources (git-diff file watcher, or the
        // shared stream-worker callbacks -- PTY or embedded-agent, per the
        // isStreamWorker widening)
        const session = sessionManager.getSession(sid);
        const worker = session?.workers.find(w => w.id === wid);

        if (worker?.type === 'git-diff') {
          handleGitDiffDisconnection(sid, wid, ws).catch((err) => {
            logger.error({ sessionId: sid, workerId: wid, err }, 'Error cleaning up git-diff on WebSocket close/error');
          });
        } else if (worker?.type === 'file-viewer') {
          // The viewer's only resource is its watch subscription; it never attached stream-worker callbacks.
          handleFileViewerDisconnection(sid, wid, ws);
        } else if (effectiveConnectionId) {
          // Detach this connection's callbacks but keep the worker alive (any
          // stream worker -- PTY or embedded-agent). Other connections
          // (browser tabs) will continue receiving output, and the underlying
          // process/subprocess is not killed by a client disconnecting.
          sessionManager.detachWorkerCallbacks(sid, wid, effectiveConnectionId);
        }

        return effectiveConnectionId;
      }

      return {
        onOpen(_event: Event, ws: WSContext) {
          const connectionStartTime = performance.now();
          logger.info({ sessionId, workerId }, 'Worker WebSocket connection started');

          // Track this connection for session deletion notification and per-worker notifications
          registry.addWorkerConnection(sessionId, workerId, ws);

          const session = sessionManager.getSession(sessionId);
          if (!session) {
            refuseOpenedSocket(ws, 'Session not found', 'SESSION_DELETED');
            return;
          }

          const worker = session.workers.find(w => w.id === workerId);
          if (!worker) {
            refuseOpenedSocket(ws, 'Worker not found', 'WORKER_NOT_FOUND');
            return;
          }

          // A deleting session refuses every open before any branch can start an
          // activation, a restore or a watch: the deletion's kill loop and socket
          // notification have run or are about to, so a socket accepted now would
          // never be notified or closed. Deletion is terminal, so it is checked
          // before pausing. `addWorkerConnection` above is the first synchronous
          // line of onOpen and the manager marks the session before the deletion's
          // notification, so every socket is either registered when that notify
          // runs or refused here.
          if (sessionManager.isDeleting(sessionId)) {
            refuseSocketOfDeletedSession(ws);
            return;
          }

          // A pausing session answers every open (git-diff, file-viewer, PTY or
          // embedded-agent) with the same terminal SESSION_PAUSED close, before any
          // branch can start an activation or a watch: the pause teardown has run or
          // is about to, and a watch started now would outlive the session. The
          // manager-level guard and the per-branch SessionPausingError catches below
          // remain as the second line of defence.
          if (sessionManager.isPausing(sessionId)) {
            refuseOpenedSocket(ws, 'Session is pausing', 'SESSION_PAUSED');
            return;
          }

          if (worker.type === 'git-diff') {
            // Resolve the session's effective spawn user (the
            // worktree-owning OS user), NOT the authenticated viewer. For
            // shared sessions the spawn user is the shared account; using
            // the viewer's identity would reintroduce dubious-ownership
            // errors on user-owned worktrees. The auth guard (`wsAuthGuard`)
            // above guarantees the viewer is authenticated; the username
            // threaded to git is the worktree owner's, not the viewer's.
            (async () => {
              // Track this setup until it connects: a worker-wide teardown (stopWorkerWatching) that runs while
              // the spawn user is being resolved cannot see the socket, so it invalidates the pending setup.
              const setupKey = workerSetupKey(sessionId, workerId);
              const setup: PendingGitDiffSetup = { invalidationCause: null };
              const pending = pendingGitDiffSetups.get(setupKey) ?? new Set<PendingGitDiffSetup>();
              pending.add(setup);
              pendingGitDiffSetups.set(setupKey, pending);
              let spawnUsername: string;
              try {
                spawnUsername = await resolveSpawnUsername(
                  session.createdBy,
                  appContext.userRepository,
                );
              } finally {
                const current = pendingGitDiffSetups.get(setupKey);
                current?.delete(setup);
                if (current && current.size === 0) pendingGitDiffSetups.delete(setupKey);
              }
              // The socket may have closed while the spawn user was being resolved (its cleanup already ran and
              // found nothing registered), or the worker may have been torn down: connecting now would leave a
              // watch and a dead socket behind.
              if (connectionClosed) return;
              if (setup.invalidationCause !== null) {
                // The worker-wide teardown ran while the spawn user was being resolved: answer with its recorded cause.
                switch (setup.invalidationCause) {
                  case 'session-deletion':
                    refuseSocketOfDeletedSession(ws);
                    break;
                  case 'pause':
                    refuseOpenedSocket(ws, 'Session is pausing', 'SESSION_PAUSED');
                    break;
                  case 'worker-deletion':
                    refuseOpenedSocket(ws, 'Worker not found', 'WORKER_NOT_FOUND');
                    break;
                  default: {
                    const _exhaustive: never = setup.invalidationCause;
                    return _exhaustive;
                  }
                }
                return;
              }
              await handleGitDiffConnection(
                ws,
                sessionId,
                workerId,
                session.locationPath,
                (worker as GitDiffWorker).baseCommit,
                spawnUsername,
              );
            })().catch((err) => {
              logger.error({ sessionId, workerId, err }, 'Error handling git-diff connection');
              // Send error to client and close WebSocket on critical connection errors
              try {
                ws.send(JSON.stringify({ type: 'diff-error', error: 'Connection failed' }));
                ws.close(WS_CLOSE_CODE.INTERNAL_ERROR, 'Git diff connection failed');
              } catch {
                // Ignore send/close errors (connection may already be closed)
              }
            });
            return;
          }

          // The file viewer's socket is a server-to-client change feed over a
          // watch on the working directory (docs/design/file-viewer-worker.md,
          // "Live updates"). It sits below the pausing check on purpose: it
          // holds a watch subscription, so a pausing session must refuse it
          // like a stream worker. Access was checked before the upgrade.
          if (worker.type === 'file-viewer') {
            handleFileViewerConnection(ws, sessionId, workerId, session.locationPath);
            return;
          }

          // Handle embedded-agent workers differently: activate the loop
          // subprocess (idempotent no-op if already activated -- Phase 2's
          // in-flight guard already makes concurrent opens await the same
          // promise, so no extra guard is needed here) instead of restoring a
          // PTY. Every activation failure must surface as a WS error message
          // in the UI and must NOT close the socket silently (see
          // docs/design/embedded-agent-worker.md "WebSocket & client
          // protocol"). The enumerable, developer-authored reasons (dangling
          // definition, missing session.createdBy, ...) are forwarded
          // verbatim; unbounded/downstream reasons (dangling apiKeyRef,
          // spawn, filesystem, DB, ...) are replaced with a fixed generic
          // message -- see the catch block below.
          if (worker.type === 'embedded-agent') {
            (async () => {
              try {
                await sessionManager.activateEmbeddedAgentWorker(sessionId, workerId);
              } catch (err) {
                if (err instanceof SessionDeletingError) {
                  if (!connectionClosed) {
                    refuseSocketOfDeletedSession(ws);
                  }
                  return;
                }
                if (err instanceof ActivationSupersededError) {
                  if (connectionClosed) return;
                  // Deleted: not found. Replaced, or a deletion still running: ask again.
                  if (!sessionManager.getWorker(sessionId, workerId)) {
                    refuseOpenedSocket(ws, 'Worker not found', 'WORKER_NOT_FOUND');
                  } else {
                    refuseOpenedSocket(ws, AGENT_STOPPING_MESSAGE, 'ACTIVATION_FAILED');
                  }
                  return;
                }
                if (err instanceof ServerStoppingError) {
                  // As for a terminal: a close code the client reconnects after.
                  if (!connectionClosed) {
                    registry.removeWorkerConnection(sessionId, workerId, ws);
                    ws.close(WS_CLOSE_CODE.INTERNAL_ERROR, 'Server is shutting down');
                  }
                  return;
                }
                if (err instanceof SessionPausingError) {
                  // Same terminal answer a socket open at pause time gets.
                  if (!connectionClosed) {
                    refuseOpenedSocket(ws, 'Session is pausing', 'SESSION_PAUSED');
                  }
                  return;
                }
                // Only the enumerable, developer-authored reasons (marked by
                // EmbeddedAgentActivationError) are safe to forward verbatim.
                // Everything else (provider key loading, spawn, filesystem,
                // DB, ...) is replaced with a fixed generic message client-side
                // -- the full error still reaches the server-side log below.
                const message =
                  err instanceof EmbeddedAgentActivationError
                    ? err.message
                    : GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE;
                logger.warn({ sessionId, workerId, err }, 'Embedded-agent activation failed');
                if (!connectionClosed) {
                  sendWorkerError(ws, message, 'ACTIVATION_FAILED');
                }
                return;
              }

              if (connectionClosed) {
                return;
              }

              // wasRestored is always false here: embedded-agent has no revive
              // path (every activation is restart-semantics), so the client
              // learns about a reset conversation via the fresh epoch minted
              // in activate(), not an explicit server-restarted push.
              await setupStreamWorkerHandlers(ws, worker.type, connectionStartTime, false);
            })().catch((err) => {
              logger.error({ sessionId, workerId, err }, 'Error activating embedded-agent worker');
            });
            return;
          }

          // PTY-based worker handling (agent/terminal)
          // Restore worker if it doesn't exist internally (e.g., after server restart)
          // Note: restoreWorker is async, so we handle it with .then()/.catch()
          sessionManager.restoreWorker(sessionId, workerId).then(async (result) => {
            if (connectionClosed) {
              return;
            }

            if (!result.success) {
              logger.warn({ sessionId, workerId, errorCode: result.errorCode }, 'Failed to restore PTY worker');
              sendErrorAndClose(ws, result.message, result.errorCode);
              return;
            }

            await setupStreamWorkerHandlers(ws, result.worker.type, connectionStartTime, result.wasRestored);
          }).catch((err) => {
            if (err instanceof SessionDeletingError) {
              refuseSocketOfDeletedSession(ws);
              return;
            }
            if (err instanceof SessionPausingError) {
              refuseOpenedSocket(ws, 'Session is pausing', 'SESSION_PAUSED');
              return;
            }
            if (err instanceof ServerStoppingError) {
              // The worker has not ended: no exit message, and a close code the client reconnects after.
              registry.removeWorkerConnection(sessionId, workerId, ws);
              ws.close(WS_CLOSE_CODE.INTERNAL_ERROR, 'Server is shutting down');
              return;
            }
            logger.error({ sessionId, workerId, err }, 'Error restoring PTY worker');
            sendErrorAndClose(ws, 'Worker activation error', 'ACTIVATION_FAILED', WS_CLOSE_CODE.INTERNAL_ERROR);
          });
        },
        onMessage(event: MessageEvent<WSMessageReceive>, ws: WSContext) {
          const rawData = extractMessageData(event.data);
          const data = typeof rawData === 'string'
            ? rawData
            : new TextDecoder().decode(rawData);

          // Get session to check worker type
          const session = sessionManager.getSession(sessionId);
          if (!session) return;

          const worker = session.workers.find(w => w.id === workerId);
          if (!worker) return;

          // The viewer's socket carries no client messages: answer, keep the socket open.
          if (worker.type === 'file-viewer') {
            handleFileViewerMessage(ws);
            return;
          }

          // Handle git-diff messages differently
          if (worker.type === 'git-diff') {
            handleGitDiffMessage(
              ws,
              sessionId,
              workerId,
              session.locationPath,
              data
            ).catch((err) => {
              logger.error({ sessionId, workerId, err }, 'Error handling git-diff message');
              // Send error to client (but don't close connection for message errors)
              try {
                ws.send(JSON.stringify({ type: 'diff-error', error: 'Failed to process message' }));
              } catch {
                // Ignore send errors (connection may be closed)
              }
            });
            return;
          }

          // Parse once, up front. A parse failure is handled explicitly below,
          // per worker type: embedded-agent workers reject it (their branch is
          // terminal, see below); other stream workers fall through to
          // handleWorkerMessage, which re-parses and silently ignores non-JSON
          // input (unchanged legacy behavior for PTY workers).
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = undefined;
          }
          const parsedObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;

          // Shared history-request handling for stream workers (PTY +
          // embedded-agent): the byte-offset/epoch/history machinery is
          // content-agnostic (isStreamWorker), so both worker shapes are
          // served identically here, before any worker-type branch below.
          if (parsedObj && parsedObj.type === 'request-history') {
            // Handle request-history: send history to client with timeout and line limit
            const HISTORY_REQUEST_TIMEOUT_MS = 5000;
            // Extract fromOffset from the request (optional, defaults to 0)
            const fromOffset = typeof parsedObj.fromOffset === 'number' ? parsedObj.fromOffset : 0;

            // Epoch for the fallback / timeout paths that do not read the
            // manifest. Successful reads carry the manifest epoch instead.
            const fallbackEpoch = sessionManager.getWorkerEpoch(sessionId, workerId) ?? 0;

            if (!historyLimiter.tryAcquire()) {
              const message = reportHistoryOverCap(historyLimiter, { sessionId, workerId, type: 'request-history' });
              try {
                const errorMsg: WorkerServerMessage = { type: 'error', message, code: 'HISTORY_LOAD_FAILED' };
                ws.send(JSON.stringify(errorMsg));
              } catch {
                // Connection may be closed
              }
              return;
            }

            // Line cap: the initial-load limit for fromOffset 0, and the
            // recent-window fallback cap for the archived-out / stale branches
            // of an incremental read (§3.1).
            const maxLines = serverConfig.WORKER_OUTPUT_INITIAL_HISTORY_LINES;

            // The slot is tied to the read itself, not to the race: the race
            // decides what the client is told (a timeout answers it at once),
            // the slot decides what may still be issued, so a never-settling
            // read keeps occupying its slot and at most N reads per
            // connection can ever sit in the per-worker lock queue.
            const historyRead = sessionManager.getWorkerOutputHistory(
              sessionId,
              workerId,
              fromOffset,
              maxLines
            );
            const releaseHistorySlot = (): void => historyLimiter.release();
            historyRead.then(releaseHistorySlot, releaseHistorySlot);

            raceWithTimeout(
              historyRead,
              HISTORY_REQUEST_TIMEOUT_MS,
              'History request timeout',
            )
              .then((historyResult) => {
                if (historyResult) {
                  const historyMsg: WorkerServerMessage = {
                    type: 'history',
                    data: historyResult.data,
                    offset: historyResult.offset,
                    startOffset: historyResult.startOffset,
                    epoch: historyResult.epoch,
                  };
                  ws.send(JSON.stringify(historyMsg));
                  logger.debug({ sessionId, workerId, dataLength: historyResult.data.length, offset: historyResult.offset, startOffset: historyResult.startOffset, fromOffset }, 'Sent history on request');
                } else {
                  // Fallback to in-memory buffer (only for initial load)
                  if (fromOffset === 0) {
                    const history = sessionManager.getWorkerOutputBuffer(sessionId, workerId);
                    if (history) {
                      const byteLength = Buffer.byteLength(history, 'utf-8');
                      const historyMsg: WorkerServerMessage = {
                        type: 'history',
                        data: history,
                        offset: byteLength,
                        startOffset: 0,
                        epoch: fallbackEpoch,
                      };
                      ws.send(JSON.stringify(historyMsg));
                      logger.debug({ sessionId, workerId, dataLength: history.length }, 'Sent buffer history on request');
                    } else {
                      // No history available - send empty history with offset 0
                      const historyMsg: WorkerServerMessage = {
                        type: 'history',
                        data: '',
                        offset: 0,
                        startOffset: 0,
                        epoch: fallbackEpoch,
                      };
                      ws.send(JSON.stringify(historyMsg));
                      logger.debug({ sessionId, workerId }, 'Sent empty history on request');
                    }
                  } else {
                    // Incremental sync with no new data - send empty with current offset
                    const historyMsg: WorkerServerMessage = {
                      type: 'history',
                      data: '',
                      offset: fromOffset,
                      startOffset: fromOffset,
                      epoch: fallbackEpoch,
                    };
                    ws.send(JSON.stringify(historyMsg));
                    logger.debug({ sessionId, workerId, fromOffset }, 'Sent empty incremental history on request');
                  }
                }
              })
              .catch((err) => {
                const isTimeout = err.message === 'History request timeout';

                if (isTimeout) {
                  // Timeout is not a fatal error - worker is still operational.
                  // Send empty history with timedOut flag so client can decide how to proceed.
                  // Client can show a warning toast but continue using the terminal.
                  logger.warn({ sessionId, workerId }, 'History request timed out, sending empty history with timeout flag');
                  try {
                    const historyMsg: WorkerServerMessage = {
                      type: 'history',
                      data: '',
                      offset: fromOffset,
                      startOffset: fromOffset,
                      epoch: fallbackEpoch,
                      timedOut: true,
                    };
                    ws.send(JSON.stringify(historyMsg));
                  } catch {
                    // Connection may be closed
                  }
                } else {
                  // Non-timeout errors are actual failures
                  logger.error({ sessionId, workerId, err }, 'Error sending history on request');
                  try {
                    const errorMsg: WorkerServerMessage = {
                      type: 'error',
                      message: 'Failed to load terminal history. Try switching workers or refreshing.',
                      code: 'HISTORY_LOAD_FAILED'
                    };
                    ws.send(JSON.stringify(errorMsg));
                  } catch {
                    // Connection may be closed
                  }
                }
              });
            return;
          }

          // Backwards range fetch (§5.1): served on the same socket, with its
          // own boundary validation, 5s timeout guard, and HISTORY_LOAD_FAILED
          // error path — all inside the dedicated handler.
          if (parsedObj && parsedObj.type === 'request-history-range') {
            void handleHistoryRangeRequest(
              ws,
              sessionId,
              workerId,
              parsedObj,
              sessionManager,
              { limiter: historyLimiter },
            );
            return;
          }

          // embedded-agent workers accept a distinct client message set
          // (EmbeddedAgentClientMessage). This branch is TERMINAL: every
          // message reaching here for an embedded-agent worker is either
          // handled or explicitly rejected via sendWorkerError -- it must
          // never fall through to the PTY-only handleWorkerMessage call
          // below (which would silently no-op unsupported types, and could
          // otherwise be reached by e.g. an `image` message). request-history
          // / request-history-range are shared (handled above, before this
          // branch) since the byte-offset/epoch history machinery is
          // content-agnostic (isStreamWorker).
          //
          // Deviation from the literal spec text: the spec's WS section says
          // to add "valibot schemas alongside the existing ones" for these
          // message types, but there is no WorkerClientMessageSchema (or any
          // valibot schema) for the existing input/resize/request-history
          // message shapes anywhere in packages/shared/src/schemas/ -- those
          // are hand-validated in worker-handler.ts's validateWorkerMessage.
          // Per this repo's Q1.5 rule (code is reality, cite it over the
          // doc), embedded-agent client messages are validated the same
          // hand-written way here, for consistency with their siblings.
          if (worker.type === 'embedded-agent') {
            if (!parsedObj) {
              sendWorkerError(ws, 'Invalid message: expected a JSON object', 'UNSUPPORTED_OPERATION');
              return;
            }

            switch (parsedObj.type) {
              case 'embedded-user-message': {
                if (typeof parsedObj.text !== 'string') {
                  logger.warn({ sessionId, workerId }, 'Invalid embedded-user-message: text must be a string');
                  sendWorkerError(ws, 'Invalid embedded-user-message: text must be a string', 'UNSUPPORTED_OPERATION');
                  return;
                }
                const text = parsedObj.text;

                if (
                  parsedObj.clientMessageId !== undefined &&
                  typeof parsedObj.clientMessageId !== 'string'
                ) {
                  logger.warn(
                    { sessionId, workerId },
                    'Invalid embedded-user-message: clientMessageId must be a string',
                  );
                  sendWorkerError(
                    ws,
                    'Invalid embedded-user-message: clientMessageId must be a string',
                    'UNSUPPORTED_OPERATION',
                  );
                  return;
                }
                if (
                  typeof parsedObj.clientMessageId === 'string' &&
                  parsedObj.clientMessageId.length > EMBEDDED_CLIENT_MESSAGE_ID_MAX_LENGTH
                ) {
                  logger.warn(
                    { sessionId, workerId, length: parsedObj.clientMessageId.length },
                    'Invalid embedded-user-message: clientMessageId exceeds the length cap',
                  );
                  sendWorkerError(
                    ws,
                    `Invalid embedded-user-message: clientMessageId exceeds the ${EMBEDDED_CLIENT_MESSAGE_ID_MAX_LENGTH}-character limit`,
                    'UNSUPPORTED_OPERATION',
                  );
                  return;
                }
                const clientMessageId: string | undefined = parsedObj.clientMessageId;

                const textByteLength = Buffer.byteLength(text, 'utf-8');
                if (textByteLength > EMBEDDED_USER_MESSAGE_MAX_BYTES) {
                  logger.warn(
                    { sessionId, workerId, textByteLength, maxBytes: EMBEDDED_USER_MESSAGE_MAX_BYTES },
                    'Rejected embedded-user-message: text exceeds the wire byte cap',
                  );
                  sendWorkerError(
                    ws,
                    `Message too large: ${textByteLength} bytes exceeds the ${EMBEDDED_USER_MESSAGE_MAX_BYTES}-byte limit`,
                    'MESSAGE_TOO_LARGE',
                  );
                  return;
                }

                void sessionManager.sendEmbeddedAgentUserMessage(sessionId, workerId, text, clientMessageId).then((result) => {
                  if (result.ok) return;
                  // Switch on the machine-checkable `code`, not the
                  // human-readable `error` string -- a future wording tweak
                  // in EmbeddedAgentWorkerService.sendUserMessage must not
                  // silently change which WorkerErrorCode is derived here.
                  switch (result.code) {
                    case 'TURN_IN_PROGRESS':
                      sendWorkerError(ws, result.error, 'TURN_IN_PROGRESS');
                      return;
                    case 'NOT_ACTIVATED':
                    case 'WRITE_FAILED':
                    case 'STOPPING':
                      sendWorkerError(ws, result.error, 'ACTIVATION_FAILED');
                      return;
                    default: {
                      const _exhaustive: never = result.code;
                      logger.warn({ sessionId, workerId, code: _exhaustive }, 'Unknown sendUserMessage error code');
                      sendWorkerError(ws, result.error, 'ACTIVATION_FAILED');
                    }
                  }
                }).catch((err) => {
                  logger.error({ sessionId, workerId, err }, 'Error forwarding embedded-user-message');
                  sendWorkerError(ws, 'Failed to send message', 'ACTIVATION_FAILED');
                });
                return;
              }

              case 'embedded-cancel': {
                const forwarded = sessionManager.cancelEmbeddedAgentTurn(sessionId, workerId);
                if (!forwarded) {
                  logger.debug({ sessionId, workerId }, 'embedded-cancel had no effect (worker not activated)');
                }
                return;
              }

              default:
                // Includes input/resize/image and any other unrecognized
                // type: every non-supported message is explicitly rejected
                // here rather than falling through to PTY handling below —
                // `image` was reachable that way before this branch was
                // made terminal.
                sendWorkerError(
                  ws,
                  `embedded-agent workers do not support "${String(parsedObj.type)}" messages`,
                  'UNSUPPORTED_OPERATION',
                );
                return;
            }
          }

          // PTY-based worker message handling (input, resize, image)
          handleWorkerMessage(ws, sessionId, workerId, data);
        },
        onClose(_event: CloseEvent, ws: WSContext) {
          const effectiveConnectionId = cleanupWorkerConnection(ws, sessionId, workerId);
          logger.info({ sessionId, workerId, connectionId: effectiveConnectionId }, 'Worker WebSocket disconnected');
        },
        onError(event: Event, ws: WSContext) {
          const effectiveConnectionId = cleanupWorkerConnection(ws, sessionId, workerId);
          logger.error({ sessionId, workerId, connectionId: effectiveConnectionId, event }, 'Worker WebSocket error');
        },
      };
    })
  );
}
