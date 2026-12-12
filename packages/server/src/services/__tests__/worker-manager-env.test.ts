import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { WorkerManager } from '../worker-manager.js';
import { SingleUserMode, type UserMode, type PtySpawnRequest } from '../user-mode.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { buildInternalAgentWorker, buildInternalQuickSession, buildInternalTerminalWorker } from '../../__tests__/utils/build-test-data.js';

/**
 * @internal Reaches WorkerManager's private `userMode` collaborator so a
 * test can monkey-patch `spawnPty` and capture the request object passed
 * to it. No public observable exposes the collaborator directly. Bracket
 * access works because the member is declared `private` (not `#private`).
 */
function getUserModeForTest(manager: WorkerManager): UserMode {
  return manager['userMode'];
}

/**
 * Tests for AgentConsole context environment variable injection.
 *
 * Verifies that agent worker PTY processes receive AGENT_CONSOLE_* env vars
 * for self-awareness and MCP tool integration, while terminal workers do not.
 */
// The activation recheck only compares session identity; no WorkerManager here installs the recheck.
const testSession = buildInternalQuickSession();

describe('WorkerManager - AgentConsole env var injection', () => {
  const ptyFactory = createMockPtyFactory(20000);
  let workerManager: WorkerManager;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({ '/test/config/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = '/test/config';

    // Use in-memory database for test isolation
    await initializeDatabase(':memory:');

    const db = getDatabase();
    const agentManager = await AgentManager.create(new SqliteAgentRepository(db));

    ptyFactory.reset();
    const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
    workerManager = new WorkerManager(userMode, agentManager, new WorkerOutputFileManager());
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
  });

  /**
   * Extract the env object from the most recent PTY spawn call.
   * The mock spawn is called as spawn(command, args, options).
   */
  function getLastSpawnEnv(): Record<string, string> | undefined {
    const calls = ptyFactory.spawn.mock.calls;
    const lastCall = calls[calls.length - 1];
    return lastCall[2]?.env;
  }

  describe('agent worker PTY processes', () => {
    it('should include AGENT_CONSOLE_BASE_URL with server port', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env).toBeDefined();
      // serverConfig.PORT defaults to process.env.PORT || '3457'
      expect(env!.AGENT_CONSOLE_BASE_URL).toMatch(/^http:\/\/localhost:\d+$/);
    });

    it('should include AGENT_CONSOLE_SESSION_ID', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-abc-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_SESSION_ID).toBe('session-abc-123');
    });

    it('should include AGENT_CONSOLE_WORKER_ID matching the worker id', async () => {
      const worker = buildInternalAgentWorker({ id: 'worker-xyz-789' });

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_WORKER_ID).toBe('worker-xyz-789');
    });

    it('should include AGENT_CONSOLE_REPOSITORY_ID for worktree sessions', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        repositoryId: 'repo-456',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_REPOSITORY_ID).toBe('repo-456');
    });

    it('should NOT include AGENT_CONSOLE_REPOSITORY_ID for quick sessions', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        // repositoryId is not provided (quick session)
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_REPOSITORY_ID).toBeUndefined();
    });

    it('should include all four env vars for worktree sessions', async () => {
      const worker = buildInternalAgentWorker({ id: 'wkr-all-four' });

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'sess-all-four',
        locationPath: '/test/worktree/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        repositoryId: 'repo-all-four',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_BASE_URL).toBeDefined();
      expect(env!.AGENT_CONSOLE_SESSION_ID).toBe('sess-all-four');
      expect(env!.AGENT_CONSOLE_WORKER_ID).toBe('wkr-all-four');
      expect(env!.AGENT_CONSOLE_REPOSITORY_ID).toBe('repo-all-four');
    });

    it('should use the exact port from serverConfig for AGENT_CONSOLE_BASE_URL', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env).toBeDefined();
      // serverConfig.PORT defaults to process.env.PORT || '3457'
      const expectedPort = process.env.PORT || '3457';
      expect(env!.AGENT_CONSOLE_BASE_URL).toBe(`http://localhost:${expectedPort}`);
    });

    it('should include AGENT_CONSOLE_REPOSITORY_ID when repositoryId contains special characters', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        repositoryId: 'org/repo-name',
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_REPOSITORY_ID).toBe('org/repo-name');
    });

    it('gives the agent process the variables of its repository', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: { CLAUDE_CONFIG_DIR: '/srv/claude-config' },
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        revived: false,
      });

      expect(getLastSpawnEnv()!.CLAUDE_CONFIG_DIR).toBe('/srv/claude-config');
    });

    it('should not overwrite AGENT_CONSOLE vars with repository env vars', async () => {
      const worker = buildInternalAgentWorker({ id: 'real-worker' });

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'real-session',
        locationPath: '/test/path',
        repositoryEnvVars: {
          // Attempt to override via repository env vars
          AGENT_CONSOLE_BASE_URL: 'http://malicious:9999',
          AGENT_CONSOLE_SESSION_ID: 'spoofed-session',
        },
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        repositoryId: 'repo-1',
        revived: false,
      });

      const env = getLastSpawnEnv();
      // AgentConsole env vars are applied after repositoryEnvVars, so they take precedence
      expect(env!.AGENT_CONSOLE_BASE_URL).not.toBe('http://malicious:9999');
      expect(env!.AGENT_CONSOLE_SESSION_ID).toBe('real-session');
      expect(env!.AGENT_CONSOLE_WORKER_ID).toBe('real-worker');
    });
  });

  describe('parent session env vars for agent workers', () => {
    it('should include AGENT_CONSOLE_PARENT_SESSION_ID when parentSessionId is provided', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        context: { parentSessionId: 'parent-sess-abc' },
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_PARENT_SESSION_ID).toBe('parent-sess-abc');
    });

    it('should include AGENT_CONSOLE_PARENT_WORKER_ID when parentWorkerId is provided', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        context: { parentWorkerId: 'parent-wkr-xyz' },
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_PARENT_WORKER_ID).toBe('parent-wkr-xyz');
    });

    it('should NOT include parent env vars when context is not provided', async () => {
      const worker = buildInternalAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        // context is intentionally omitted
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_PARENT_SESSION_ID).toBeUndefined();
      expect(env!.AGENT_CONSOLE_PARENT_WORKER_ID).toBeUndefined();
    });

    it('should not allow repository env vars to overwrite parent env vars', async () => {
      const worker = buildInternalAgentWorker({ id: 'secure-worker' });

      await workerManager.activateAgentWorkerPty(worker, {
        session: testSession,
        sessionId: 'secure-session',
        locationPath: '/test/path',
        repositoryEnvVars: {
          // Attempt to spoof parent env vars via repository settings
          AGENT_CONSOLE_PARENT_SESSION_ID: 'spoofed-parent-session',
          AGENT_CONSOLE_PARENT_WORKER_ID: 'spoofed-parent-worker',
        },
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        agentId: 'claude-code',
        startupIntent: 'fresh',
        context: {
          parentSessionId: 'real-parent-session',
          parentWorkerId: 'real-parent-worker',
        },
        revived: false,
      });

      const env = getLastSpawnEnv();
      // AgentConsole env vars are applied after repositoryEnvVars, so they take precedence
      expect(env!.AGENT_CONSOLE_PARENT_SESSION_ID).toBe('real-parent-session');
      expect(env!.AGENT_CONSOLE_PARENT_WORKER_ID).toBe('real-parent-worker');
    });
  });

  describe('terminal worker PTY processes', () => {
    it('should NOT include any AGENT_CONSOLE env vars', async () => {
      const worker = buildInternalTerminalWorker();

      await workerManager.activateTerminalWorkerPty(worker, {
        session: testSession,
        sessionId: 'session-123',
        locationPath: '/test/path',
        repositoryEnvVars: {},
        username: 'testuser',
        resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
        revived: false,
      });

      const env = getLastSpawnEnv();
      expect(env).toBeDefined();
      expect(env!.AGENT_CONSOLE_BASE_URL).toBeUndefined();
      expect(env!.AGENT_CONSOLE_SESSION_ID).toBeUndefined();
      expect(env!.AGENT_CONSOLE_WORKER_ID).toBeUndefined();
      expect(env!.AGENT_CONSOLE_REPOSITORY_ID).toBeUndefined();
    });
  });

  // ===========================================================================
  // Issue #918: sshAuthSockFallback propagation from context to spawnPty
  // ===========================================================================
  //
  // The delegated `delegate_to_worktree` path populates
  // `SessionCreationContext.sshAuthSockFallback`; the in-memory session keeps
  // it in `InternalSession.sshAuthSockFallback`; on worker activation the
  // value is read from `context.sshAuthSockFallback` and threaded into the
  // PTY spawn request. Verified here by capturing the request shape via
  // SingleUserMode.spawnPty — even though the SingleUserMode path ignores the
  // field for env semantics (PTY direct path), the field MUST still reach the
  // user-mode layer so MultiUserMode can use it.
  describe('Issue #918: sshAuthSockFallback in PTY spawn request', () => {
    // SingleUserMode passes the PtySpawnRequest through to spawnDirectPty
    // which discards the field at the env-layer; for verification we wrap
    // the userMode's `spawnPty` inline below and capture the request shape
    // itself (this is the layer the WorkerManager hands the request to).
    it('forwards context.sshAuthSockFallback to userMode.spawnPty as request.sshAuthSockFallback (agent)', async () => {
      const worker = buildInternalAgentWorker({ id: 'wkr-ssh-fwd' });

      // Capture the PtySpawnRequest by monkey-patching the userMode's
      // spawnPty. The internal WorkerManager already holds the userMode
      // reference; we intercept on the next call.
      const captured: { request?: PtySpawnRequest } = {};
      const userModeRef = getUserModeForTest(workerManager);
      const origSpawnPty = userModeRef.spawnPty.bind(userModeRef);
      userModeRef.spawnPty = (req: PtySpawnRequest) => {
        captured.request = req;
        return origSpawnPty(req);
      };

      try {
        await workerManager.activateAgentWorkerPty(worker, {
          session: testSession,
          sessionId: 'sess-ssh-fwd',
          locationPath: '/test/path',
          repositoryEnvVars: {},
          username: 'testuser',
          resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
          agentId: 'claude-code',
          startupIntent: 'fresh',
          context: {
            sshAuthSockFallback: '/home/testuser/.1password/agent.sock',
          },
          revived: false,
        });
      } finally {
        userModeRef.spawnPty = origSpawnPty;
      }

      const req = captured.request as { type: string; sshAuthSockFallback?: string };
      expect(req).toBeDefined();
      expect(req.type).toBe('agent');
      expect(req.sshAuthSockFallback).toBe('/home/testuser/.1password/agent.sock');
    });

    it('forwards undefined when context.sshAuthSockFallback is not set (default / back-compat)', async () => {
      const worker = buildInternalAgentWorker({ id: 'wkr-ssh-default' });

      const captured: { request?: PtySpawnRequest } = {};
      const userModeRef = getUserModeForTest(workerManager);
      const origSpawnPty = userModeRef.spawnPty.bind(userModeRef);
      userModeRef.spawnPty = (req: PtySpawnRequest) => {
        captured.request = req;
        return origSpawnPty(req);
      };

      try {
        await workerManager.activateAgentWorkerPty(worker, {
          session: testSession,
          sessionId: 'sess-ssh-default',
          locationPath: '/test/path',
          repositoryEnvVars: {},
          username: 'testuser',
          resolver: new SessionDataPathResolver('/test/config/_quick', '/test/config'),
          agentId: 'claude-code',
          startupIntent: 'fresh',
          // No context.sshAuthSockFallback
          revived: false,
        });
      } finally {
        userModeRef.spawnPty = origSpawnPty;
      }

      const req = captured.request as { sshAuthSockFallback?: string };
      expect(req).toBeDefined();
      expect(req.sshAuthSockFallback).toBeUndefined();
    });
  });
});
