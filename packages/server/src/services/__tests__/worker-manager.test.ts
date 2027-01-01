/**
 * Unit tests for WorkerManager.
 *
 * Tests the core worker lifecycle: initialization, PTY activation (idempotency),
 * I/O operations, cleanup, PTY detachment, activity state detection, and public conversion.
 *
 * Uses mock PTY provider via dependency injection (no mock.module needed).
 */
import { describe, it, expect, beforeEach, afterEach, mock, jest, spyOn, setSystemTime } from 'bun:test';
import { rootLogger } from '../../lib/logger.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import {
  buildInternalGitDiffWorker,
  buildInternalFileViewerWorker,
  buildPersistedFileViewerWorker,
  buildInternalEmbeddedAgentWorker,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildPersistedGitDiffWorker,
  buildPersistedEmbeddedAgentWorker,
  buildInternalQuickSession,
} from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { WorkerManager } from '../worker-manager.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import { SingleUserMode, SpawnCwdMissingError } from '../user-mode.js';
import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import { formatFieldValue } from '../../lib/pty-notification.js';
import type { assertSpawnCwdExists } from '../user-mode.js';
import type {
  InternalAgentWorker,
  InternalTerminalWorker,
} from '../worker-types.js';
import type { PersistedAgentWorker, PersistedTerminalWorker, PersistedGitDiffWorker } from '../../repositories/persisted-types.js';
import type { EmbeddedAgentDefinition } from '@agent-console/shared';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import type { LookupOsUserFn } from '../os-user-lookup.js';
import { isMultiUserAuthMode, type runAsUser, type RunAsUserOpts } from '../privilege-elevation.js';
import type { listDescendantPids, signalPids } from '../../lib/process-tree.js';
import * as os from 'node:os';
import * as fs from 'fs/promises';

const TEST_CONFIG_DIR = '/test/config';

// The captured session whose identity the spawn recheck compares.
const testSession = buildInternalQuickSession();

describe('WorkerManager', () => {
  const ptyFactory = createMockPtyFactory(10000);
  let workerManager: WorkerManager;
  let agentManager: AgentManager;

  beforeEach(async () => {
    await closeDatabase();

    resetGitMocks();
    // '/test/project' must exist on the memfs volume (Issue #1892): the real
    // assertSpawnCwdExists -- the default for WorkerManager's assertSpawnCwdFn
    // seam -- now runs before every PTY spawn and stats this exact path, since
    // it is defaultAgentActivationParams' / defaultTerminalActivationParams'
    // locationPath. Without this directory entry, every activation test in
    // this file (not just the new Issue #1892 tests) would reject with
    // SpawnCwdMissingError.
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/project': null });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));

    ptyFactory.reset();
    const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
    workerManager = new WorkerManager(userMode, agentManager, new WorkerOutputFileManager());
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
  });

  // ========== Helpers ==========

  function createTestAgentWorker(id = 'agent-1'): InternalAgentWorker {
    return workerManager.initializeAgentWorker({
      id,
      name: 'Test Agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
    });
  }

  function createTestTerminalWorker(id = 'terminal-1'): InternalTerminalWorker {
    return workerManager.initializeTerminalWorker({
      id,
      name: 'Test Terminal',
      createdAt: new Date().toISOString(),
    });
  }

  const defaultResolver = new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR);

  const defaultAgentActivationParams = {
    session: testSession,
    sessionId: 'session-1',
    locationPath: '/test/project',
    repositoryEnvVars: {},
    username: 'testuser',
    resolver: defaultResolver,
    agentId: CLAUDE_CODE_AGENT_ID,
    startupIntent: 'fresh' as const,
    revived: false,
  };

  const defaultTerminalActivationParams = {
    session: testSession,
    sessionId: 'session-1',
    locationPath: '/test/project',
    repositoryEnvVars: {},
    username: 'testuser',
    resolver: defaultResolver,
    revived: false,
  };

  // ========== Worker Initialization ==========

  describe('initializeAgentWorker', () => {
    it('should create an agent worker with pty: null', () => {
      const worker = createTestAgentWorker();

      expect(worker.id).toBe('agent-1');
      expect(worker.type).toBe('agent');
      expect(worker.pty).toBeNull();
      expect(worker.outputBuffer).toBe('');
      expect(worker.outputOffset).toBe(0);
      expect(worker.activityState).toBe('unknown');
      expect(worker.activityDetector).toBeNull();
      expect(worker.connectionCallbacks.size).toBe(0);
    });

    it('should use provided agentId', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'w-1',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      expect(worker.agentId).toBe(CLAUDE_CODE_AGENT_ID);
    });

    it('defaults deliverInitialPromptOnActivation to false when omitted (Issue #1236)', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'w-no-flag',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      expect(worker.deliverInitialPromptOnActivation).toBe(false);
    });

    it('threads deliverInitialPromptOnActivation: true through to the worker (Issue #1236)', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'w-with-flag',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
        deliverInitialPromptOnActivation: true,
      });

      expect(worker.deliverInitialPromptOnActivation).toBe(true);
    });

    it('defaults model/reasoningEffort to null when omitted (Issue #1541)', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'w-no-override',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      expect(worker.model).toBeNull();
      expect(worker.reasoningEffort).toBeNull();
    });

    it('threads model/reasoningEffort through to the worker (Issue #1541)', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'w-with-override',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
      });

      expect(worker.model).toBe('claude-opus-4-6');
      expect(worker.reasoningEffort).toBe('high');
    });
  });

  describe('toPublicWorker: terminal agent model override (Issue #2410)', () => {
    it('carries the override when set and omits the field when there is none', () => {
      const worker = createTestAgentWorker();
      expect(workerManager.toPublicWorker(worker)).not.toHaveProperty('model');

      worker.model = 'opus-x';
      worker.reasoningEffort = 'high';

      expect(workerManager.toPublicWorker(worker)).toMatchObject({ model: 'opus-x', reasoningEffort: 'high' });
    });
  });

  describe('initializeTerminalWorker', () => {
    it('should create a terminal worker with pty: null', () => {
      const worker = createTestTerminalWorker();

      expect(worker.id).toBe('terminal-1');
      expect(worker.type).toBe('terminal');
      expect(worker.pty).toBeNull();
      expect(worker.outputBuffer).toBe('');
      expect(worker.outputOffset).toBe(0);
      expect(worker.connectionCallbacks.size).toBe(0);
    });
  });

  describe('initializeFileViewerWorker', () => {
    it('returns a bare in-process worker: no PTY, no buffer, no callbacks, no type-specific field', () => {
      const worker = workerManager.initializeFileViewerWorker({
        id: 'fv-1',
        name: 'File Viewer',
        createdAt: '2026-01-01T00:00:00.000Z',
      });

      expect(worker).toEqual({
        id: 'fv-1',
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    });
  });

  describe('initializeGitDiffWorker', () => {
    it('stores the computed default base spec (not a resolved hash) when no baseCommit is provided', async () => {
      // origin/main exists → computeDefaultBaseSpec returns the merge-base spec.
      mockGit.getDefaultBranch.mockImplementation(() => Promise.resolve('main'));
      mockGit.gitRefExists.mockImplementation((ref: string) =>
        Promise.resolve(ref === 'origin/main'),
      );
      // If the implementation incorrectly resolved the spec to a hash, this would
      // be the value it stored. The assertion below proves it stores the spec, not this.
      mockGit.getMergeBaseSafe.mockImplementation(() => Promise.resolve('resolvedhash123'));

      const worker = await workerManager.initializeGitDiffWorker({
        id: 'git-diff-default',
        name: 'Diff',
        createdAt: new Date().toISOString(),
        locationPath: '/repo',
        requestUser: null,
      });

      expect(worker.type).toBe('git-diff');
      expect(worker.baseCommit).toBe('merge-base:origin/main');
      // The spec must NOT be pre-resolved to a hash at init time.
      expect(worker.baseCommit).not.toBe('resolvedhash123');
    });

    it('falls back to the local merge-base spec when origin/<default> does not exist', async () => {
      mockGit.getDefaultBranch.mockImplementation(() => Promise.resolve('develop'));
      mockGit.gitRefExists.mockImplementation(() => Promise.resolve(false));

      const worker = await workerManager.initializeGitDiffWorker({
        id: 'git-diff-local',
        name: 'Diff',
        createdAt: new Date().toISOString(),
        locationPath: '/repo',
        requestUser: null,
      });

      expect(worker.baseCommit).toBe('merge-base:develop');
    });

    it('stores an explicitly-provided baseCommit verbatim as the spec, without pre-resolution', async () => {
      const worker = await workerManager.initializeGitDiffWorker({
        id: 'git-diff-explicit',
        name: 'Diff',
        createdAt: new Date().toISOString(),
        locationPath: '/repo',
        baseCommit: 'merge-base:origin/develop',
        requestUser: null,
      });

      expect(worker.baseCommit).toBe('merge-base:origin/develop');
      // A verbatim spec must not trigger any rev-parse / merge-base resolution at init.
      expect(mockGit.gitSafe).not.toHaveBeenCalled();
      expect(mockGit.getMergeBaseSafe).not.toHaveBeenCalled();
    });

    it('stores an explicit commit-hash baseCommit verbatim (stays pinned)', async () => {
      const worker = await workerManager.initializeGitDiffWorker({
        id: 'git-diff-hash',
        name: 'Diff',
        createdAt: new Date().toISOString(),
        locationPath: '/repo',
        baseCommit: 'deadbeef1234',
        requestUser: null,
      });

      expect(worker.baseCommit).toBe('deadbeef1234');
      expect(mockGit.gitSafe).not.toHaveBeenCalled();
    });

    it('threads requestUser into computeDefaultBaseSpec for multi-user mode (Issue #869)', async () => {
      // The git-diff branch must propagate requestUser into the lib/git.ts
      // calls that computeDefaultBaseSpec makes. Asserts the username
      // reaches the mockGit helpers as the trailing argument.
      mockGit.getDefaultBranch.mockImplementation(() => Promise.resolve('main'));
      mockGit.gitRefExists.mockImplementation((ref: string) =>
        Promise.resolve(ref === 'origin/main'),
      );

      const worker = await workerManager.initializeGitDiffWorker({
        id: 'git-diff-elevated',
        name: 'Diff',
        createdAt: new Date().toISOString(),
        locationPath: '/elevated/worktree',
        requestUser: 'workspaceuser',
      });

      expect(worker.baseCommit).toBe('merge-base:origin/main');
      // Verify the requestUser threaded through getDefaultBranch and gitRefExists.
      // mockGit.getDefaultBranch is called with (cwd, requestUser).
      const getDefaultBranchCalls = mockGit.getDefaultBranch.mock.calls;
      expect(getDefaultBranchCalls.length).toBeGreaterThan(0);
      expect(getDefaultBranchCalls[0][0]).toBe('/elevated/worktree');
      // The second argument is the requestUser.
      expect(getDefaultBranchCalls[0][1]).toBe('workspaceuser');
    });
  });

  // ========== PTY Activation Idempotency ==========

  describe('post-injection output waiters', () => {
    it('are called with the text of each chunk after the command was typed, and with nothing when the process exits', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const pty = ptyFactory.instances.at(-1)!;
      // The login shell's sentinel, after which the command is typed.
      pty.simulateData('');
      const calls: unknown[][] = [];
      worker.postInjectionOutputWaiters.add((...args: unknown[]) => { calls.push(args); });

      pty.simulateData('first chunk');
      pty.simulateData('\x1b[2Ksecond');

      expect(calls).toEqual([['first chunk'], ['\x1b[2Ksecond']]);
      await pty.simulateExit(0);
      expect(calls.slice(2)).toEqual([[]]);
    });
  });

  describe('activateAgentWorkerPty', () => {
    it('should spawn a PTY process', async () => {
      const worker = createTestAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.pty).not.toBeNull();
      expect(worker.activityDetector).not.toBeNull();
      expect(worker.activityState).toBe('idle');
      expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    });

    it('should be idempotent - calling twice does not spawn a second PTY', async () => {
      const worker = createTestAgentWorker();

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const firstPty = worker.pty;

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.pty).toBe(firstPty);
      expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    });

    it('should set agentId to the actual agent id, not the requested one, when fallback occurs', async () => {
      const worker = createTestAgentWorker();
      // Start with a different agentId to verify fallback actually updates it
      worker.agentId = 'originally-different-agent';

      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        agentId: 'non-existent-agent',
      });

      // Should fall back to default agent and record its actual id
      expect(worker.agentId).toBe(CLAUDE_CODE_AGENT_ID);
      expect(worker.pty).not.toBeNull();
    });

    it("merges the worker's model/reasoningEffort override into the spawned command (Issue #1541)", async () => {
      const worker = createTestAgentWorker('agent-override');
      worker.model = 'claude-opus-4-6';
      worker.reasoningEffort = 'high';

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
      // The builtin's real commandTemplate is 'claude {{model:+--model}}{{prompt}}',
      // which has no {{effort...}} placeholder -- only --model is expected
      // to be present; --effort silently has nowhere to land, matching
      // expandTemplate's pass-through contract for an unconsumed var.
      expect(commandWrite).toContain("--model 'claude-opus-4-6'");
    });

    it('a whitespace-only initial prompt with a line break is not part of the typed command', async () => {
      const worker = createTestAgentWorker('agent-blank-prompt');

      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        initialPrompt: ' \n\t ',
      });

      const typed = ptyFactory.instances[0].writtenData.find((d) => d.endsWith('\r'))!;
      expect(typed.slice(0, -1)).not.toMatch(/\p{Cc}/u);
      expect(typed).toEndWith("''; exit\r");
    });

    it('does not add a --model flag when the worker has no override (Issue #1541)', async () => {
      const worker = createTestAgentWorker('agent-no-override');

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
      expect(commandWrite).not.toContain('--model');
    });

    it("does not substitute the worker's model override when the ACTUALLY-SELECTED continueTemplate has no {{model...}} placeholder, even though commandTemplate does (Issue #1545 CodeRabbit finding)", async () => {
      const customAgent = await agentManager.registerAgent({
        name: 'Continue No Model Agent',
        commandTemplate: 'claude {{model:+--model}}{{prompt}}',
        continueTemplate: 'claude -c',
      });

      const worker = workerManager.initializeAgentWorker({
        id: 'agent-continue-no-model',
        name: 'Test Agent',
        createdAt: new Date().toISOString(),
        agentId: customAgent.id,
      });
      worker.model = 'claude-opus-4-6';

      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        agentId: customAgent.id,
        startupIntent: 'continue',
      });

      const mockPty = ptyFactory.instances[0];
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
      expect(commandWrite).not.toContain('--model');
    });

    it("substitutes the worker's model override when the ACTUALLY-SELECTED continueTemplate also declares {{model...}} (positive control for the gate above, Issue #1545)", async () => {
      const customAgent = await agentManager.registerAgent({
        name: 'Continue With Model Agent',
        commandTemplate: 'claude {{model:+--model}}{{prompt}}',
        continueTemplate: 'claude -c {{model:+--model}}',
      });

      const worker = workerManager.initializeAgentWorker({
        id: 'agent-continue-with-model',
        name: 'Test Agent',
        createdAt: new Date().toISOString(),
        agentId: customAgent.id,
      });
      worker.model = 'claude-opus-4-6';

      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        agentId: customAgent.id,
        startupIntent: 'continue',
      });

      const mockPty = ptyFactory.instances[0];
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
      expect(commandWrite).toContain("--model 'claude-opus-4-6'");
    });

    it("worker.model overrides context.templateVars' own 'model' key (worker override wins)", async () => {
      const worker = createTestAgentWorker('agent-precedence');
      worker.model = 'worker-level-model';

      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        context: { templateVars: { model: 'context-level-model' } },
      });

      const mockPty = ptyFactory.instances[0];
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toContain("--model 'worker-level-model'");
      expect(commandWrite).not.toContain('context-level-model');
    });

    it('should set initial activity state to idle and fire global callback', async () => {
      const globalCallback = mock(() => {});
      workerManager.setGlobalActivityCallback(globalCallback);

      const worker = createTestAgentWorker('agent-cb');
      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        sessionId: 'sess-cb',
      });

      expect(worker.activityState).toBe('idle');
      expect(globalCallback).toHaveBeenCalledWith('sess-cb', 'agent-cb', 'idle');
    });

    // Activation does not crash when `context.sshAuthSockFallback` is set --
    // the field is forwarded straight to UserMode.spawnPty. The detailed
    // forwarding assertion lives in worker-manager-env.test.ts; this test
    // is the sibling-coverage gate for this file.
    it('should not throw when context.sshAuthSockFallback is set', async () => {
      const worker = createTestAgentWorker('agent-ssh');
      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        sessionId: 'sess-ssh',
        context: {
          sshAuthSockFallback: '/home/testuser/.1password/agent.sock',
        },
      });
      expect(worker.pty).not.toBeNull();
    });

    // Issue #1694 (C3 parity): the terminal arm's AgentConsoleContext (now
    // typed from agent-console-env.ts, the same module whose
    // buildAgentConsoleEnv maps it) still reaches the PTY spawn env as the
    // identity keys with the terminal BASE_URL shape -- an origin with no
    // path. The embedded arm's C3 test pins the identical shape from its
    // side, so both arms are asserted against one rule. Reach measured:
    // appending `/mcp` to the context's baseUrl in worker-manager.ts fails
    // here (pathname !== '/').
    it('spawns the agent PTY with the identity env at the terminal BASE_URL shape (origin, no path) -- Issue #1694 parity', async () => {
      const worker = createTestAgentWorker('agent-identity');
      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        sessionId: 'sess-identity',
        context: { parentSessionId: 'parent-s', parentWorkerId: 'parent-w' },
      });

      // The mock records its args as `unknown[]`; one direct cast at the
      // read site (no `unknown` intermediate) narrows the options arg.
      const lastCall = ptyFactory.spawn.mock.calls[ptyFactory.spawn.mock.calls.length - 1];
      const env = (lastCall[2] as { env?: Record<string, string> } | undefined)?.env;
      expect(env).toBeDefined();
      expect(env!.AGENT_CONSOLE_SESSION_ID).toBe('sess-identity');
      expect(env!.AGENT_CONSOLE_WORKER_ID).toBe('agent-identity');
      expect(env!.AGENT_CONSOLE_PARENT_SESSION_ID).toBe('parent-s');
      expect(env!.AGENT_CONSOLE_PARENT_WORKER_ID).toBe('parent-w');
      expect(new URL(env!.AGENT_CONSOLE_BASE_URL).pathname).toBe('/');
    });

    // Two agent workers sharing a cwd must never resolve
    // claude's directory-scoped `-c` to each other's conversation. The fix
    // mints a console-owned conversation id on each worker's first fresh
    // activation and passes it to `claude` via --session-id / --resume.
    describe('conversation id minting (Issue #1387)', () => {
      it('mints a v4-UUID-shaped id on a fresh activation and passes it via --session-id', async () => {
        const worker = createTestAgentWorker('agent-mint-fresh');
        expect(worker.sdkSessionId).toBeNull();

        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        expect(worker.sdkSessionId).not.toBeNull();
        expect(worker.sdkSessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );

        const mockPty = ptyFactory.instances[0];
        const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
        expect(commandWrite).toBeDefined();
        expect(commandWrite).toContain(`--session-id '${worker.sdkSessionId}'`);
      });

      it('mints DIFFERENT ids for two separate agent workers activated with the same locationPath (regression pin for the original defect)', async () => {
        const workerA = createTestAgentWorker('agent-mint-a');
        const workerB = createTestAgentWorker('agent-mint-b');

        await workerManager.activateAgentWorkerPty(workerA, defaultAgentActivationParams);
        await workerManager.activateAgentWorkerPty(workerB, defaultAgentActivationParams);

        expect(workerA.sdkSessionId).not.toBeNull();
        expect(workerB.sdkSessionId).not.toBeNull();
        expect(workerA.sdkSessionId).not.toBe(workerB.sdkSessionId);

        const commandA = ptyFactory.instances[0].writtenData.find((d) => d.endsWith('\r'));
        const commandB = ptyFactory.instances[1].writtenData.find((d) => d.endsWith('\r'));
        expect(commandA).toContain(`--session-id '${workerA.sdkSessionId}'`);
        expect(commandB).toContain(`--session-id '${workerB.sdkSessionId}'`);
      });

      it('continues with --resume <id> and never -c when the worker already has an sdkSessionId', async () => {
        const worker = createTestAgentWorker('agent-continue-with-id');
        worker.sdkSessionId = 'already-minted-id';

        await workerManager.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          startupIntent: 'continue',
        });

        // Minting must not overwrite an already-set id.
        expect(worker.sdkSessionId).toBe('already-minted-id');

        const mockPty = ptyFactory.instances[0];
        const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
        expect(commandWrite).toBeDefined();
        expect(commandWrite).toContain("--resume 'already-minted-id'");
        expect(commandWrite).not.toContain("'-c'");
      });

      it('mints a NEW id (discarding a stale carried-forward one) on a non-continue activation (CodeRabbit finding on PR #1941)', async () => {
        const worker = createTestAgentWorker('agent-mint-stale-discard');
        // Simulate a worker object that already carries a stale
        // sdkSessionId forward (e.g. restartAgentWorker's carry-over
        // default for a same-agent restart) BEFORE a non-'continue'
        // activation runs.
        worker.sdkSessionId = 'already-minted-id';

        await workerManager.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          startupIntent: 'fresh',
        });

        expect(worker.sdkSessionId).not.toBeNull();
        expect(worker.sdkSessionId).not.toBe('already-minted-id');
        expect(worker.sdkSessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );

        const mockPty = ptyFactory.instances[0];
        const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
        expect(commandWrite).toBeDefined();
        expect(commandWrite).toContain(`--session-id '${worker.sdkSessionId}'`);
        expect(commandWrite).not.toContain("--session-id 'already-minted-id'");
      });

      it('continues with the legacy exact "claude \'-c\'" fallback when the worker has no sdkSessionId (pre-#1387 legacy worker)', async () => {
        const worker = createTestAgentWorker('agent-continue-legacy');
        expect(worker.sdkSessionId).toBeNull();

        await workerManager.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          startupIntent: 'continue',
        });

        // A 'continue' startupIntent must never mint a fresh id -- a legacy
        // worker continuing stays idless, falling back to bare -c.
        expect(worker.sdkSessionId).toBeNull();

        const mockPty = ptyFactory.instances[0];
        const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
        expect(commandWrite).toBeDefined();
        expect(commandWrite).toBe("claude '-c'; exit\r");
      });
    });

    // Fresh-start sentinel (#2384): a converted terminal agent worker must start a
    // NEW conversation under the new OS account. Every assertion reads the command
    // the PTY was actually given, not an internal flag.
    describe('fresh-start sentinel (#2384)', () => {
      const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
      const HANDOFF = 'HANDOFF-TEXT-for-the-new-account';

      /** A manager whose prompt-file write goes through a recording fake (no real subprocess). */
      function buildPromptCapturingManager(): { wm: WorkerManager; writes: string[] } {
        const writes: string[] = [];
        const fake: typeof import('../privilege-elevation.js').runAsUser = async (callOpts) => {
          if (callOpts.command.includes('cat >')) writes.push(typeof callOpts.stdin === 'string' ? callOpts.stdin : new TextDecoder().decode(callOpts.stdin));
          return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
        };
        const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
        const wm = new WorkerManager(userMode, agentManager, new WorkerOutputFileManager(), undefined, undefined, fake);
        return { wm, writes };
      }

      function lastCommand(): string {
        const pty = ptyFactory.instances[ptyFactory.instances.length - 1];
        const cmd = pty.writtenData.find((d) => d.endsWith('\r'));
        expect(cmd).toBeDefined();
        return cmd!;
      }

      function expectFreshIdCommand(command: string, worker: InternalAgentWorker) {
        expect(command).not.toContain(FRESH_START_SDK_SESSION_ID);
        expect(command).not.toMatch(/\s'?-c'?(\s|$)/);
        expect(command).not.toContain('--resume');
        expect(worker.sdkSessionId).toMatch(UUID_RE);
        expect(worker.sdkSessionId).not.toBe(FRESH_START_SDK_SESSION_ID);
        expect(command).toContain(`--session-id '${worker.sdkSessionId}'`);
      }

      it('resume-style activation (continue, no initialPrompt) of the first worker starts a new conversation and delivers the handoff', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('sentinel-first');
        worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        session.workers.set(worker.id, worker);

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
          revived: true,
        });

        const command = lastCommand();
        expectFreshIdCommand(command, worker);
        expect(writes).toEqual([HANDOFF]);
        expect(command).toContain(`"$(cat '`);
      });

      it('a second-or-later worker (deliverInitialPromptOnActivation=false) starts fresh with a new id and gets NO prompt', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('sentinel-second');
        worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;
        worker.deliverInitialPromptOnActivation = false;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        session.workers.set(worker.id, worker);

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
          revived: true,
        });

        const command = lastCommand();
        expectFreshIdCommand(command, worker);
        expect(writes).toEqual([]);
        expect(command).not.toContain('$(cat');
        expect(command).not.toContain(HANDOFF);
        expect(worker.promptFile).toBeNull();
      });

      it('an already-delivered session prompt is not redelivered', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('sentinel-delivered');
        worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: true });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
        });

        expectFreshIdCommand(lastCommand(), worker);
        expect(writes).toEqual([]);
      });

      it('an empty-string initialPrompt param is specified, NOT unspecified: it does not fall back to session.initialPrompt', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('sentinel-empty-prompt');
        worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
          initialPrompt: '',
        });

        const command = lastCommand();
        expectFreshIdCommand(command, worker);
        expect(writes).toEqual([]);
        expect(command).not.toContain(HANDOFF);
      });

      it('an explicitly handed initialPrompt is used as-is, not replaced by the session prompt', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('sentinel-explicit-prompt');
        worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
          initialPrompt: 'explicit prompt',
        });

        expectFreshIdCommand(lastCommand(), worker);
        expect(writes).toEqual(['explicit prompt']);
      });

      it('without the sentinel the pre-change path is unchanged: legacy null id + continue renders the bare -c fallback', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('nosentinel-legacy');
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
        });

        // Even though a prompt is owed, a non-sentinel worker is NOT re-resolved.
        expect(lastCommand()).toBe("claude '-c'; exit\r");
        expect(worker.sdkSessionId).toBeNull();
        expect(writes).toEqual([]);
      });

      it('without the sentinel the pre-change path is unchanged: real id + continue renders --resume <id>', async () => {
        const { wm, writes } = buildPromptCapturingManager();
        const worker = createTestAgentWorker('nosentinel-real-id');
        worker.sdkSessionId = 'real-conversation-id';
        worker.deliverInitialPromptOnActivation = true;
        const session = buildInternalQuickSession([], { initialPrompt: HANDOFF, initialPromptDelivered: false });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          session,
          startupIntent: 'continue',
        });

        const command = lastCommand();
        expect(command).toContain("--resume 'real-conversation-id'");
        expect(command).not.toContain('--session-id');
        expect(worker.sdkSessionId).toBe('real-conversation-id');
        expect(writes).toEqual([]);
      });
    });
  });

  describe('activateTerminalWorkerPty', () => {
    it('should spawn a PTY process', async () => {
      const worker = createTestTerminalWorker();

      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      expect(worker.pty).not.toBeNull();
      expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    });

    it('should be idempotent - calling twice does not spawn a second PTY', async () => {
      const worker = createTestTerminalWorker();

      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);
      const firstPty = worker.pty;

      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      expect(worker.pty).toBe(firstPty);
      expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    });
  });

  describe('setOnPtyAttached', () => {
    it('is called with (sessionId, workerId) once an agent worker PTY is attached, and not before', async () => {
      const calls: Array<[string, string]> = [];
      workerManager.setOnPtyAttached((sessionId, workerId) => calls.push([sessionId, workerId]));
      const worker = createTestAgentWorker('agent-attach');
      expect(calls).toEqual([]);

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(calls).toEqual([['session-1', 'agent-attach']]);
    });

    it('is called with (sessionId, workerId) once a terminal worker PTY is attached, and not before', async () => {
      const calls: Array<[string, string]> = [];
      workerManager.setOnPtyAttached((sessionId, workerId) => calls.push([sessionId, workerId]));
      const worker = createTestTerminalWorker('terminal-attach');
      expect(calls).toEqual([]);

      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      expect(calls).toEqual([['session-1', 'terminal-attach']]);
    });

    it('is not called again by an activation that attaches nothing (the worker already has its PTY)', async () => {
      const agent = createTestAgentWorker('agent-twice');
      const terminal = createTestTerminalWorker('terminal-twice');
      await workerManager.activateAgentWorkerPty(agent, defaultAgentActivationParams);
      await workerManager.activateTerminalWorkerPty(terminal, defaultTerminalActivationParams);
      const calls: Array<[string, string]> = [];
      workerManager.setOnPtyAttached((sessionId, workerId) => calls.push([sessionId, workerId]));

      await workerManager.activateAgentWorkerPty(agent, defaultAgentActivationParams);
      await workerManager.activateTerminalWorkerPty(terminal, defaultTerminalActivationParams);

      expect(calls).toEqual([]);
    });

    it('is not called when the spawn is refused', async () => {
      const calls: Array<[string, string]> = [];
      workerManager.setOnPtyAttached((sessionId, workerId) => calls.push([sessionId, workerId]));
      const worker = createTestTerminalWorker('terminal-refused');
      ptyFactory.spawn.mockImplementationOnce(() => {
        throw new Error('spawn failed');
      });

      await expect(workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams)).rejects.toThrow('spawn failed');

      expect(worker.pty).toBeNull();
      expect(calls).toEqual([]);
    });
  });

  describe('setOnPtyDetached', () => {
    it.each(['agent', 'terminal'] as const)('is called with the %s worker id when its terminal exits unexpectedly', async (type) => {
      const calls: string[] = [];
      workerManager.setOnPtyDetached((workerId) => calls.push(workerId));
      if (type === 'agent') {
        await workerManager.activateAgentWorkerPty(createTestAgentWorker('gone'), defaultAgentActivationParams);
      } else {
        await workerManager.activateTerminalWorkerPty(createTestTerminalWorker('gone'), defaultTerminalActivationParams);
      }
      expect(calls).toEqual([]);

      await ptyFactory.instances[0].simulateExit(1);

      expect(calls).toEqual(['gone']);
    });

    it('is called by a managed kill, and a throwing callback does not fail the kill', async () => {
      const calls: string[] = [];
      workerManager.setOnPtyDetached((workerId) => {
        calls.push(workerId);
        throw new Error('callback failed');
      });
      const worker = createTestAgentWorker('killed');
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      await workerManager.killWorker(worker, 'session-1');

      expect(calls).toEqual(['killed']);
      expect(worker.pty).toBeNull();
    });
  });

  // ========== Worker I/O ==========

  describe('writeInput', () => {
    it('marks user typing for text that was written, not for a write that threw', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const write = worker.pty!.write.bind(worker.pty);
      worker.pty!.write = () => { throw new Error('write failed'); };

      expect(() => workerManager.writeInput(worker, 'a')).toThrow('write failed');
      expect(worker.activityDetector!.isUserTyping()).toBe(false);

      worker.pty!.write = write;
      workerManager.writeInput(worker, 'a');
      expect(worker.activityDetector!.isUserTyping()).toBe(true);
    });

    it('should write data to the PTY', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const result = workerManager.writeInput(worker, 'ls -la\r');

      expect(result).toBe(true);
      const mockPty = ptyFactory.instances[0];
      expect(mockPty.writtenData).toContain('ls -la\r');
    });

    it('should return false (not throw) when PTY is not active', () => {
      // Regression pin (Issue #1652): two call sites now implicitly depend
      // on this no-throw-on-null-pty contract -- WritePtyNotificationParams
      // .writeInput's `void` return type means AgentWorkerHandler.handle()
      // never observes a `false` return here, and
      // canDeliverToAgentWorker()'s correctness (inbound/handlers.ts) rests
      // on "an agent worker existing is the actual delivery-success
      // condition" rather than "and its pty is live". If this ever started
      // throwing instead of returning false, both would break silently.
      const worker = createTestTerminalWorker();
      // Worker not activated -- pty is null

      let result: boolean | undefined;
      expect(() => {
        result = workerManager.writeInput(worker, 'hello');
      }).not.toThrow();

      expect(result).toBe(false);
    });

    it('should handle activity detection for agent workers on Enter key', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      // Writing a string containing '\r' triggers clearUserTyping
      const result = workerManager.writeInput(worker, 'hello\r');

      expect(result).toBe(true);
    });
  });

  describe('output buffering via PTY onData', () => {
    it('should append PTY output to outputBuffer and update outputOffset', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('hello');

      expect(worker.outputBuffer).toBe('hello');
      expect(worker.outputOffset).toBe(Buffer.byteLength('hello', 'utf-8'));
    });

    it('should deliver data to attached callbacks', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const receivedData: string[] = [];
      const onData = mock((data: string, _offset: number) => { receivedData.push(data); });
      const onExit = mock((_exitCode: number, _signal: string | null) => {});
      workerManager.attachCallbacks(worker, { onData, onExit });

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('output text');

      expect(onData).toHaveBeenCalledTimes(1);
      expect(receivedData[0]).toBe('output text');
    });

    it('stores EVERY callback it was given, including onRestoreInfo', async () => {
      // `attachCallbacks` reconstructs the callback object field by field
      // rather than storing what it was handed, so a new member is silently
      // dropped unless someone remembers to add a line. `onRestoreInfo` WAS
      // dropped that way, and nothing noticed for two Issues' worth of
      // features (#1123's push and #1205's `completed` flip), because the
      // caller invokes it optionally -- `cb.onRestoreInfo?.(info)` -- so a
      // missing member is an ordinary no-op rather than an error, and the
      // service-layer tests only ever asked what the service WOULD send.
      //
      // Asserted structurally, over the stored entry rather than over one
      // named field, so the next member added to `WorkerCallbacks` fails here
      // instead of shipping the same way.
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const callbacks = {
        onData: mock(() => {}),
        onExit: mock(() => {}),
        onActivityChange: mock(() => {}),
        onRestoreInfo: mock(() => {}),
      };
      const connectionId = workerManager.attachCallbacks(worker, callbacks);

      const stored = worker.connectionCallbacks.get(connectionId);
      expect(stored).toBeDefined();
      // Whole-object equality rather than a per-key sweep: it needs no cast,
      // and it is the stronger assertion -- every member must be present AND
      // be the same function that was passed, so a member that is stored but
      // rebound to something else fails here too.
      expect(stored).toEqual(callbacks);
      // Presence is not reachability: invoke through the stored reference.
      expect(stored?.onRestoreInfo).toBeDefined();
      stored?.onRestoreInfo?.({ restoredMessageCount: 1, repairedToolCallIds: [], completed: true });
      expect(callbacks.onRestoreInfo).toHaveBeenCalledTimes(1);
    });

    it('should deliver data to multiple attached callbacks', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const onData1 = mock(() => {});
      const onData2 = mock(() => {});
      workerManager.attachCallbacks(worker, { onData: onData1, onExit: mock(() => {}) });
      workerManager.attachCallbacks(worker, { onData: onData2, onExit: mock(() => {}) });

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('broadcast data');

      expect(onData1).toHaveBeenCalledTimes(1);
      expect(onData2).toHaveBeenCalledTimes(1);
    });

    it('should deliver the worker generation epoch as the third onData argument', async () => {
      const worker = createTestTerminalWorker();
      // Freshly-minted workers carry a positive epoch (incarnation timestamp).
      expect(worker.epoch).toBeGreaterThan(0);
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const calls: Array<[string, number, number]> = [];
      const onData = mock((data: string, offset: number, epoch: number) => {
        calls.push([data, offset, epoch]);
      });
      workerManager.attachCallbacks(worker, { onData, onExit: mock(() => {}) });

      ptyFactory.instances[0].simulateData('chunk');

      expect(calls).toHaveLength(1);
      // The third argument is the worker's current generation epoch.
      expect(calls[0][2]).toBe(worker.epoch);
    });
  });

  describe('getOutputBuffer', () => {
    it('should return the accumulated output buffer', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('line 1\n');
      mockPty.simulateData('line 2\n');

      expect(workerManager.getOutputBuffer(worker)).toBe('line 1\nline 2\n');
    });

    it('should return empty string when no output has been received', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      expect(workerManager.getOutputBuffer(worker)).toBe('');
    });
  });

  // ========== Login Shell Sentinel ==========

  describe('login shell sentinel detection', () => {
    it('should skip pre-sentinel output and write command on sentinel detection', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      expect(mockPty.loginShellSentinel).toBeDefined();

      expect(worker.outputBuffer).toBe('');
      expect(mockPty.writtenData.length).toBeGreaterThan(0);
      const commandWrite = mockPty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
    });

    it('should process post-sentinel output normally', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('agent output here');

      expect(worker.outputBuffer).toBe('agent output here');
    });

    it('should detect a sentinel split across two PTY read chunks', async () => {
      // Suppress the mock's onData auto-emit so we can feed the sentinel
      // manually straddling a chunk boundary. Without the carry buffer the
      // per-chunk indexOf never matches and all output is dropped forever.
      ptyFactory.setAutoEmitSentinel(false);

      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      const sentinel = mockPty.loginShellSentinel;
      expect(sentinel).toBeDefined();
      const mid = Math.floor(sentinel!.length / 2);

      // First chunk carries only the sentinel's first half (plus preamble).
      mockPty.emitRaw('login banner ' + sentinel!.slice(0, mid));
      // Not yet detected: pre-sentinel output is dropped, no command written.
      expect(worker.outputBuffer).toBe('');
      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(false);

      // Second chunk completes the sentinel across the boundary.
      mockPty.emitRaw(sentinel!.slice(mid) + '\r\npost-sentinel output');

      expect(worker.outputBuffer).toBe('post-sentinel output');
      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(true);
    });

    it('should not feed pre-sentinel output to activity detector', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.activityState).toBe('idle');
    });

    it('should clean up sentinel fields on worker exit', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      // Simulate a PTY that dies before its sentinel is ever seen: re-populate
      // the gating fields, then drive the actual onExit cleanup branch.
      worker.loginShellSentinel = 'lingering-sentinel';
      worker.pendingCommand = 'lingering command';

      mockPty.simulateExit(1);

      expect(worker.loginShellSentinel).toBeUndefined();
      expect(worker.pendingCommand).toBeUndefined();
    });
  });

  describe('command injection signal (commandInjection)', () => {
    afterEach(() => {
      ptyFactory.setAutoEmitSentinel(true);
    });

    async function settled(p: Promise<void>): Promise<boolean> {
      let done = false;
      void p.then(() => { done = true; });
      await new Promise((resolve) => setTimeout(resolve, 5));
      return done;
    }

    it('is created at activation and resolves at the post-sentinel injection write, not before', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const mockPty = ptyFactory.instances[0];

      expect(worker.commandInjection).toBeDefined();
      expect(await settled(worker.commandInjection!.promise)).toBe(false);
      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(false);

      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n');

      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(true);
      expect(await settled(worker.commandInjection!.promise)).toBe(true);
    });

    it('resolves when the PTY exits before the sentinel, so a waiter never hangs', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const mockPty = ptyFactory.instances[0];
      expect(await settled(worker.commandInjection!.promise)).toBe(false);

      mockPty.simulateExit(1);

      expect(await settled(worker.commandInjection!.promise)).toBe(true);
    });

    it('resolve is idempotent and a re-activation gets a fresh, unresolved deferred', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const first = worker.commandInjection!;
      first.resolve();
      first.resolve();

      ptyFactory.instances[0].simulateExit(0);
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.commandInjection).not.toBe(first);
      expect(await settled(worker.commandInjection!.promise)).toBe(false);
    });
  });

  describe('command injection time (commandInjectedAt)', () => {
    afterEach(() => {
      setSystemTime();
      ptyFactory.setAutoEmitSentinel(true);
    });

    async function activatedBeforeSentinel() {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      return { worker, mockPty: ptyFactory.instances[ptyFactory.instances.length - 1] };
    }

    it('is null on a worker that was never activated', () => {
      expect(createTestAgentWorker().commandInjectedAt).toBeNull();
    });

    it('is null on a worker restored from persistence', () => {
      const worker = workerManager
        .restoreWorkersFromPersistence([
          {
            id: 'restored-1', type: 'agent', name: 'Agent', createdAt: new Date().toISOString(), agentId: 'claude-code', pid: null,
            deliverInitialPromptOnActivation: false, model: null, reasoningEffort: null, sdkSessionId: null,
          },
        ])
        .get('restored-1');

      expect(worker?.type === 'agent' && worker.commandInjectedAt).toBeNull();
    });

    it('is null before the sentinel and the time of the write once the command is typed', async () => {
      const { worker, mockPty } = await activatedBeforeSentinel();
      expect(worker.commandInjectedAt).toBeNull();

      setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n');

      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(true);
      expect(worker.commandInjectedAt).toBe(Date.parse('2030-01-01T00:00:00.000Z'));
    });

    it('is set at the sentinel when there is nothing to type', async () => {
      const { worker, mockPty } = await activatedBeforeSentinel();
      worker.pendingCommand = undefined;

      setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n');

      expect(mockPty.writtenData.some((d) => d.endsWith('\r'))).toBe(false);
      expect(worker.commandInjected).toBe(true);
      expect(worker.commandInjectedAt).toBe(Date.parse('2030-01-01T00:00:00.000Z'));
    });

    it('is null again after a re-activation', async () => {
      const { worker, mockPty } = await activatedBeforeSentinel();
      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n');
      expect(worker.commandInjectedAt).not.toBeNull();
      mockPty.simulateExit(0);

      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.commandInjectedAt).toBeNull();
    });
  });

  describe('post-injection output (readiness input)', () => {
    afterEach(() => {
      ptyFactory.setAutoEmitSentinel(true);
    });

    it('counts nothing before the sentinel, starts at the injection, and notifies waiters per chunk', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const mockPty = ptyFactory.instances[0];
      let notified = 0;
      worker.postInjectionOutputWaiters.add(() => { notified++; });

      mockPty.emitRaw('x'.repeat(500)); // shell banner before the sentinel
      expect(worker.postInjectionOutputBytes).toBe(0);
      expect(worker.lastOutputAt).toBeNull();
      expect(notified).toBe(0);

      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n'); // the injection write; nothing after the sentinel
      expect(worker.postInjectionOutputBytes).toBe(0);

      const before = Date.now();
      mockPty.emitRaw('echo of the typed command'); // 25 bytes
      mockPty.emitRaw('y'.repeat(100));
      expect(worker.postInjectionOutputBytes).toBe(125);
      expect(worker.lastOutputAt).toBeGreaterThanOrEqual(before);
      expect(notified).toBe(2);
    });

    it('counts output that follows the sentinel in the same chunk', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const mockPty = ptyFactory.instances[0];

      mockPty.emitRaw('pre' + mockPty.loginShellSentinel! + '\r\nhello');

      expect(worker.postInjectionOutputBytes).toBe(5);
    });

    it('counts UTF-8 bytes, not UTF-16 code units: box-drawing output is 3 bytes per character', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      const mockPty = ptyFactory.instances[0];
      mockPty.emitRaw(mockPty.loginShellSentinel! + '\r\n');

      mockPty.emitRaw('\u2500'.repeat(100));

      expect(worker.postInjectionOutputBytes).toBe(300);
      expect(worker.outputOffset).toBeGreaterThanOrEqual(300);
    });

    it('resets the counters on re-activation', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      ptyFactory.instances[0].emitRaw('z'.repeat(300));
      expect(worker.postInjectionOutputBytes).toBe(300);
      ptyFactory.instances[0].simulateExit(0);

      ptyFactory.setAutoEmitSentinel(false);
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.postInjectionOutputBytes).toBe(0);
      expect(worker.lastOutputAt).toBeNull();
    });

    it('notifies waiters when the PTY exits, so a waiter can see the worker is gone', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      let sawPty: unknown = 'unset';
      worker.postInjectionOutputWaiters.add(() => { sawPty = worker.pty; });

      ptyFactory.instances[0].simulateExit(0);

      expect(sawPty).toBeNull();
    });
  });

  describe('managed kill settles the readiness inputs', () => {
    afterEach(() => {
      ptyFactory.setAutoEmitSentinel(true);
    });

    it('killWorker resolves a pending commandInjection and notifies every post-injection waiter, without waiting for a cap', async () => {
      ptyFactory.setAutoEmitSentinel(false);
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      let injected = false;
      void worker.commandInjection!.promise.then(() => { injected = true; });
      const sawPty: unknown[] = [];
      worker.postInjectionOutputWaiters.add(() => { sawPty.push(worker.pty); });
      worker.postInjectionOutputWaiters.add(() => { sawPty.push(worker.pty); });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(injected).toBe(false);
      expect(sawPty).toEqual([]);

      await workerManager.killWorker(worker, 'test-session');
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(injected).toBe(true);
      // Both waiters ran, and after the PTY was detached (so a waiter's `!worker.pty` check sees it gone).
      expect(sawPty).toEqual([null, null]);
    });
  });

  describe('sentinel watchdog (Issue #1242)', () => {
    const WATCHDOG_MESSAGE =
      'Login-shell sentinel not detected within timeout; agent worker PTY output may be stuck or lost';

    afterEach(() => {
      ptyFactory.setAutoEmitSentinel(true);
    });

    it('logs an ERROR with sessionId, workerId, and diagnostics when the sentinel is never detected within the timeout', async () => {
      jest.useFakeTimers();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        ptyFactory.setAutoEmitSentinel(false);
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        const mockPty = ptyFactory.instances[0]!;
        mockPty.dataDiagnostics = { fireCount: 3, bufferedBytes: 10, droppedBytes: 0 };
        // Feed a few pre-sentinel bytes so preSentinelSample is non-empty.
        mockPty.emitRaw('banner line before sentinel\r\n');

        jest.advanceTimersByTime(15000);

        const watchdogCalls = errorSpy.mock.calls.filter((call) => call[1] === WATCHDOG_MESSAGE);
        expect(watchdogCalls.length).toBe(1);
        const fields = watchdogCalls[0]![0] as Record<string, unknown>;
        expect(fields.sessionId).toBe('session-1');
        expect(fields.workerId).toBe(worker.id);
        expect(fields.fireCount).toBe(3);
        expect(fields.bufferedBytes).toBe(10);
        expect(fields.droppedBytes).toBe(0);
        expect(fields.preSentinelSample).toContain('banner line before sentinel');
      } finally {
        errorSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('omits diagnostics fields gracefully when the PTY provider does not implement getDataDiagnostics', async () => {
      jest.useFakeTimers();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        ptyFactory.setAutoEmitSentinel(false);
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
        // Model bunPtyProvider's real IPty, which has no getDataDiagnostics
        // member at all -- legal because MockPty declares the method
        // optional (`getDataDiagnostics?()`), so a per-instance `undefined`
        // assignment reproduces "provider does not implement this at all"
        // rather than "implements it but returns nothing".
        const mockPty = ptyFactory.instances[0]!;
        mockPty.getDataDiagnostics = undefined;

        jest.advanceTimersByTime(15000);

        const watchdogCalls = errorSpy.mock.calls.filter((call) => call[1] === WATCHDOG_MESSAGE);
        expect(watchdogCalls.length).toBe(1);
        const fields = watchdogCalls[0]![0] as Record<string, unknown>;
        expect(fields.fireCount).toBeUndefined();
        expect(fields.bufferedBytes).toBeUndefined();
        expect(fields.droppedBytes).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('does NOT log after the sentinel is detected within the timeout (negative)', async () => {
      jest.useFakeTimers();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        // Default autoEmitSentinel=true -- MockPty fires the sentinel
        // synchronously on the first onData() attach inside activation.
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        jest.advanceTimersByTime(15000);

        const watchdogCalls = errorSpy.mock.calls.filter((call) => call[1] === WATCHDOG_MESSAGE);
        expect(watchdogCalls.length).toBe(0);
      } finally {
        errorSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('does NOT log after the worker exits before the sentinel ever arrived (negative)', async () => {
      jest.useFakeTimers();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        ptyFactory.setAutoEmitSentinel(false);
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        const mockPty = ptyFactory.instances[0]!;
        mockPty.simulateExit(1);

        jest.advanceTimersByTime(15000);

        const watchdogCalls = errorSpy.mock.calls.filter((call) => call[1] === WATCHDOG_MESSAGE);
        expect(watchdogCalls.length).toBe(0);
      } finally {
        errorSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('clears the watchdog on managed kill (killWorker) so it does not fire afterward', async () => {
      jest.useFakeTimers();
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        ptyFactory.setAutoEmitSentinel(false);
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        const mockPty = ptyFactory.instances[0]!;
        // killWorker awaits an exit race; make kill() resolve promptly like
        // the default MockPty.kill() already does (fires exit via microtask).
        const killPromise = workerManager.killWorker(worker, 'session-1');
        await killPromise;

        jest.advanceTimersByTime(15000);

        const watchdogCalls = errorSpy.mock.calls.filter((call) => call[1] === WATCHDOG_MESSAGE);
        expect(watchdogCalls.length).toBe(0);
        void mockPty; // referenced for clarity; no further assertions needed
      } finally {
        errorSpy.mockRestore();
        jest.useRealTimers();
      }
    });
  });

  describe('exit-127 diagnostic message (Issue #1294)', () => {
    // T4 (S3 command-token unit coverage) lives in
    // packages/server/src/lib/__tests__/command-token.test.ts -- not here,
    // since it's pure-function coverage with no WorkerManager dependency.
    it('T1: appends a message with the command token, username, and exit code to the worker output stream', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      await mockPty.simulateExit(127);

      expect(worker.outputBuffer).toContain('[internal:agent-spawn-failed]');
      expect(worker.outputBuffer).toContain('command=claude');
      expect(worker.outputBuffer).toContain('username=testuser');
      expect(worker.outputBuffer).toContain('exitCode=127');
    });

    it('T2: flushes the message to the output file on disk even with zero clients ever attached (delegate-path shape)', async () => {
      const outputFileManager = new WorkerOutputFileManager();
      const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
      const wm = new WorkerManager(userMode, agentManager, outputFileManager);

      const worker = wm.initializeAgentWorker({
        id: 'agent-127-t2',
        name: 'Test Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });
      // NOTE: never call attachCallbacks on this worker anywhere in this test --
      // that's the point (zero clients ever attached).
      await wm.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, sessionId: 'session-t2' });

      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      await mockPty.simulateExit(127);

      const filePath = defaultResolver.getOutputFilePath('session-t2', worker.id);
      const onDisk = await fs.readFile(filePath, 'utf-8');
      expect(onDisk).toContain('[internal:agent-spawn-failed]');
      expect(onDisk).toContain('command=claude');
      expect(onDisk).toContain('username=testuser');

      const history = await outputFileManager.readHistoryWithOffset('session-t2', worker.id, defaultResolver);
      expect(history.data).toContain('[internal:agent-spawn-failed]');
    });

    it('T7: the diagnosis names the agent command before the spawn shell', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      await ptyFactory.instances[ptyFactory.instances.length - 1]!.simulateExit(127);

      const agentAt = worker.outputBuffer.indexOf('the agent command');
      const shellAt = worker.outputBuffer.indexOf('the spawn shell itself');
      expect(agentAt).toBeGreaterThan(-1);
      expect(shellAt).toBeGreaterThan(agentAt);
    });

    it('T3: does not append a synthetic message on a non-127 exit', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      await mockPty.simulateExit(1);

      expect(worker.outputBuffer).not.toContain('internal:agent-spawn-failed');
    });

    it('T5: healthy exit (0) leaves the output stream byte-identical -- guards against firing on every exit', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const before = worker.outputBuffer;
      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      await mockPty.simulateExit(0);

      expect(worker.outputBuffer).toBe(before);
      expect(worker.outputBuffer).not.toContain('internal:agent-spawn-failed');
    });

    // T6 -- CodeRabbit MAJOR regression guard (PR #1315). This is also a
    // Q14-shaped case (pre-pr-completeness.md): a new resource-acquisition
    // step (the diagnostic append+flush) was added inside a function whose
    // existing failure path (the rest of onExit's teardown) predates it, and
    // the new step must not block that existing rollback.
    it('T6: teardown still completes (detachPty runs, exit callbacks fire) when a connected client\'s onData throws during the exit-127 fan-out', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      let onExitFired = false;
      workerManager.attachCallbacks(worker, {
        // The concrete reachable trigger CodeRabbit named: a connection's
        // synchronous onData callback throwing during
        // appendSyntheticOutput's fan-out loop.
        onData: () => {
          throw new Error('boom: synchronous onData throws');
        },
        onExit: () => {
          onExitFired = true;
        },
      });

      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      // Must not throw/reject: the fix wraps the synthesis call in try/catch
      // so a throwing onData cannot abort the rest of onExit's teardown.
      await mockPty.simulateExit(127);

      expect(worker.pty).toBeNull();
      expect(onExitFired).toBe(true);
    });
  });

  describe('exit suffix on the typed agent command (Issue #2571)', () => {
    let infoSpy: ReturnType<typeof spyOn<typeof rootLogger, 'info'>>;

    beforeEach(() => {
      infoSpy = spyOn(rootLogger, 'info');
    });

    afterEach(() => {
      infoSpy.mockRestore();
    });

    const unchangedLines = () =>
      infoSpy.mock.calls.filter(
        (call) => call[1] === 'Agent command is not a plain single line; the terminal stays open after the agent ends',
      );

    async function typedLineFor(commandTemplate: string) {
      const agent = await agentManager.registerAgent({ name: `Typed ${commandTemplate}`, commandTemplate });
      const worker = createTestAgentWorker('agent-typed-line');
      await workerManager.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, agentId: agent.id });
      return ptyFactory.instances.at(-1)!.writtenData.find((d) => d.endsWith('\r'));
    }

    it('types a plain command followed by exit and logs no line', async () => {
      expect(await typedLineFor('my-agent --flag')).toBe('my-agent --flag; exit\r');
      expect(unchangedLines()).toHaveLength(0);
    });

    it.each(['my-agent;', 'my-agent &', "my-agent '#1'", 'my-agent |', 'my-agent \\'])(
      'types %s byte for byte and logs one line without the command text',
      async (commandTemplate) => {
        expect(await typedLineFor(commandTemplate)).toBe(`${commandTemplate}\r`);
        expect(unchangedLines()).toHaveLength(1);
        expect(unchangedLines()[0][0]).toEqual({ workerId: 'agent-typed-line', sessionId: defaultAgentActivationParams.sessionId });
      },
    );
  });

  describe('agent_worker_exited line (Issue #2571)', () => {
    let warnSpy: ReturnType<typeof spyOn<typeof rootLogger, 'warn'>>;

    beforeEach(() => {
      warnSpy = spyOn(rootLogger, 'warn');
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    const exitLines = () => warnSpy.mock.calls.filter((call) => call[1] === 'Agent worker exited');

    async function activateAgent() {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      return { worker, pty: ptyFactory.instances[ptyFactory.instances.length - 1]! };
    }

    it('logs exactly one warn line with fixed fields when the agent PTY ends unexpectedly', async () => {
      const { worker, pty } = await activateAgent();

      await pty.simulateExit(137, 'SIGKILL');

      expect(exitLines()).toHaveLength(1);
      // toEqual: no path, title or command may travel with the line.
      expect(exitLines()[0]![0] as unknown).toEqual({
        event: 'agent_worker_exited',
        sessionId: defaultAgentActivationParams.sessionId,
        workerId: worker.id,
        agentId: CLAUDE_CODE_AGENT_ID,
        exitCode: 137,
        signal: 'SIGKILL',
      });
    });

    it('logs no line for a managed kill', async () => {
      const { worker, pty } = await activateAgent();

      await workerManager.killWorker(worker, defaultAgentActivationParams.sessionId);

      expect(pty.killed).toBe(true);
      expect(exitLines()).toHaveLength(0);
    });

    it('logs no line when the PTY ends during server shutdown', async () => {
      const { worker, pty } = await activateAgent();

      workerManager.markServerShuttingDown();
      await pty.simulateExit(0);

      expect(worker.pty).toBeNull();
      expect(exitLines()).toHaveLength(0);
    });

    it('logs no line for a terminal worker', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      await ptyFactory.instances[ptyFactory.instances.length - 1]!.simulateExit(1);

      expect(worker.pty).toBeNull();
      expect(exitLines()).toHaveLength(0);
    });
  });

  describe('cwd existence check (Issue #1892)', () => {
    // Bun's `Bun.spawn` mis-attributes a missing cwd to the exec target
    // itself (`ENOENT ... posix_spawn 'sh'`). `assertSpawnCwdFn` is the test
    // seam for the pre-spawn check that replaces that misleading error with
    // a correctly-diagnosed `SpawnCwdMissingError`. These tests inject a
    // FAKE `assertSpawnCwdFn` that always rejects -- the real
    // `assertSpawnCwdExists` implementation itself is covered by
    // `user-mode.test.ts`'s own `describe('assertSpawnCwdExists', ...)`.

    function buildManagerWithCwdCheck(
      assertSpawnCwdFn: typeof assertSpawnCwdExists,
      runAsUserImpl?: typeof runAsUser,
    ): { wm: WorkerManager; outputFileManager: WorkerOutputFileManager } {
      const userMode = new SingleUserMode(ptyFactory.provider, {
        id: 'test-user-id',
        username: 'testuser',
        homeDir: '/home/testuser',
      });
      const outputFileManager = new WorkerOutputFileManager();
      const wm = new WorkerManager(
        userMode,
        agentManager,
        outputFileManager,
        undefined,
        undefined,
        runAsUserImpl,
        undefined,
        undefined,
        undefined,
        assertSpawnCwdFn,
      );
      return { wm, outputFileManager };
    }

    const rejectingAssertSpawnCwdFn: typeof assertSpawnCwdExists = async (cwd, username) => {
      throw new SpawnCwdMissingError(cwd, username);
    };

    /** Always-succeeds fake for the prompt-file write's `runAsUser` DI. */
    const fakeSuccessRunAsUser: typeof runAsUser = async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false, cwdFailed: false,
    });

    it('agent activation: rejects with SpawnCwdMissingError, writes the diagnostic to the worker output stream AND file, and still runs prompt-file cleanup via the existing catch block', async () => {
      delete process.env.AUTH_MODE;
      const { wm, outputFileManager } = buildManagerWithCwdCheck(rejectingAssertSpawnCwdFn, fakeSuccessRunAsUser);

      const worker = wm.initializeAgentWorker({
        id: 'cwd-missing-agent-1',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      const spawnCallsBefore = ptyFactory.spawn.mock.calls.length;
      const sessionId = 'cwd-missing-agent-session';

      await expect(
        wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          sessionId,
          username: 'testuser',
          // Non-empty initialPrompt against the builtin agent's
          // {{prompt}}-bearing template: triggers the prompt-file write
          // BEFORE the cwd check runs, so cleanup (deletePromptFile) has
          // something real to null out -- proving teardown ran, not just
          // that the field happened to start at null.
          initialPrompt: 'hello world',
        }),
      ).rejects.toBeInstanceOf(SpawnCwdMissingError);

      // worker.pty was never assigned -- the throw happens before spawnPty.
      expect(worker.pty).toBeNull();
      // Existing catch-block cleanup (deletePromptFile) still ran.
      expect(worker.promptFile).toBeNull();
      // No PTY was ever spawned for this activation attempt.
      expect(ptyFactory.spawn.mock.calls.length).toBe(spawnCallsBefore);

      expect(worker.outputBuffer).toContain('[internal:agent-spawn-failed]');
      expect(worker.outputBuffer).toContain('exitCode=not-spawned');
      expect(worker.outputBuffer).toContain('/test/project');

      // The diagnostic was forced to disk (forceFlush), not just buffered
      // in memory -- mirrors the exit-127 T2 test's disk-read style.
      const filePath = defaultResolver.getOutputFilePath(sessionId, worker.id);
      const onDisk = await fs.readFile(filePath, 'utf-8');
      expect(onDisk).toContain('[internal:agent-spawn-failed]');
      expect(onDisk).toContain('exitCode=not-spawned');

      const history = await outputFileManager.readHistoryWithOffset(sessionId, worker.id, defaultResolver);
      expect(history.data).toContain('[internal:agent-spawn-failed]');
    });

    describe('same notification in both modes', () => {
      const originalAuthMode = process.env.AUTH_MODE;
      afterEach(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });

      const DIAGNOSIS_TEXT =
        "working directory '/test/project' does not exist -- the session's directory was removed after creation";
      const noopAssertSpawnCwd: typeof assertSpawnCwdExists = async () => {};
      const ELEVATED_USER = 'alice-not-the-server-user';

      function notificationText(buffer: string): string {
        const start = buffer.indexOf('[internal:agent-spawn-failed]');
        expect(start).toBeGreaterThanOrEqual(0);
        return buffer.slice(start);
      }

      function newAgent(wm: WorkerManager, id: string) {
        return wm.initializeAgentWorker({
          id,
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
      }

      it('single-user (refused before spawning): the notification carries the shared diagnosis sentence', async () => {
        delete process.env.AUTH_MODE;
        const { wm } = buildManagerWithCwdCheck(rejectingAssertSpawnCwdFn, fakeSuccessRunAsUser);
        const worker = newAgent(wm, 'parity-single');
        await expect(
          wm.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, sessionId: 'parity-single-s', username: 'testuser' }),
        ).rejects.toBeInstanceOf(SpawnCwdMissingError);
        expect(notificationText(worker.outputBuffer)).toContain(`diagnosis=${formatFieldValue(DIAGNOSIS_TEXT)}`);
      });

      it('elevated (exit 125 after the pre-spawn check passed): the notification carries the same diagnosis sentence', async () => {
        process.env.AUTH_MODE = 'multi-user';
        // The login shell dies at the cd guard, before it can print the sentinel.
        ptyFactory.setAutoEmitSentinel(false);
        const { wm } = buildManagerWithCwdCheck(noopAssertSpawnCwd, fakeSuccessRunAsUser);
        const worker = newAgent(wm, 'parity-elevated');
        await wm.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, sessionId: 'parity-elevated-s', username: ELEVATED_USER });
        await ptyFactory.instances[ptyFactory.instances.length - 1].simulateExit(125);

        const text = notificationText(worker.outputBuffer);
        expect(text).toContain(`diagnosis=${formatFieldValue(DIAGNOSIS_TEXT)}`);
        expect(text).toContain('exitCode=125');
        expect(text).toContain(`username=${ELEVATED_USER}`);
      });

      it('elevated exit 125 after the login shell reached the sentinel is the agent exiting, not a missing directory', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const { wm } = buildManagerWithCwdCheck(noopAssertSpawnCwd, fakeSuccessRunAsUser);
        const worker = newAgent(wm, 'parity-elevated-late');
        await wm.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, sessionId: 'parity-elevated-late-s', username: ELEVATED_USER });
        // Default mock behaviour: the sentinel is emitted on spawn, so the shell was alive.
        await ptyFactory.instances[ptyFactory.instances.length - 1].simulateExit(125);

        expect(worker.outputBuffer).not.toContain('internal:agent-spawn-failed');
      });

      it('single-user exit 125 is an ordinary exit (no diagnosis)', async () => {
        delete process.env.AUTH_MODE;
        ptyFactory.setAutoEmitSentinel(false);
        const { wm } = buildManagerWithCwdCheck(noopAssertSpawnCwd, fakeSuccessRunAsUser);
        const worker = newAgent(wm, 'parity-single-125');
        await wm.activateAgentWorkerPty(worker, { ...defaultAgentActivationParams, sessionId: 'parity-single-125-s', username: 'testuser' });
        await ptyFactory.instances[ptyFactory.instances.length - 1].simulateExit(125);

        expect(worker.outputBuffer).not.toContain('internal:agent-spawn-failed');
      });
    });

    describe('spawn recheck after a deletion or pause begins', () => {
      const originalAuthMode = process.env.AUTH_MODE;
      afterEach(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });

      /** A cwd check that parks until released, so the termination can begin while activation is mid-await. */
      function gatedCwdCheck() {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reached = false;
        const fn: typeof assertSpawnCwdExists = async () => {
          reached = true;
          await gate;
        };
        const untilReached = async () => {
          for (let i = 0; i < 400 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 5));
          expect(reached).toBe(true);
        };
        return { fn, release, untilReached };
      }

      // With worker-manager.ts as it was before the restart gate, these failed:
      // "revokes only its own token, deletes no file and warns once, leaving the restart's",
      // "starts over, not fails, when its token write fails after the restart",
      // "spawns no terminal worker either", and every test under "the minted conversation id".
      // "spawns as usual when nothing overtook it" passed, by nature.
      describe('an attach activation a restart overtakes', () => {
        /** A real token registry, a recorded runAsUser, and a cwd check that parks its first caller only. */
        function build(seams: { writeExit?: (nthWrite: number) => Promise<number>; refusal?: () => Error | null } = {}) {
          let writes = 0;
          const registry = new McpTokenRegistry();
          const minted: string[] = [];
          const mint = registry.mint.bind(registry);
          registry.mint = (identity) => {
            const token = mint(identity);
            minted.push(token);
            return token;
          };
          const commands: string[] = [];
          const gated = gatedCwdCheck();
          let calls = 0;
          let restarting = false;
          const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
          const wm = new WorkerManager(
            userMode,
            agentManager,
            new WorkerOutputFileManager(),
            registry,
            async () => ({ uid: 1000, homeDir: '/home/testuser' }),
            (async (opts: RunAsUserOpts) => {
              commands.push(opts.command);
              const isTokenWrite = opts.command.includes('cat >') && opts.command.includes('mcp-tokens');
              const exitCode = isTokenWrite && seams.writeExit ? await seams.writeExit(++writes) : 0;
              return { ...(await fakeSuccessRunAsUser(opts)), exitCode };
            }) as typeof runAsUser,
            undefined,
            undefined,
            undefined,
            async (...args) => {
              if (++calls === 1) await gated.fn(...args);
            },
            seams.refusal,
            undefined,
            () => restarting,
          );
          const agent = () =>
            wm.initializeAgentWorker({
              id: 'superseded-agent',
              name: 'Agent',
              createdAt: new Date().toISOString(),
              agentId: CLAUDE_CODE_AGENT_ID,
            });
          const params = {
            ...defaultAgentActivationParams,
            session: buildInternalQuickSession(),
            sessionId: 'superseded-session',
            createdByUserId: 'creator-id',
            initialPrompt: 'hello world',
          };
          const restartInFlight = (value: boolean) => {
            restarting = value;
          };
          /** The params of an attach of `worker`, which the session holds. */
          const attachOf = (worker: InternalAgentWorker) => {
            params.session.workers.set(worker.id, worker);
            return { ...params, revived: true };
          };
          return { wm, registry, minted, commands, gated, agent, params, restartInFlight, attachOf };
        }

        it("revokes only its own token, deletes no file and warns once, leaving the restart's", async () => {
          process.env.AUTH_MODE = 'multi-user';
          const { wm, registry, minted, commands, gated, agent, params, restartInFlight, attachOf } = build();
          const attached = agent();
          const restarted = agent();
          const warn = spyOn(rootLogger, 'warn');
          try {
            const attach = wm.activateAgentWorkerPty(attached, attachOf(attached));
            const outcome = attach.then(
              () => 'spawned',
              (err: Error) => err.name,
            );
            await gated.untilReached();
            await wm.activateAgentWorkerPty(restarted, params);
            restartInFlight(true);
            const spawns = ptyFactory.spawn.mock.calls.length;
            const commandsBefore = commands.length;

            gated.release();
            expect(await outcome).toBe('ActivationSupersededError');

            expect(ptyFactory.spawn.mock.calls.length).toBe(spawns);
            expect(attached.pty).toBeNull();
            expect(minted).toHaveLength(2);
            expect(registry.verify(minted[0]!)).toBeNull();
            expect(registry.verify(minted[1]!)).not.toBeNull();
            expect(commands.slice(commandsBefore)).toEqual([]);
            const warned = warn.mock.calls.filter((call) =>
              String(call[1]).includes('the token file may hold a revoked token; restart the worker to renew it'),
            );
            expect(warned.map((call) => call[0] as unknown)).toEqual([
              { sessionId: 'superseded-session', workerId: 'superseded-agent' },
            ]);
          } finally {
            warn.mockRestore();
          }
        });

        it('starts over, not fails, when its token write fails after the restart', async () => {
          process.env.AUTH_MODE = 'multi-user';
          let writeReached = false;
          let failWrite!: () => void;
          const gate = new Promise<number>((resolve) => {
            failWrite = () => resolve(1);
          });
          const { wm, registry, minted, commands, gated, agent, params, restartInFlight, attachOf } = build({
            writeExit: async (nth) => {
              if (nth !== 1) return 0;
              writeReached = true;
              return gate;
            },
          });
          gated.release();
          const warn = spyOn(rootLogger, 'warn');
          const error = spyOn(rootLogger, 'error');
          try {
            const attached = agent();
            const outcome = wm.activateAgentWorkerPty(attached, attachOf(attached)).then(
              () => 'spawned',
              (err: Error) => err.name,
            );
            for (let i = 0; i < 400 && !writeReached; i++) await new Promise((resolve) => setTimeout(resolve, 5));
            expect(writeReached).toBe(true);
            await wm.activateAgentWorkerPty(agent(), params);
            restartInFlight(true);
            const commandsBefore = commands.length;

            failWrite();
            expect(await outcome).toBe('ActivationSupersededError');

            expect(attached.pty).toBeNull();
            expect(minted).toHaveLength(2);
            expect(registry.verify(minted[0]!)).toBeNull();
            expect(registry.verify(minted[1]!)).not.toBeNull();
            expect(commands.slice(commandsBefore)).toEqual([]);
            expect(error.mock.calls.filter((call) => String(call[1]).includes('MCP token'))).toEqual([]);
            const logged = warn.mock.calls.filter((call) => String(call[1]).startsWith('An attach failed'));
            expect(logged).toHaveLength(1);
            expect(JSON.stringify(logged)).not.toContain(minted[0]!);
          } finally {
            warn.mockRestore();
            error.mockRestore();
          }
        });

        // With worker-manager.ts as it was before the id was held until the spawn, these failed:
        // "keeps the sentinel when the token write fails",
        // "keeps the sentinel when the spawn check refuses because a restart overtook the attach",
        // "keeps the sentinel when the spawn check refuses because a deletion began",
        // "keeps the previous id when a fresh activation fails",
        // "keeps the previous id when the spawn itself throws",
        // "holds the id the command carries once the spawn returned, and not before",
        // "refuses to render the sentinel as an id".
        describe('the minted conversation id is installed only by a spawn', () => {
          const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
          const resume = (params: ReturnType<typeof build>['params']) => ({
            ...params,
            startupIntent: 'continue' as const,
            initialPrompt: undefined,
          });

          const spawnedCommand = () => ptyFactory.instances.at(-1)!.writtenData.find((data) => data.endsWith('\r'));

          async function expectNextActivationStartsAnew(
            { wm, params }: Pick<ReturnType<typeof build>, 'wm' | 'params'>,
            worker: InternalAgentWorker,
          ) {
            await wm.activateAgentWorkerPty(worker, resume(params));
            expect(worker.sdkSessionId).toMatch(UUID);
            expect(spawnedCommand()).toContain(`--session-id '${worker.sdkSessionId}'`);
            expect(spawnedCommand()).not.toContain('--resume');
            expect(spawnedCommand()).not.toContain(FRESH_START_SDK_SESSION_ID);
          }

          it('keeps the sentinel when the token write fails', async () => {
            process.env.AUTH_MODE = 'multi-user';
            const built = build({ writeExit: async (nth) => (nth === 1 ? 1 : 0) });
            built.gated.release();
            const worker = built.agent();
            worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;

            await expect(built.wm.activateAgentWorkerPty(worker, resume(built.params))).rejects.toThrow(
              'Failed to write MCP token file',
            );

            expect(worker.sdkSessionId).toBe(FRESH_START_SDK_SESSION_ID);
            await expectNextActivationStartsAnew(built, worker);
          });

          for (const [when, refusal, restartOvertook, name] of [
            ['a restart overtook the attach', null, true, 'ActivationSupersededError'],
            ['a deletion began', new SessionDeletingError('superseded-session'), false, 'SessionDeletingError'],
          ] as const) {
            it(`keeps the sentinel when the spawn check refuses because ${when}`, async () => {
              let pending: Error | null = refusal;
              const built = build({ refusal: () => pending });
              built.gated.release();
              const worker = built.agent();
              worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;

              built.restartInFlight(restartOvertook);
              const outcome = await built.wm
                .activateAgentWorkerPty(worker, resume(built.attachOf(worker)))
                .then(
                  () => 'spawned',
                  (err: Error) => err.name,
                );

              expect(outcome).toBe(name);
              expect(worker.sdkSessionId).toBe(FRESH_START_SDK_SESSION_ID);
              pending = null;
              built.restartInFlight(false);
              await expectNextActivationStartsAnew(built, worker);
            });
          }

          it('keeps the previous id when a fresh activation fails', async () => {
            process.env.AUTH_MODE = 'multi-user';
            const built = build({ writeExit: async () => 1 });
            built.gated.release();
            const worker = built.agent();
            worker.sdkSessionId = 'previous-id';

            await expect(built.wm.activateAgentWorkerPty(worker, built.params)).rejects.toThrow(
              'Failed to write MCP token file',
            );

            expect(worker.sdkSessionId).toBe('previous-id');
          });

          it('keeps the previous id when the spawn itself throws', async () => {
            const { wm, gated, agent, params } = build();
            gated.release();
            const worker = agent();
            worker.sdkSessionId = 'previous-id';
            ptyFactory.spawn.mockImplementationOnce(() => {
              throw new Error('spawn failed');
            });

            await expect(wm.activateAgentWorkerPty(worker, params)).rejects.toThrow('spawn failed');

            expect(worker.sdkSessionId).toBe('previous-id');
          });

          it('holds the id the command carries once the spawn returned, and not before', async () => {
            const { wm, gated, agent, params } = build();
            const worker = agent();
            worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;

            const activation = wm.activateAgentWorkerPty(worker, resume(params));
            await gated.untilReached();
            expect(worker.sdkSessionId).toBe(FRESH_START_SDK_SESSION_ID);
            gated.release();
            await activation;

            expect(worker.sdkSessionId).toMatch(UUID);
            expect(spawnedCommand()).toContain(`--session-id '${worker.sdkSessionId}'`);
          });

          it('refuses to render the sentinel as an id', async () => {
            const { wm, gated, agent, params } = build();
            gated.release();
            const worker = agent();
            const spawns = ptyFactory.spawn.mock.calls.length;
            const uuid = spyOn(crypto, 'randomUUID').mockReturnValue(
              FRESH_START_SDK_SESSION_ID as ReturnType<typeof crypto.randomUUID>,
            );
            try {
              await expect(wm.activateAgentWorkerPty(worker, params)).rejects.toThrow('fresh-start sentinel');
            } finally {
              uuid.mockRestore();
            }
            expect(ptyFactory.spawn.mock.calls.length).toBe(spawns);
            expect(worker.sdkSessionId).toBeNull();
          });
        });

        it('spawns no terminal worker either', async () => {
          const { wm, gated, params, restartInFlight } = build();
          const worker = wm.initializeTerminalWorker({ id: 'superseded-terminal', name: 'T', createdAt: new Date().toISOString() });
          params.session.workers.set(worker.id, worker);
          restartInFlight(true);
          const spawns = ptyFactory.spawn.mock.calls.length;

          const attach = wm.activateTerminalWorkerPty(worker, {
            ...defaultTerminalActivationParams,
            session: params.session,
            revived: true,
          });
          const outcome = attach.then(
              () => 'spawned',
              (err: Error) => err.name,
            );
          await gated.untilReached();

          gated.release();
          expect(await outcome).toBe('ActivationSupersededError');
          expect(ptyFactory.spawn.mock.calls.length).toBe(spawns);
        });

        it('spawns as usual when nothing overtook it', async () => {
          const { wm, gated, agent, attachOf } = build();
          const worker = agent();
          const activation = wm.activateAgentWorkerPty(worker, attachOf(worker));
          await gated.untilReached();

          gated.release();
          await activation;

          expect(worker.pty).not.toBeNull();
        });
      });

      function buildManager(
        assertSpawnCwdFn: typeof assertSpawnCwdExists,
        getSpawnRefusal: (sessionId: string, session: unknown) => Error | null,
        mcpTokenRegistry?: { mint: () => string; revokeByWorker: (id: string) => void; revoke: (token: string) => void },
      ) {
        const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
        return new WorkerManager(
          userMode,
          agentManager,
          new WorkerOutputFileManager(),
          mcpTokenRegistry as never,
          async () => ({ uid: 1000, homeDir: '/home/testuser' }),
          fakeSuccessRunAsUser,
          undefined,
          undefined,
          undefined,
          assertSpawnCwdFn,
          getSpawnRefusal as never,
        );
      }

      it('agent activation: a deletion that begins during the pre-spawn awaits stops the spawn, revokes the token and deletes the prompt file', async () => {
        process.env.AUTH_MODE = 'multi-user';
        const gated = gatedCwdCheck();
        let terminating: Error | null = null;
        const revokeByWorker = mock(() => {});
        const refusalCalls: Array<[string, unknown]> = [];
        const wm = buildManager(gated.fn, (id, captured) => {
          refusalCalls.push([id, captured]);
          return terminating;
        }, { mint: () => 'token-value', revokeByWorker, revoke: () => {} });
        const worker = wm.initializeAgentWorker({
          id: 'recheck-agent-1',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        const spawnCallsBefore = ptyFactory.spawn.mock.calls.length;

        const activation = wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          sessionId: 'recheck-agent-session',
          createdByUserId: 'creator-id',
          initialPrompt: 'hello world',
        });
        const outcome = activation.then(
          () => null,
          (err: unknown) => err,
        );
        await gated.untilReached();
        expect(worker.promptFile).not.toBeNull();
        expect(worker.mcpToken).not.toBeNull();
        terminating = new SessionDeletingError('recheck-agent-session');
        gated.release();

        expect(await outcome).toBeInstanceOf(SessionDeletingError);
        // The refusal sees the session the caller captured (compared by identity by the owner of the registry).
        // Asked before the prompt file write, the token mint and write, and the spawn.
        expect(refusalCalls).toEqual(Array(3).fill(['recheck-agent-session', testSession]));
        expect(ptyFactory.spawn.mock.calls.length).toBe(spawnCallsBefore);
        expect(worker.pty).toBeNull();
        expect(revokeByWorker).toHaveBeenCalledWith(worker.id);
        expect(worker.promptFile).toBeNull();
      });

      it('terminal activation: a pause that begins during the pre-spawn awaits stops the spawn with SessionPausingError', async () => {
        const gated = gatedCwdCheck();
        let terminating: Error | null = null;
        const wm = buildManager(gated.fn, () => terminating);
        const worker = wm.initializeTerminalWorker({
          id: 'recheck-terminal-1',
          name: 'Terminal',
          createdAt: new Date().toISOString(),
        });
        const spawnCallsBefore = ptyFactory.spawn.mock.calls.length;

        const outcome = wm.activateTerminalWorkerPty(worker, defaultTerminalActivationParams).then(
          () => null,
          (err: unknown) => err,
        );
        await gated.untilReached();
        terminating = new SessionPausingError('session-1');
        gated.release();

        expect(await outcome).toBeInstanceOf(SessionPausingError);
        expect(ptyFactory.spawn.mock.calls.length).toBe(spawnCallsBefore);
        expect(worker.pty).toBeNull();
      });

      it('activation proceeds when no termination is in progress', async () => {
        const wm = buildManager(async () => {}, () => null);
        const worker = wm.initializeTerminalWorker({
          id: 'recheck-terminal-2',
          name: 'Terminal',
          createdAt: new Date().toISOString(),
        });
        await wm.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);
        expect(worker.pty).not.toBeNull();
      });
    });

    it('terminal activation: rejects with a typed error naming the missing directory, with no diagnostic writer (no try/catch on this path)', async () => {
      delete process.env.AUTH_MODE;
      const { wm } = buildManagerWithCwdCheck(rejectingAssertSpawnCwdFn);

      const worker = wm.initializeTerminalWorker({
        id: 'cwd-missing-terminal-1',
        name: 'Terminal',
        createdAt: new Date().toISOString(),
      });

      const spawnCallsBefore = ptyFactory.spawn.mock.calls.length;

      await expect(
        wm.activateTerminalWorkerPty(worker, {
          ...defaultTerminalActivationParams,
          sessionId: 'cwd-missing-terminal-session',
          username: 'testuser',
        }),
      ).rejects.toThrow(/working directory '.*' does not exist/);

      expect(worker.pty).toBeNull();
      expect(ptyFactory.spawn.mock.calls.length).toBe(spawnCallsBefore);
      // activateTerminalWorkerPty has no try/catch and no diagnostic writer
      // on this path (see its own JSDoc) -- nothing was ever appended to
      // the worker's output buffer.
      expect(worker.outputBuffer).toBe('');
    });

    // Polarity / existing-suite-compatibility note: the suite's ordinary
    // activateAgentWorkerPty / activateTerminalWorkerPty tests above (using
    // the outer `workerManager`, which defaults `assertSpawnCwdFn` to the
    // REAL `assertSpawnCwdExists`) continue to pass unmodified because the
    // outer beforeEach's `setupMemfs` call now seeds '/test/project' --
    // `defaultAgentActivationParams` / `defaultTerminalActivationParams`'
    // locationPath -- as an existing directory on the memfs volume, and
    // `shouldElevateForUser('testuser')` is false (AUTH_MODE is not
    // 'multi-user' there), so the real function's non-elevated `fs.stat`
    // branch resolves without throwing. Verified by running this whole file
    // locally both before and after adding the '/test/project' memfs entry
    // (see the PR's own report for the before/after counts).
  });

  describe('appendRestoreBoundaryMarker (Issue #1344)', () => {
    it('appends a plain-text marker to the worker output buffer, forces it to disk, and never uses the [internal:...] tag', async () => {
      const worker = createTestAgentWorker('restore-marker-agent');
      const sessionId = 'restore-marker-session';
      const restoredAt = new Date('2026-10-09T06:00:00.000Z');

      await workerManager.appendRestoreBoundaryMarker(worker, sessionId, defaultResolver, restoredAt);

      expect(worker.outputBuffer).toContain('restored after server restart');
      expect(worker.outputBuffer).toContain('new process, conversation continued');
      // ISO-8601 with a local UTC offset, not toISOString()'s always-UTC
      // 'Z' suffix -- timezone-independent so this assertion is stable
      // regardless of the CI runner's TZ.
      expect(worker.outputBuffer).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/);
      // Plain text, not a structured [internal:...] notification (unlike
      // appendSpawnFailureNotification / appendCwdMissingNotification) --
      // see the production method's own JSDoc for why.
      expect(worker.outputBuffer).not.toContain('[internal:');

      // Forced to disk (forceFlush), not just buffered in memory.
      const filePath = defaultResolver.getOutputFilePath(sessionId, worker.id);
      const onDisk = await fs.readFile(filePath, 'utf-8');
      expect(onDisk).toContain('restored after server restart');
    });

    it('says a NEW conversation started, not "continued", when the worker held the fresh-start sentinel', async () => {
      const worker = createTestAgentWorker('restore-marker-fresh');

      await workerManager.appendRestoreBoundaryMarker(worker, 'restore-marker-session-fresh', defaultResolver, new Date(), true);

      expect(worker.outputBuffer).toContain('new process, new conversation');
      expect(worker.outputBuffer).not.toContain('conversation continued');
    });

    it('advances outputOffset by the marker text\'s byte length', async () => {
      const worker = createTestTerminalWorker('restore-marker-terminal');
      const sessionId = 'restore-marker-session-2';
      const offsetBefore = worker.outputOffset;

      await workerManager.appendRestoreBoundaryMarker(worker, sessionId, defaultResolver, new Date());

      expect(worker.outputOffset).toBeGreaterThan(offsetBefore);
      expect(worker.outputOffset).toBe(Buffer.byteLength(worker.outputBuffer, 'utf-8'));
    });
  });

  describe('resize', () => {
    it('should resize the PTY', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const result = workerManager.resize(worker, 200, 50);

      expect(result).toBe(true);
      const mockPty = ptyFactory.instances[0];
      expect(mockPty.currentCols).toBe(200);
      expect(mockPty.currentRows).toBe(50);
    });

    it('should return false when PTY is not active', () => {
      const worker = createTestTerminalWorker();

      const result = workerManager.resize(worker, 200, 50);

      expect(result).toBe(false);
    });
  });

  // ========== Callback Attach/Detach ==========

  describe('attachCallbacks / detachCallbacks', () => {
    it('should attach callbacks and return a connection ID', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const connectionId = workerManager.attachCallbacks(worker, {
        onData: () => {},
        onExit: () => {},
      });

      expect(connectionId).toBeTruthy();
      expect(worker.connectionCallbacks.size).toBe(1);
    });

    it('should detach callbacks by connection ID', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const connectionId = workerManager.attachCallbacks(worker, {
        onData: () => {},
        onExit: () => {},
      });

      const result = workerManager.detachCallbacks(worker, connectionId);

      expect(result).toBe(true);
      expect(worker.connectionCallbacks.size).toBe(0);
    });

    it('should return false when detaching a non-existent connection', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const result = workerManager.detachCallbacks(worker, 'nonexistent-id');

      expect(result).toBe(false);
    });

    it('should not deliver data after detaching callbacks', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const onData = mock(() => {});
      const connectionId = workerManager.attachCallbacks(worker, {
        onData,
        onExit: () => {},
      });

      workerManager.detachCallbacks(worker, connectionId);

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateData('after detach');

      expect(onData).not.toHaveBeenCalled();
    });

    it('should attach and detach callbacks on an embedded-agent worker (isStreamWorker widening)', () => {
      const worker = buildInternalEmbeddedAgentWorker();

      const connectionId = workerManager.attachCallbacks(worker, {
        onData: () => {},
        onExit: () => {},
      });

      expect(connectionId).toBeTruthy();
      expect(worker.connectionCallbacks.size).toBe(1);

      const result = workerManager.detachCallbacks(worker, connectionId);

      expect(result).toBe(true);
      expect(worker.connectionCallbacks.size).toBe(0);
    });
  });

  // ========== killWorker Cleanup ==========

  describe('killWorker', () => {
    it('should kill the PTY process for an agent worker', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      expect(mockPty.killed).toBe(false);
      const killSpy = spyOn(mockPty, 'kill');

      await workerManager.killWorker(worker, 'test-session');

      expect(mockPty.killed).toBe(true);
      // #1877: the PTY root is an interactive login shell, which ignores
      // SIGTERM -- killWorker must send SIGHUP, not the default signal.
      expect(killSpy).toHaveBeenCalledWith('SIGHUP');
    });

    it('should kill the PTY process for a terminal worker', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const mockPty = ptyFactory.instances[0];
      const killSpy = spyOn(mockPty, 'kill');
      await workerManager.killWorker(worker, 'test-session');

      expect(mockPty.killed).toBe(true);
      // #1877: same SIGTERM-ignored fact applies to terminal workers --
      // their PTY root is the same login shell shape.
      expect(killSpy).toHaveBeenCalledWith('SIGHUP');
    });

    it('should await PTY exit before detaching', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      // PTY is set before kill
      expect(worker.pty).not.toBeNull();

      await workerManager.killWorker(worker, 'test-session');

      // After awaiting, PTY should be detached (null)
      expect(worker.pty).toBeNull();
    });

    it('should clean up disposables to prevent memory leaks', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      // After activation, disposables should be set
      expect(worker.disposables).toBeDefined();
      expect(worker.disposables!.length).toBeGreaterThan(0);

      await workerManager.killWorker(worker, 'test-session');

      // After kill, disposables should be cleared
      expect(worker.disposables).toBeUndefined();
    });

    it('should be safe to call on a worker with no active PTY', async () => {
      const worker = createTestAgentWorker();
      // Worker not activated -- pty is null

      // Should not throw
      await workerManager.killWorker(worker, 'test-session');
    });

    it('should resolve with timeout when PTY does not exit', async () => {
      jest.useFakeTimers();
      try {
        const worker = createTestAgentWorker();
        await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        const mockPty = ptyFactory.instances[0];
        // Override kill to NOT fire exit callback (simulates hung process)
        mockPty.kill = function (this: typeof mockPty, _signal?: string) {
          this.killed = true;
        };

        const killPromise = workerManager.killWorker(worker, 'test-session');

        // Advance past PTY_EXIT_TIMEOUT_MS (5000ms)
        jest.advanceTimersByTime(5000);

        await killPromise;

        expect(worker.pty).toBeNull();
        expect(mockPty.killed).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it(
      'resolves without the "did not exit" warning when the PTY root only exits on SIGHUP (#1877)',
      async () => {
        // `MockPty.kill()` normally fires its exit callback for ANY signal
        // (it does not model an interactive shell's SIGTERM-ignoring
        // behavior), so this override is required to exercise the actual
        // defect: a login-shell-shaped PTY that exits on SIGHUP but not on
        // SIGTERM. Real timers deliberately (not `jest.useFakeTimers()`):
        // on the fix, the exit callback fires via a microtask and this
        // resolves near-instantly; polarity was verified by temporarily
        // reverting the production fix (worker-manager.ts back to the bare
        // `pty.kill()`) locally -- the fake then never fires its exit
        // callback, `killWorker` loses the race, falls through to the real
        // `PTY_EXIT_TIMEOUT_MS` (5000ms), and the warn assertion below
        // correctly fails. Fake timers would make that same revert hang
        // forever instead of failing in a bounded ~5s, because
        // `jest.useFakeTimers()` also replaces the timers the test
        // framework itself uses to enforce a test's own timeout.
        const warnSpy = spyOn(rootLogger, 'warn');
        try {
          const worker = createTestAgentWorker();
          await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

          const mockPty = ptyFactory.instances[0];
          mockPty.kill = function (this: typeof mockPty, signal?: string) {
            this.killed = true;
            if (signal === 'SIGHUP') {
              void this.simulateExit(0, signal);
            }
            // Any other signal (including the pre-fix bare `undefined`):
            // no-op, simulating an interactive login shell ignoring SIGTERM.
          };

          await workerManager.killWorker(worker, 'test-session');

          expect(worker.pty).toBeNull();
          const timeoutWarnCalls = warnSpy.mock.calls.filter(
            (call) => typeof call[1] === 'string' && call[1].includes('did not exit'),
          );
          expect(timeoutWarnCalls.length).toBe(0);
        } finally {
          warnSpy.mockRestore();
        }
      },
      7000,
    );

    it('should be safe to call on a file-viewer worker (no process)', async () => {
      await workerManager.killWorker(buildInternalFileViewerWorker({ id: 'fv-kill' }), 'test-session');
    });

    it('should be safe to call on a git-diff worker (no PTY)', async () => {
      const worker = buildInternalGitDiffWorker({ id: 'git-diff-1', name: 'Diff' });

      // Should not throw
      await workerManager.killWorker(worker, 'test-session');
    });

    describe('process-tree descendant signaling', () => {
      function buildManagerWithProcessTreeSeams(seams: {
        listDescendantPidsImpl: typeof listDescendantPids;
        signalPidsImpl: typeof signalPids;
      }): WorkerManager {
        const userMode = new SingleUserMode(ptyFactory.provider, {
          id: 'test-user-id',
          username: 'testuser',
          homeDir: '/home/testuser',
        });
        return new WorkerManager(
          userMode,
          agentManager,
          new WorkerOutputFileManager(),
          undefined,
          undefined,
          undefined,
          seams.listDescendantPidsImpl,
          seams.signalPidsImpl,
        );
      }

      it('calls listDescendantPidsImpl with the PTY pid, and signals descendants SIGTERM then SIGKILL', async () => {
        const listCalls: number[] = [];
        const signalCalls: Array<{ pids: number[]; signal: NodeJS.Signals }> = [];
        const fakeDescendants = [123, 456];

        const listDescendantPidsImplFake: typeof listDescendantPids = async (rootPid) => {
          listCalls.push(rootPid);
          return fakeDescendants;
        };
        const signalPidsImplFake: typeof signalPids = (pids, signal) => {
          signalCalls.push({ pids, signal });
        };

        const wm = buildManagerWithProcessTreeSeams({
          listDescendantPidsImpl: listDescendantPidsImplFake,
          signalPidsImpl: signalPidsImplFake,
        });
        const worker = wm.initializeAgentWorker({
          id: 'agent-tree-1',
          name: 'Test Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        await wm.activateAgentWorkerPty(worker, defaultAgentActivationParams);
        const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];

        await wm.killWorker(worker, 'test-session');

        expect(listCalls).toEqual([mockPty.pid]);
        expect(signalCalls).toEqual([
          { pids: fakeDescendants, signal: 'SIGTERM' },
          { pids: fakeDescendants, signal: 'SIGKILL' },
        ]);
      });

      it('never calls signalPidsImpl when listDescendantPidsImpl returns no descendants', async () => {
        const signalCalls: Array<{ pids: number[]; signal: NodeJS.Signals }> = [];

        const listDescendantPidsImplFake: typeof listDescendantPids = async () => [];
        const signalPidsImplFake: typeof signalPids = (pids, signal) => {
          signalCalls.push({ pids, signal });
        };

        const wm = buildManagerWithProcessTreeSeams({
          listDescendantPidsImpl: listDescendantPidsImplFake,
          signalPidsImpl: signalPidsImplFake,
        });
        const worker = wm.initializeAgentWorker({
          id: 'agent-tree-2',
          name: 'Test Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        await wm.activateAgentWorkerPty(worker, defaultAgentActivationParams);

        await wm.killWorker(worker, 'test-session');

        expect(signalCalls).toEqual([]);
      });

      it('still kills the PTY and never calls signalPidsImpl when listDescendantPidsImpl throws', async () => {
        const signalCalls: Array<{ pids: number[]; signal: NodeJS.Signals }> = [];

        const listDescendantPidsImplFake: typeof listDescendantPids = async () => {
          throw new Error('ps read failed');
        };
        const signalPidsImplFake: typeof signalPids = (pids, signal) => {
          signalCalls.push({ pids, signal });
        };

        const wm = buildManagerWithProcessTreeSeams({
          listDescendantPidsImpl: listDescendantPidsImplFake,
          signalPidsImpl: signalPidsImplFake,
        });
        const worker = wm.initializeAgentWorker({
          id: 'agent-tree-3',
          name: 'Test Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        await wm.activateAgentWorkerPty(worker, defaultAgentActivationParams);
        const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];

        await expect(wm.killWorker(worker, 'test-session')).resolves.toBeUndefined();

        expect(mockPty.killed).toBe(true);
        expect(signalCalls).toEqual([]);
      });
    });
  });

  // ========== detachPty ==========

  describe('detachPty', () => {
    it('should set worker.pty to null', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      expect(worker.pty).not.toBeNull();

      workerManager.detachPty(worker);

      expect(worker.pty).toBeNull();
    });

    it('should be safe to call when pty is already null', () => {
      const worker = createTestTerminalWorker();
      expect(worker.pty).toBeNull();

      // Should not throw
      workerManager.detachPty(worker);
      expect(worker.pty).toBeNull();
    });

    it('should call dispose() on the pty before detaching (Issue #1196)', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);
      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];

      expect(mockPty.disposed).toBe(false);

      workerManager.detachPty(worker);

      expect(mockPty.disposed).toBe(true);
      expect(worker.pty).toBeNull();
    });
  });

  // ========== Activity State Detection ==========

  describe('getActivityState', () => {
    it('should return unknown for an unactivated agent worker', () => {
      const worker = createTestAgentWorker();

      expect(workerManager.getActivityState(worker)).toBe('unknown');
    });

    it('should return idle immediately after activation', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(workerManager.getActivityState(worker)).toBe('idle');
    });
  });

  describe('the screen model of an agent terminal', () => {
    async function activated() {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      return { worker, detector: worker.activityDetector! };
    }

    it('is made at the size of the terminal and follows a resize', async () => {
      const { worker, detector } = await activated();
      const terminal = detector['screen']!['terminal']!;
      expect([terminal.cols, terminal.rows]).toEqual([120, 30]);
      const resize = spyOn(detector, 'resize');

      workerManager.resize(worker, 90, 40);

      expect(resize).toHaveBeenCalledWith(90, 40);
    });

    it('is disposed when the terminal exits', async () => {
      const { detector } = await activated();

      await ptyFactory.instances[0].simulateExit(0);

      expect(detector['screen']).toBeNull();
    });

    it('is disposed when the worker is killed', async () => {
      const { worker, detector } = await activated();
      expect(detector['screen']).not.toBeNull();

      const killed = workerManager.killWorker(worker, 'session-1');
      await ptyFactory.instances[0].simulateExit(0);
      await killed;

      expect(detector['screen']).toBeNull();
    });
  });

  // ========== PTY Exit Handling ==========

  describe('PTY exit handling', () => {
    it('should set pty to null on exit', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateExit(0);

      expect(worker.pty).toBeNull();
    });

    it('should dispose activity detector on agent worker exit', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      expect(worker.activityDetector).not.toBeNull();

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateExit(0);

      expect(worker.activityDetector).toBeNull();
    });

    it('should notify attached callbacks on exit', async () => {
      const worker = createTestTerminalWorker();
      await workerManager.activateTerminalWorkerPty(worker, defaultTerminalActivationParams);

      const exitCodes: number[] = [];
      const onExit = mock((exitCode: number, _signal: string | null) => { exitCodes.push(exitCode); });
      workerManager.attachCallbacks(worker, {
        onData: (_data: string, _offset: number) => {},
        onExit,
      });

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateExit(42);

      expect(onExit).toHaveBeenCalledTimes(1);
      expect(exitCodes[0]).toBe(42);
    });

    it('should fire global PTY exit callback', async () => {
      const globalExitCallback = mock(() => {});
      workerManager.setGlobalPtyExitCallback(globalExitCallback);

      const worker = createTestTerminalWorker('term-exit');
      await workerManager.activateTerminalWorkerPty(worker, {
        ...defaultTerminalActivationParams,
        sessionId: 'sess-exit',
      });

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateExit(0);

      // No agent exit details for a terminal worker.
      expect(globalExitCallback).toHaveBeenCalledWith('sess-exit', 'term-exit', 'unexpected', undefined);
    });

    it('should fire global worker exit callback', async () => {
      const globalWorkerExitCallback = mock(() => {});
      workerManager.setGlobalWorkerExitCallback(globalWorkerExitCallback);

      const worker = createTestTerminalWorker('term-wexit');
      await workerManager.activateTerminalWorkerPty(worker, {
        ...defaultTerminalActivationParams,
        sessionId: 'sess-wexit',
      });

      const mockPty = ptyFactory.instances[0];
      mockPty.simulateExit(1);

      expect(globalWorkerExitCallback).toHaveBeenCalledWith('sess-wexit', 'term-wexit', 1, 'unexpected');
    });
  });

  // ========== toPublicWorker Conversion ==========

  describe('toPublicWorker', () => {
    it('should convert an inactive agent worker (pty: null)', () => {
      const worker = createTestAgentWorker('pub-agent');
      const publicWorker = workerManager.toPublicWorker(worker);

      expect(publicWorker.id).toBe('pub-agent');
      expect(publicWorker.type).toBe('agent');
      if (publicWorker.type === 'agent') {
        expect(publicWorker.agentId).toBe(CLAUDE_CODE_AGENT_ID);
        expect(publicWorker.activated).toBe(false);
      }
    });

    it('should convert an active agent worker (pty active)', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const publicWorker = workerManager.toPublicWorker(worker);

      if (publicWorker.type === 'agent') {
        expect(publicWorker.activated).toBe(true);
      }
    });

    it('should convert a terminal worker', () => {
      const worker = createTestTerminalWorker('pub-term');
      const publicWorker = workerManager.toPublicWorker(worker);

      expect(publicWorker.id).toBe('pub-term');
      expect(publicWorker.type).toBe('terminal');
      if (publicWorker.type === 'terminal') {
        expect(publicWorker.activated).toBe(false);
      }
    });

    it('should convert a git-diff worker', () => {
      const worker = buildInternalGitDiffWorker({ id: 'pub-diff', name: 'Diff', baseCommit: 'abc123' });

      const publicWorker = workerManager.toPublicWorker(worker);

      expect(publicWorker.id).toBe('pub-diff');
      expect(publicWorker.type).toBe('git-diff');
      if (publicWorker.type === 'git-diff') {
        expect(publicWorker.baseCommit).toBe('abc123');
      }
    });

    it('should convert a file-viewer worker to exactly the base wire fields', () => {
      const worker = buildInternalFileViewerWorker({ id: 'pub-fv', name: 'Files' });

      expect(workerManager.toPublicWorker(worker)).toEqual({
        id: 'pub-fv',
        type: 'file-viewer',
        name: 'Files',
        createdAt: worker.createdAt,
      });
    });

    it('should convert an embedded-agent worker with activated: false when subprocess is null', () => {
      const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-embedded', embeddedAgentId: 'def-1', subprocess: null });

      const publicWorker = workerManager.toPublicWorker(worker);

      expect(publicWorker.id).toBe('pub-embedded');
      expect(publicWorker.type).toBe('embedded-agent');
      if (publicWorker.type === 'embedded-agent') {
        expect(publicWorker.embeddedAgentId).toBe('def-1');
        expect(publicWorker.activated).toBe(false);
      }
    });

    it('carries autoCompaction onto the public shape', () => {
      // The toggle only reaches the client through this conversion; dropping
      // it here would leave the control rendering the client's own default
      // regardless of what the server actually holds.
      const on = buildInternalEmbeddedAgentWorker({ id: 'pub-ac-on', autoCompaction: true });
      const off = buildInternalEmbeddedAgentWorker({ id: 'pub-ac-off', autoCompaction: false });

      const publicOn = workerManager.toPublicWorker(on);
      const publicOff = workerManager.toPublicWorker(off);

      expect(publicOn.type).toBe('embedded-agent');
      if (publicOn.type === 'embedded-agent') expect(publicOn.autoCompaction).toBe(true);
      expect(publicOff.type).toBe('embedded-agent');
      if (publicOff.type === 'embedded-agent') expect(publicOff.autoCompaction).toBe(false);
    });

    describe('contextWindowTokens (Issue #1556)', () => {
      function buildTestDefinition(contextWindowTokens?: number): EmbeddedAgentDefinition {
        return {
          id: 'def-1',
          name: 'Test Def',
          engine: 'openai-api',
          provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b', apiKeyRef: 'openai' },
          isBuiltIn: false,
          createdBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        };
      }

      it("carries the resolver's value onto the public shape when the definition declares a window", () => {
        const wmWithDefinition = new WorkerManager(
          new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          agentManager,
          new WorkerOutputFileManager(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (id) => (id === 'def-1' ? buildTestDefinition(128_000) : undefined),
        );
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-cw', embeddedAgentId: 'def-1' });

        const publicWorker = wmWithDefinition.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.contextWindowTokens).toBe(128_000);
        }
      });

      // Reach measurement (workflow.md "every pin's reach is measured"): this
      // case confirms the resolver is the ONLY source of the field on the
      // wire object. It intentionally injects a `getEmbeddedAgentFn` whose
      // underlying definition DOES genuinely declare a window
      // (`contextWindowTokens: 999_000` below), but the fn itself returns
      // `undefined` for THIS worker's id -- simulating "the resolver was not
      // reached / no definition found" (a dangling/deleted definition, or a
      // wrong-id lookup). If `toPublicWorker`'s embedded-agent case ever
      // stopped calling the resolver and instead read some other value (or
      // hard-coded a fallback), this assertion would need to change from
      // `undefined` to something else -- that is the mutation this pin
      // catches. A client-side "indeterminate gauge" state keys off exactly
      // this: absence of the field, never a substituted value.
      it('yields contextWindowTokens: undefined when the definition lookup misses, even though a definition WITH a window exists elsewhere', () => {
        const wmMissingDefinition = new WorkerManager(
          new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          agentManager,
          new WorkerOutputFileManager(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          // Genuinely has a window (999_000) but only for a DIFFERENT id --
          // the worker's own embeddedAgentId ('def-1') misses.
          (id) => (id === 'some-other-def' ? buildTestDefinition(999_000) : undefined),
        );
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-cw-miss', embeddedAgentId: 'def-1' });

        const publicWorker = wmMissingDefinition.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.contextWindowTokens).toBeUndefined();
        }
      });

      it('defaults to contextWindowTokens: undefined when no getEmbeddedAgentFn is injected (existing call sites)', () => {
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-cw-default', embeddedAgentId: 'def-1' });

        const publicWorker = workerManager.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.contextWindowTokens).toBeUndefined();
        }
      });
    });

    describe('mcpServers (epic #1636 Phase 5 PR-2)', () => {
      it('carries the internal worker mcpServers reading onto the public shape', () => {
        const worker = buildInternalEmbeddedAgentWorker({
          id: 'pub-mcp',
          mcpServers: [
            { name: 'agent-console', scope: 'reserved' },
            { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'denied' },
          ],
        });

        const publicWorker = workerManager.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.mcpServers).toEqual([
            { name: 'agent-console', scope: 'reserved' },
            { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'denied' },
          ]);
        }
      });

      it('omits mcpServers entirely (not `undefined`-valued) when the internal worker has no reading', () => {
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-mcp-none' });

        const publicWorker = workerManager.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect('mcpServers' in publicWorker).toBe(false);
        }
      });
    });

    describe('model / reasoningEffort / hasParameterOverride (agent-surface.md Phase 3)', () => {
      function buildTestDefinition(model: string): EmbeddedAgentDefinition {
        return {
          id: 'def-1',
          name: 'Test Def',
          engine: 'openai-api',
          provider: { baseUrl: 'http://localhost:11434/v1', model, apiKeyRef: 'openai' },
          isBuiltIn: false,
          createdBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      }

      function buildWorkerManagerWithDefinition(model: string): WorkerManager {
        return new WorkerManager(
          new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          agentManager,
          new WorkerOutputFileManager(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (id) => (id === 'def-1' ? buildTestDefinition(model) : undefined),
        );
      }

      it("carries the definition's model onto the public shape when the worker has no override", () => {
        const wm = buildWorkerManagerWithDefinition('qwen3:32b');
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-mp-def', embeddedAgentId: 'def-1' });

        const publicWorker = wm.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.model).toBe('qwen3:32b');
          expect(publicWorker.reasoningEffort).toBeNull();
          expect(publicWorker.hasParameterOverride).toBe(false);
        }
      });

      it("carries the WORKER's override onto the public shape, and flags it as an override", () => {
        const wm = buildWorkerManagerWithDefinition('qwen3:32b');
        const worker = buildInternalEmbeddedAgentWorker({
          id: 'pub-mp-override',
          embeddedAgentId: 'def-1',
          model: 'gpt-5-codex',
          reasoningEffort: 'high',
          contextWindowTokens: 200_000,
        });

        const publicWorker = wm.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.model).toBe('gpt-5-codex');
          expect(publicWorker.reasoningEffort).toBe('high');
          expect(publicWorker.hasParameterOverride).toBe(true);
        }
      });

      it('yields model: undefined when the definition lookup misses AND the worker has no override', () => {
        // Same reach argument as the contextWindowTokens miss case above:
        // absence is the wire's UNKNOWN, never a substituted default. A
        // control that edits the model keys off exactly this.
        const worker = buildInternalEmbeddedAgentWorker({ id: 'pub-mp-miss', embeddedAgentId: 'def-1' });

        const publicWorker = workerManager.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.model).toBeUndefined();
          expect(publicWorker.reasoningEffort).toBeNull();
          expect(publicWorker.hasParameterOverride).toBe(false);
        }
      });

      it("still yields the worker's own model when the definition lookup misses", () => {
        const worker = buildInternalEmbeddedAgentWorker({
          id: 'pub-mp-miss-override',
          embeddedAgentId: 'def-1',
          model: 'gpt-5-codex',
        });

        const publicWorker = workerManager.toPublicWorker(worker);

        expect(publicWorker.type).toBe('embedded-agent');
        if (publicWorker.type === 'embedded-agent') {
          expect(publicWorker.model).toBe('gpt-5-codex');
          expect(publicWorker.hasParameterOverride).toBe(true);
        }
      });
    });
  });

  // ========== toPersistedWorker Conversion ==========

  describe('toPersistedWorker', () => {
    it("round-trips an agent worker's model/reasoningEffort override (Issue #1541)", () => {
      const worker = createTestAgentWorker('persist-model');
      worker.model = 'claude-opus-4-6';
      worker.reasoningEffort = 'high';

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.model).toBe('claude-opus-4-6');
        expect(persisted.reasoningEffort).toBe('high');
      }
    });

    it('persists null for an agent worker with no override (Issue #1541)', () => {
      const worker = createTestAgentWorker('persist-no-model');

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.model).toBeNull();
        expect(persisted.reasoningEffort).toBeNull();
      }
    });

    it("round-trips an agent worker's console-minted conversation id (Issue #1387)", () => {
      const worker = createTestAgentWorker('persist-sdk-session');
      worker.sdkSessionId = 'minted-conversation-id';

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.sdkSessionId).toBe('minted-conversation-id');
      }
    });

    it('persists null for an agent worker with no conversation id yet (Issue #1387)', () => {
      const worker = createTestAgentWorker('persist-no-sdk-session');

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.sdkSessionId).toBeNull();
      }
    });

    it('round-trips an embedded-agent worker\'s autoCompaction, so a deliberate OFF survives a restart', () => {
      // Without this the toggle would silently re-enable itself every time
      // the server restarted -- the one direction a user would notice and
      // could not explain.
      const off = buildInternalEmbeddedAgentWorker({ id: 'persist-ac-off', autoCompaction: false });

      const persisted = workerManager.toPersistedWorker(off);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') expect(persisted.autoCompaction).toBe(false);
    });

    it('defaults a newly-initialized embedded-agent worker to autoCompaction ON', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-ac',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
      });

      expect(worker.autoCompaction).toBe(true);
    });

    it('should persist agent worker with pid when PTY is active', async () => {
      const worker = createTestAgentWorker();
      await workerManager.activateAgentWorkerPty(worker, defaultAgentActivationParams);

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.agentId).toBe(CLAUDE_CODE_AGENT_ID);
        expect(persisted.pid).toBe(ptyFactory.instances[0].pid);
      }
    });

    it('should persist agent worker with pid: null when PTY is not active', () => {
      const worker = createTestAgentWorker();

      const persisted = workerManager.toPersistedWorker(worker);

      if (persisted.type === 'agent') {
        expect(persisted.pid).toBeNull();
      }
    });

    it('should carry deliverInitialPromptOnActivation: true through to PersistedAgentWorker (Issue #1236)', () => {
      const worker = workerManager.initializeAgentWorker({
        id: 'agent-eligible',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
        deliverInitialPromptOnActivation: true,
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.deliverInitialPromptOnActivation).toBe(true);
      }
    });

    it('should carry deliverInitialPromptOnActivation: false through to PersistedAgentWorker (Issue #1236)', () => {
      const worker = createTestAgentWorker();

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('agent');
      if (persisted.type === 'agent') {
        expect(persisted.deliverInitialPromptOnActivation).toBe(false);
      }
    });

    it('should persist terminal worker', () => {
      const worker = createTestTerminalWorker();

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('terminal');
      if (persisted.type === 'terminal') {
        expect(persisted.pid).toBeNull();
      }
    });

    it('should persist git-diff worker with baseCommit', () => {
      const worker = buildInternalGitDiffWorker({ id: 'diff-1', name: 'Diff', baseCommit: 'def456' });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('git-diff');
      if (persisted.type === 'git-diff') {
        expect(persisted.baseCommit).toBe('def456');
      }
    });

    it('should persist a file-viewer worker with no type-specific field', () => {
      const worker = buildInternalFileViewerWorker({ id: 'fv-1', name: 'Files' });

      expect(workerManager.toPersistedWorker(worker)).toEqual({
        id: 'fv-1',
        type: 'file-viewer',
        name: 'Files',
        createdAt: worker.createdAt,
      });
    });

    it('should persist embedded-agent worker with pid: null when subprocess is null', () => {
      const worker = buildInternalEmbeddedAgentWorker({ id: 'embedded-1', embeddedAgentId: 'def-1', subprocess: null });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.embeddedAgentId).toBe('def-1');
        expect(persisted.pid).toBeNull();
      }
    });

    it('should persist deliverInitialPromptOnActivation: true through to PersistedEmbeddedAgentWorker', () => {
      const worker = buildInternalEmbeddedAgentWorker({
        id: 'embedded-eligible',
        embeddedAgentId: 'def-1',
        subprocess: null,
        deliverInitialPromptOnActivation: true,
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.deliverInitialPromptOnActivation).toBe(true);
      }
    });

    it('should persist deliverInitialPromptOnActivation: false through to PersistedEmbeddedAgentWorker', () => {
      const worker = buildInternalEmbeddedAgentWorker({
        id: 'embedded-not-eligible',
        embeddedAgentId: 'def-1',
        subprocess: null,
        deliverInitialPromptOnActivation: false,
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.deliverInitialPromptOnActivation).toBe(false);
      }
    });

    it('persists sdkSessionId through to PersistedEmbeddedAgentWorker (SDK Engine Phase 1)', () => {
      const worker = buildInternalEmbeddedAgentWorker({
        id: 'embedded-sdk-session',
        embeddedAgentId: 'def-sdk-1',
        subprocess: null,
        sdkSessionId: 'sdk-sess-abc',
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.sdkSessionId).toBe('sdk-sess-abc');
      }
    });

    it('persists a null sdkSessionId through to PersistedEmbeddedAgentWorker (openai-api engine)', () => {
      const worker = buildInternalEmbeddedAgentWorker({
        id: 'embedded-no-sdk-session',
        embeddedAgentId: 'def-1',
        subprocess: null,
        sdkSessionId: null,
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.sdkSessionId).toBeNull();
      }
    });

    it("round-trips an embedded-agent worker's model/reasoningEffort/contextWindowTokens override (#1554)", () => {
      const worker = buildInternalEmbeddedAgentWorker({
        id: 'embedded-persist-model',
        embeddedAgentId: 'def-1',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        contextWindowTokens: 200_000,
      });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.model).toBe('gpt-5-codex');
        expect(persisted.reasoningEffort).toBe('high');
        expect(persisted.contextWindowTokens).toBe(200_000);
      }
    });

    it('persists null for an embedded-agent worker with no model/reasoningEffort/contextWindowTokens override (#1554)', () => {
      const worker = buildInternalEmbeddedAgentWorker({ id: 'embedded-persist-no-model', embeddedAgentId: 'def-1' });

      const persisted = workerManager.toPersistedWorker(worker);

      expect(persisted.type).toBe('embedded-agent');
      if (persisted.type === 'embedded-agent') {
        expect(persisted.model).toBeNull();
        expect(persisted.reasoningEffort).toBeNull();
        expect(persisted.contextWindowTokens).toBeNull();
      }
    });
  });

  // ========== initializeEmbeddedAgentWorker ==========

  describe('initializeEmbeddedAgentWorker', () => {
    it('creates a deactivated worker (no subprocess, no stdin)', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
      });

      expect(worker.type).toBe('embedded-agent');
      expect(worker.embeddedAgentId).toBe('def-1');
      expect(worker.subprocess).toBeNull();
      expect(worker.stdin).toBeNull();
      expect(worker.activityState).toBe('unknown');
      expect(worker.outputOffset).toBe(0);
      expect(worker.connectionCallbacks.size).toBe(0);
      // SDK Engine Phase 1: a freshly-initialized worker never carries an SDK
      // session id -- it is only set later by the sdk-session-id event.
      expect(worker.sdkSessionId).toBeNull();
    });

    it('defaults deliverInitialPromptOnActivation to false when omitted', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded-no-flag',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
      });

      expect(worker.deliverInitialPromptOnActivation).toBe(false);
    });

    it('threads deliverInitialPromptOnActivation: true through to the worker', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded-with-flag',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
        deliverInitialPromptOnActivation: true,
      });

      expect(worker.deliverInitialPromptOnActivation).toBe(true);
    });

    it('defaults model/reasoningEffort/contextWindowTokens to null when omitted (#1554)', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded-no-params',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
      });

      expect(worker.model).toBeNull();
      expect(worker.reasoningEffort).toBeNull();
      expect(worker.contextWindowTokens).toBeNull();
    });

    it('threads model/reasoningEffort/contextWindowTokens through to the worker when provided (#1554)', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded-with-params',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        contextWindowTokens: 200_000,
      });

      expect(worker.model).toBe('gpt-5-codex');
      expect(worker.reasoningEffort).toBe('high');
      expect(worker.contextWindowTokens).toBe(200_000);
    });

    it('treats an explicit null for model/reasoningEffort/contextWindowTokens as no override (#1554)', () => {
      const worker = workerManager.initializeEmbeddedAgentWorker({
        id: 'init-embedded-explicit-null',
        name: 'Embedded Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        embeddedAgentId: 'def-1',
        model: null,
        reasoningEffort: null,
        contextWindowTokens: null,
      });

      expect(worker.model).toBeNull();
      expect(worker.reasoningEffort).toBeNull();
      expect(worker.contextWindowTokens).toBeNull();
    });
  });

  // ========== restoreWorkersFromPersistence ==========

  describe('restoreWorkersFromPersistence', () => {
    it('should restore agent workers with pty: null', () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({ id: 'restored-agent', name: 'Agent', agentId: 'claude-code', pid: 12345 }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      expect(workers.size).toBe(1);
      const worker = workers.get('restored-agent')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.pty).toBeNull();
        expect(worker.activityState).toBe('unknown');
        expect(worker.activityDetector).toBeNull();
        expect(worker.connectionCallbacks.size).toBe(0);
      }
    });

    it("should restore an agent worker's model/reasoningEffort override across a server restart (Issue #1541)", () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({
          id: 'restored-agent-model',
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-model')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.model).toBe('claude-opus-4-6');
        expect(worker.reasoningEffort).toBe('high');
      }
    });

    it('should restore an agent worker with model/reasoningEffort null when no override was persisted (Issue #1541)', () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({ id: 'restored-agent-no-model', agentId: 'claude-code' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-no-model')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.model).toBeNull();
        expect(worker.reasoningEffort).toBeNull();
      }
    });

    it("should restore an agent worker's console-minted conversation id across a server restart (Issue #1387)", () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({
          id: 'restored-agent-sdk-session',
          agentId: 'claude-code',
          sdkSessionId: 'persisted-conversation-id',
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-sdk-session')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.sdkSessionId).toBe('persisted-conversation-id');
      }
    });

    it('should restore an agent worker with sdkSessionId null when no conversation id was persisted (legacy worker, Issue #1387)', () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({ id: 'restored-agent-no-sdk-session', agentId: 'claude-code' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-no-sdk-session')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.sdkSessionId).toBeNull();
      }
    });

    it('should restore agent workers with deliverInitialPromptOnActivation: true when persisted as eligible (Issue #1236)', () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({
          id: 'restored-agent-eligible',
          agentId: 'claude-code',
          deliverInitialPromptOnActivation: true,
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-eligible')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.deliverInitialPromptOnActivation).toBe(true);
      }
    });

    it('should restore agent workers with deliverInitialPromptOnActivation: false when persisted as not eligible (Issue #1236)', () => {
      const persistedWorkers: PersistedAgentWorker[] = [
        buildPersistedAgentWorker({
          id: 'restored-agent-ineligible',
          agentId: 'claude-code',
          deliverInitialPromptOnActivation: false,
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-agent-ineligible')!;
      expect(worker.type).toBe('agent');
      if (worker.type === 'agent') {
        expect(worker.deliverInitialPromptOnActivation).toBe(false);
      }
    });

    it('should restore terminal workers with pty: null', () => {
      const persistedWorkers: PersistedTerminalWorker[] = [
        buildPersistedTerminalWorker({ id: 'restored-term', name: 'Terminal' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-term')!;
      expect(worker.type).toBe('terminal');
      if (worker.type === 'terminal') {
        expect(worker.pty).toBeNull();
        expect(worker.connectionCallbacks.size).toBe(0);
      }
    });

    it('should restore git-diff workers fully (no PTY needed)', () => {
      const persistedWorkers: PersistedGitDiffWorker[] = [
        buildPersistedGitDiffWorker({ id: 'restored-diff', name: 'Diff', baseCommit: 'xyz789' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-diff')!;
      expect(worker.type).toBe('git-diff');
      if (worker.type === 'git-diff') {
        expect(worker.baseCommit).toBe('xyz789');
      }
    });

    it('should restore file-viewer workers fully (nothing to activate)', () => {
      const workers = workerManager.restoreWorkersFromPersistence([
        buildPersistedFileViewerWorker({ id: 'restored-fv', name: 'Files' }),
      ]);

      expect(workers.get('restored-fv')).toEqual({
        id: 'restored-fv',
        type: 'file-viewer',
        name: 'Files',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    });

    it('should restore embedded-agent workers with subprocess: null and deliverInitialPromptOnActivation: true when persisted as eligible (Issue #1074)', () => {
      const persistedWorkers = [
        buildPersistedEmbeddedAgentWorker({
          id: 'restored-embedded',
          embeddedAgentId: 'def-1',
          pid: 4321,
          deliverInitialPromptOnActivation: true,
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-embedded')!;
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.subprocess).toBeNull();
        expect(worker.stdin).toBeNull();
        expect(worker.embeddedAgentId).toBe('def-1');
        expect(worker.activityState).toBe('unknown');
        expect(worker.outputOffset).toBe(0);
        expect(worker.connectionCallbacks.size).toBe(0);
        // Core regression-guard for Issue #1074: the eligibility marker now
        // round-trips from the persisted row instead of being hard-coded false.
        expect(worker.deliverInitialPromptOnActivation).toBe(true);
      }
    });

    it('should restore embedded-agent workers with sdkSessionId round-tripped from the persisted row (SDK Engine Phase 1)', () => {
      const persistedWorkers = [
        buildPersistedEmbeddedAgentWorker({
          id: 'restored-embedded-sdk-session',
          embeddedAgentId: 'def-sdk-1',
          pid: null,
          sdkSessionId: 'sdk-sess-restored',
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-embedded-sdk-session')!;
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.sdkSessionId).toBe('sdk-sess-restored');
      }
    });

    it("should restore an embedded-agent worker's model/reasoningEffort/contextWindowTokens override across a server restart (#1554)", () => {
      const persistedWorkers = [
        buildPersistedEmbeddedAgentWorker({
          id: 'restored-embedded-model',
          embeddedAgentId: 'def-1',
          model: 'gpt-5-codex',
          reasoningEffort: 'high',
          contextWindowTokens: 200_000,
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-embedded-model')!;
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.model).toBe('gpt-5-codex');
        expect(worker.reasoningEffort).toBe('high');
        expect(worker.contextWindowTokens).toBe(200_000);
      }
    });

    it('should restore an embedded-agent worker with model/reasoningEffort/contextWindowTokens null when no override was persisted (#1554)', () => {
      const persistedWorkers = [
        buildPersistedEmbeddedAgentWorker({ id: 'restored-embedded-no-model', embeddedAgentId: 'def-1' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-embedded-no-model')!;
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.model).toBeNull();
        expect(worker.reasoningEffort).toBeNull();
        expect(worker.contextWindowTokens).toBeNull();
      }
    });

    it('should restore embedded-agent workers with deliverInitialPromptOnActivation: false when persisted as not eligible', () => {
      const persistedWorkers = [
        buildPersistedEmbeddedAgentWorker({
          id: 'restored-embedded-ineligible',
          embeddedAgentId: 'def-1',
          pid: 4321,
          deliverInitialPromptOnActivation: false,
        }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const worker = workers.get('restored-embedded-ineligible')!;
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.subprocess).toBeNull();
        expect(worker.stdin).toBeNull();
        expect(worker.embeddedAgentId).toBe('def-1');
        expect(worker.activityState).toBe('unknown');
        expect(worker.outputOffset).toBe(0);
        expect(worker.connectionCallbacks.size).toBe(0);
        expect(worker.deliverInitialPromptOnActivation).toBe(false);
      }
    });

    it('should restore multiple workers of different types', () => {
      const persistedWorkers = [
        buildPersistedAgentWorker({ id: 'a1', name: 'A', agentId: 'claude-code', pid: 100 }),
        buildPersistedTerminalWorker({ id: 't1', name: 'T' }),
        buildPersistedGitDiffWorker({ id: 'd1', name: 'D', baseCommit: 'head' }),
        buildPersistedEmbeddedAgentWorker({ id: 'e1', embeddedAgentId: 'def-1' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      expect(workers.size).toBe(4);
      expect(workers.get('a1')!.type).toBe('agent');
      expect(workers.get('t1')!.type).toBe('terminal');
      expect(workers.get('d1')!.type).toBe('git-diff');
      expect(workers.get('e1')!.type).toBe('embedded-agent');
    });

    it('should give each worker its own connectionCallbacks Map', () => {
      const persistedWorkers = [
        buildPersistedAgentWorker({ id: 'a1', name: 'A', agentId: 'claude-code' }),
        buildPersistedAgentWorker({ id: 'a2', name: 'B', agentId: 'claude-code' }),
      ];

      const workers = workerManager.restoreWorkersFromPersistence(persistedWorkers);

      const w1 = workers.get('a1')! as InternalAgentWorker;
      const w2 = workers.get('a2')! as InternalAgentWorker;
      // They should be separate Map instances
      expect(w1.connectionCallbacks).not.toBe(w2.connectionCallbacks);
    });
  });

  // ========== Global Callbacks ==========

  describe('setGlobalActivityCallback', () => {
    it('should fire on activity state changes from PTY output', async () => {
      const globalCallback = mock(() => {});
      workerManager.setGlobalActivityCallback(globalCallback);

      const worker = createTestAgentWorker('act-worker');
      await workerManager.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        sessionId: 'act-session',
      });

      // The initial 'idle' state is set during activation
      expect(globalCallback).toHaveBeenCalledWith('act-session', 'act-worker', 'idle');
    });
  });

  // ========== setupWorkerEventHandlers validation ==========

  describe('setupWorkerEventHandlers validation', () => {
    it('should throw if sessionId is empty string', async () => {
      const worker = createTestTerminalWorker();
      // We need to bypass the PTY null check by setting pty first
      // Actually, activateTerminalWorkerPty calls setupWorkerEventHandlers internally
      // So we test by passing an empty sessionId
      await expect(
        workerManager.activateTerminalWorkerPty(worker, {
          ...defaultTerminalActivationParams,
          sessionId: '',
        })
      ).rejects.toThrow('sessionId is required');
    });
  });

  // ========== MCP token lifecycle (Issue #1030 workstream 2) ==========
  //
  // For each terminal-agent worker activated in AUTH_MODE=multi-user, the
  // server mints an MCP bearer token, writes it to a user-owned 0600 file,
  // and passes ONLY the file path via AGENT_CONSOLE_MCP_TOKEN_FILE. The raw
  // token must never appear in argv/env (docs/design/embedded-agent-worker.md
  // § "MCP caller identity"). See privilege-elevation.ts:writeUserOwnedSecretFile.
  describe('MCP token lifecycle (multi-user mode)', () => {
    const originalAuthMode = process.env.AUTH_MODE;

    afterEach(() => {
      if (originalAuthMode === undefined) {
        delete process.env.AUTH_MODE;
      } else {
        process.env.AUTH_MODE = originalAuthMode;
      }
    });

    interface FakeMcpTokenRegistry {
      mint: ReturnType<typeof mock>;
      revokeByWorker: ReturnType<typeof mock>;
      revoke: ReturnType<typeof mock>;
      mintedIdentities: Array<{ sessionId: string; workerId: string; userId: string }>;
      revokedWorkerIds: string[];
    }

    function createFakeMcpTokenRegistry(mintedToken = 'fake-mcp-token-value'): FakeMcpTokenRegistry {
      const mintedIdentities: Array<{ sessionId: string; workerId: string; userId: string }> = [];
      const revokedWorkerIds: string[] = [];
      return {
        mint: mock((identity: { sessionId: string; workerId: string; userId: string }) => {
          mintedIdentities.push(identity);
          return mintedToken;
        }),
        revokeByWorker: mock((workerId: string) => {
          revokedWorkerIds.push(workerId);
        }),
        revoke: mock(() => {}),
        mintedIdentities,
        revokedWorkerIds,
      };
    }

    /**
     * Command-discriminating fake `runAsUser`. writeUserOwnedSecretFile's
     * command contains `cat >`; rmRecursiveAsUser's command contains `rm -rf`.
     * Splitting responders per shape avoids one generic mock breaking either
     * flow (see memory: wrapper-consumer test responder splitting).
     */
    function createCommandDiscriminatingRunAsUser(opts: {
      writeExitCode?: number;
      writeTimedOut?: boolean;
    } = {}) {
      const writeCalls: RunAsUserOpts[] = [];
      const rmCalls: RunAsUserOpts[] = [];
      const fake: typeof runAsUser = async (callOpts) => {
        if (callOpts.command.includes('cat >')) {
          writeCalls.push(callOpts);
          return {
            stdout: '',
            stderr: '',
            exitCode: opts.writeExitCode ?? 0,
            timedOut: opts.writeTimedOut ?? false, cwdFailed: false,
          };
        }
        rmCalls.push(callOpts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      return { fake, writeCalls, rmCalls };
    }

    function buildManagerWithSeams(seams: {
      mcpTokenRegistry?: FakeMcpTokenRegistry;
      lookupOsUserFn?: LookupOsUserFn;
      runAsUserImpl?: typeof runAsUser;
      assertSpawnCwdFn?: typeof assertSpawnCwdExists;
    }): WorkerManager {
      const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
      return new WorkerManager(
        userMode,
        agentManager,
        new WorkerOutputFileManager(),
        seams.mcpTokenRegistry,
        seams.lookupOsUserFn,
        seams.runAsUserImpl,
        undefined,
        undefined,
        undefined,
        // Issue #1892: these tests set AUTH_MODE=multi-user with a
        // username ('alice') that is not the real server-process user, so
        // the real assertSpawnCwdExists would take the ELEVATED branch and
        // shell out to a real `sudo -u alice test -d ...` -- not just
        // unsafe in a unit test, but orthogonal to what this describe block
        // actually tests (MCP token lifecycle). Default to a no-op stub
        // unless a test explicitly injects its own.
        seams.assertSpawnCwdFn ?? (async () => {}),
      );
    }

    function getLastSpawnEnv(): Record<string, string> | undefined {
      const calls = ptyFactory.spawn.mock.calls;
      const lastCall = calls[calls.length - 1];
      return lastCall[2]?.env;
    }

    function getLastSpawnArgv(): string[] | undefined {
      const calls = ptyFactory.spawn.mock.calls;
      const lastCall = calls[calls.length - 1];
      return lastCall[1];
    }

    const defaultLookupOsUserFn: LookupOsUserFn = async (username) => ({
      uid: 1000,
      homeDir: `/home/${username}`,
    });

    it.each([
      ['exits', async (_wm: WorkerManager, _worker: InternalAgentWorker) => {
        await ptyFactory.instances[0].simulateExit(1);
      }],
      ['is killed', async (wm: WorkerManager, worker: InternalAgentWorker) => {
        const killed = wm.killWorker(worker, 'session-1');
        await ptyFactory.instances[0].simulateExit(0);
        await killed;
      }],
    ])('cleans up when an activity callback throws as an asking agent %s', async (_name, end) => {
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ mcpTokenRegistry: registry, runAsUserImpl });
      const worker = createTestAgentWorker();
      await wm.activateAgentWorkerPty(worker, defaultAgentActivationParams);
      ptyFactory.instances[0].simulateData('Do you want to proceed?');
      for (let i = 0; i < 400 && worker.activityState !== 'asking'; i++) await Bun.sleep(5);
      expect(worker.activityState).toBe('asking');
      worker.mcpToken = { filePath: '/test/token-file', username: 'testuser' };
      worker.promptFile = { filePath: '/test/prompt-file', username: 'testuser' };
      const exitCallback = mock(() => {});
      wm.setGlobalPtyExitCallback(exitCallback);
      wm.setGlobalActivityCallback(() => {
        throw new Error('listener failed');
      });
      const errorSpy = spyOn(rootLogger, 'error');
      try {
        await end(wm, worker);
        for (let i = 0; i < 400 && rmCalls.length < 2; i++) await Bun.sleep(5);

        expect(errorSpy.mock.calls.map((call) => String(call[1]))).toContain(
          'Activity state callback failed as the agent process ended',
        );
        expect(exitCallback).toHaveBeenCalledTimes(1);
        expect(registry.revokedWorkerIds).toContain(worker.id);
        expect(rmCalls).toHaveLength(2);
        expect(worker.mcpToken).toBeNull();
        expect(worker.promptFile).toBeNull();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('multi-user + valid createdByUserId + successful write: injects AGENT_CONSOLE_MCP_TOKEN_FILE, mints correct identity, and never leaks the raw token into argv/env', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: defaultLookupOsUserFn,
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-1',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'alice',
        createdByUserId: 'user-uuid-1',
      });

      expect(registry.mintedIdentities).toEqual([
        { sessionId: 'session-1', workerId: 'mcp-agent-1', userId: 'user-uuid-1' },
      ]);
      expect(worker.mcpToken).toEqual({
        filePath: '/home/alice/.agent-console/mcp-tokens/mcp-agent-1.token',
        username: 'alice',
      });

      const env = getLastSpawnEnv();
      expect(env).toBeDefined();
      expect(env!.AGENT_CONSOLE_MCP_TOKEN_FILE).toBe(
        '/home/alice/.agent-console/mcp-tokens/mcp-agent-1.token',
      );

      // Negative assertions (mandatory per os-environment-coupling.md): the
      // raw token must not appear in the PTY env, nor in the elevated
      // write's command string (it travels only via stdin).
      expect(Object.values(env!)).not.toContain('fake-mcp-token-value');
      expect(writeCalls.length).toBe(1);
      expect(writeCalls[0].command).not.toContain('fake-mcp-token-value');
      expect(writeCalls[0].command).toContain("cat > '/home/alice/.agent-console/mcp-tokens/mcp-agent-1.token'");
      expect(writeCalls[0].stdin).toBe('fake-mcp-token-value');

      // Negative assertion on the PTY spawn argv itself: only the file-path
      // env var may carry MCP identity info; the raw token string must never
      // appear anywhere in the argv passed to the underlying spawn.
      const argv = getLastSpawnArgv();
      expect(argv).toBeDefined();
      expect(argv!.join(' ')).not.toContain('fake-mcp-token-value');
    });

    it.each([
      ['another OS user (elevated path)', 'alice'],
      ['the server process user (direct path)', os.userInfo().username],
    ])(
      'keeps the new token and prompt files when %s activates again while the exit deletion is held back (Issue #2571)',
      async (_label, username) => {
        process.env.AUTH_MODE = 'multi-user';
        // The files on disk, as the fake commands leave them.
        const files = new Set<string>();
        const deletions: RunAsUserOpts[] = [];
        let releaseDeletions!: () => void;
        const released = new Promise<void>((resolve) => { releaseDeletions = resolve; });
        const runAsUserImpl: typeof runAsUser = async (callOpts) => {
          const filePath = /'([^']+\.(?:token|prompt))'/.exec(callOpts.command)![1];
          if (callOpts.command.includes('cat >')) {
            files.add(filePath);
          } else {
            deletions.push(callOpts);
            await released;
            files.delete(filePath);
          }
          return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
        };
        const wm = buildManagerWithSeams({
          mcpTokenRegistry: createFakeMcpTokenRegistry(),
          lookupOsUserFn: defaultLookupOsUserFn,
          runAsUserImpl,
        });
        const params = {
          ...defaultAgentActivationParams,
          username,
          createdByUserId: 'user-uuid-1',
          initialPrompt: 'do the task',
        };
        // As a restart does: a new worker object with the same id.
        const newWorker = () =>
          wm.initializeAgentWorker({
            id: 'mcp-agent-reopen',
            name: 'Agent',
            createdAt: new Date().toISOString(),
            agentId: CLAUDE_CODE_AGENT_ID,
          });

        await wm.activateAgentWorkerPty(newWorker(), params);
        expect(files.size).toBe(2);
        await ptyFactory.instances.at(-1)!.simulateExit(0);

        const second = newWorker();
        const activation = wm.activateAgentWorkerPty(second, params);
        await Bun.sleep(20);
        releaseDeletions();
        await activation;
        await Bun.sleep(1);

        expect([...files].sort()).toEqual([second.mcpToken!.filePath, second.promptFile!.filePath].sort());
        // What bounds the wait: each deletion has a timeout.
        expect(deletions.map((call) => call.timeoutMs)).toEqual([30_000, 30_000]);
      },
    );

    it('single-user mode: does not mint a token or inject the env var (polarity: fails if the AUTH_MODE gate is removed)', async () => {
      delete process.env.AUTH_MODE;
      expect(isMultiUserAuthMode()).toBe(false);
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: defaultLookupOsUserFn,
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-2',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'alice',
        createdByUserId: 'user-uuid-1',
      });

      expect(registry.mint).not.toHaveBeenCalled();
      expect(worker.mcpToken).toBeNull();
      const env = getLastSpawnEnv();
      expect(env!.AGENT_CONSOLE_MCP_TOKEN_FILE).toBeUndefined();
    });

    it('multi-user + missing createdByUserId: skips minting but activation still succeeds (worker gets a pty)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: defaultLookupOsUserFn,
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-3',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          // createdByUserId intentionally omitted (legacy / ownerless session)
        });

        expect(registry.mint).not.toHaveBeenCalled();
        expect(worker.mcpToken).toBeNull();
        expect(worker.pty).not.toBeNull();
        const env = getLastSpawnEnv();
        expect(env!.AGENT_CONSOLE_MCP_TOKEN_FILE).toBeUndefined();

        // Issue #1399: the mint-skip warn log used to point at Issue #1107
        // ("see Issue #1107") as though it still tracked restoring `enforce`.
        // Pin the corrected wording so a future edit cannot silently
        // reintroduce a pointer to that closed Issue.
        const mintSkipWarnCall = warnSpy.mock.calls.find(
          (call) => typeof call[1] === 'string' && call[1].includes('activated without session.createdBy'),
        );
        expect(mintSkipWarnCall).toBeDefined();
        const warnMessage = mintSkipWarnCall![1] as string;
        expect(warnMessage).toContain('enforce is opt-in');
        expect(warnMessage).not.toContain('Issue #1107');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('multi-user + missing createdByUserId + AGENT_CONSOLE_MCP_AUTH=enforce: still skips minting but activation succeeds (mint-skip is independent of the auth mode)', async () => {
      // Regression guard for the AGENT_CONSOLE_MCP_AUTH default change
      // (Sprint 2026-07-16): this mint-skip branch never consulted the auth
      // mode and must not start depending on it now that the default
      // differs from before.
      const originalMcpAuth = process.env.AGENT_CONSOLE_MCP_AUTH;
      const originalAuthModeLocal = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      process.env.AGENT_CONSOLE_MCP_AUTH = 'enforce';
      try {
        const registry = createFakeMcpTokenRegistry();
        const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({
          mcpTokenRegistry: registry,
          lookupOsUserFn: defaultLookupOsUserFn,
          runAsUserImpl,
        });

        const worker = wm.initializeAgentWorker({
          id: 'mcp-agent-3b',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          // createdByUserId intentionally omitted (legacy / ownerless session)
        });

        expect(registry.mint).not.toHaveBeenCalled();
        expect(worker.mcpToken).toBeNull();
        expect(worker.pty).not.toBeNull();
        const env = getLastSpawnEnv();
        expect(env!.AGENT_CONSOLE_MCP_TOKEN_FILE).toBeUndefined();
      } finally {
        if (originalMcpAuth === undefined) {
          delete process.env.AGENT_CONSOLE_MCP_AUTH;
        } else {
          process.env.AGENT_CONSOLE_MCP_AUTH = originalMcpAuth;
        }
        if (originalAuthModeLocal === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthModeLocal;
        }
      }
    });

    it('multi-user + writeUserOwnedSecretFile failure: activation throws and revokes the just-minted token', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser({ writeExitCode: 1 });
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: defaultLookupOsUserFn,
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-4',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await expect(
        wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          createdByUserId: 'user-uuid-1',
        }),
      ).rejects.toThrow();

      expect(registry.mintedIdentities.length).toBe(1);
      // Revoked twice: once from the MCP-token block's own inline
      // fast-path revoke (fires immediately on the write-failure branch,
      // before the throw), and again from the outer catch block's
      // revokeAndDeleteMcpToken -- worker.mcpToken is set BEFORE the write
      // (not after success), so it is already non-null when the catch
      // runs and its null-check no longer short-circuits.
      expect(registry.revokedWorkerIds).toEqual(['mcp-agent-4', 'mcp-agent-4']);
      expect(worker.mcpToken).toBeNull();
    });

    it('multi-user + lookupOsUserFn resolving null: skips minting without throwing', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: async () => null,
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-5',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'alice',
        createdByUserId: 'user-uuid-1',
      });

      expect(registry.mint).not.toHaveBeenCalled();
      expect(worker.mcpToken).toBeNull();
      expect(worker.pty).not.toBeNull();
    });

    it('multi-user + lookupOsUserFn throwing: skips minting without crashing activation', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const registry = createFakeMcpTokenRegistry();
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({
        mcpTokenRegistry: registry,
        lookupOsUserFn: async () => {
          throw new Error('boom: lookup implementation misbehaved');
        },
        runAsUserImpl,
      });

      const worker = wm.initializeAgentWorker({
        id: 'mcp-agent-6',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'alice',
        createdByUserId: 'user-uuid-1',
      });

      expect(registry.mint).not.toHaveBeenCalled();
      expect(worker.mcpToken).toBeNull();
      expect(worker.pty).not.toBeNull();
    });

    describe('cleanup on kill / exit', () => {
      async function activateWithToken(id: string): Promise<{
        wm: WorkerManager;
        worker: InternalAgentWorker;
        registry: FakeMcpTokenRegistry;
        rmCalls: RunAsUserOpts[];
      }> {
        process.env.AUTH_MODE = 'multi-user';
        const registry = createFakeMcpTokenRegistry();
        const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({
          mcpTokenRegistry: registry,
          lookupOsUserFn: defaultLookupOsUserFn,
          runAsUserImpl,
        });

        const worker = wm.initializeAgentWorker({
          id,
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          createdByUserId: 'user-uuid-1',
        });

        expect(worker.mcpToken).not.toBeNull();
        return { wm, worker, registry, rmCalls };
      }

      it('killWorker revokes the token and deletes its file', async () => {
        const { wm, worker, registry, rmCalls } = await activateWithToken('mcp-kill-1');
        const filePath = worker.mcpToken!.filePath;

        await wm.killWorker(worker, 'session-1');

        expect(registry.revokedWorkerIds).toEqual(['mcp-kill-1']);
        expect(worker.mcpToken).toBeNull();
        expect(rmCalls.length).toBe(1);
        expect(rmCalls[0].command).toContain(`rm -rf -- '${filePath}'`);
        // The cleanup must run as the token file's OWNING user ('alice',
        // the worker's elevated identity from activateWithToken), not the
        // server process user -- otherwise the elevated rm would fail
        // against a file it doesn't own.
        expect(rmCalls[0].username).toBe('alice');
      });

      it('PTY exit (unexpected) revokes the token and deletes its file', async () => {
        const { worker, registry, rmCalls } = await activateWithToken('mcp-exit-1');
        const filePath = worker.mcpToken!.filePath;

        const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
        mockPty.simulateExit(1);

        // revokeByWorker fires synchronously (before the first await inside
        // revokeAndDeleteMcpToken), so no tick is needed for this assertion.
        expect(registry.revokedWorkerIds).toEqual(['mcp-exit-1']);
        expect(worker.mcpToken).toBeNull();

        // The file deletion itself is fire-and-forget from the sync PTY exit
        // callback; flush microtasks so the awaited rmRecursiveAsUser call
        // inside revokeAndDeleteMcpToken has a chance to run.
        await Promise.resolve();
        await Promise.resolve();
        expect(rmCalls.length).toBe(1);
        expect(rmCalls[0].command).toContain(`rm -rf -- '${filePath}'`);
      });

      it('killWorker on a worker with mcpToken: null is a no-op for token cleanup (no crash, no revoke/delete)', async () => {
        const registry = createFakeMcpTokenRegistry();
        const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({
          mcpTokenRegistry: registry,
          lookupOsUserFn: defaultLookupOsUserFn,
          runAsUserImpl,
        });
        // Single-user activation: no token minted.
        delete process.env.AUTH_MODE;
        const worker = wm.initializeAgentWorker({
          id: 'mcp-none-1',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
        });
        expect(worker.mcpToken).toBeNull();

        await wm.killWorker(worker, 'session-1');

        expect(registry.revokeByWorker).not.toHaveBeenCalled();
        expect(rmCalls.length).toBe(0);
      });
    });
  });

  describe('prompt file lifecycle (Issue #1234)', () => {
    const originalAuthMode = process.env.AUTH_MODE;

    afterEach(() => {
      if (originalAuthMode === undefined) {
        delete process.env.AUTH_MODE;
      } else {
        process.env.AUTH_MODE = originalAuthMode;
      }
    });

    /**
     * Command-discriminating fake `runAsUser`, mirroring the MCP token
     * lifecycle describe block's helper of the same shape (see "wrapper-
     * consumer test responder splitting" in memory): writeUserOwnedSecretFile's
     * command contains `cat >`; rmRecursiveAsUser's command contains `rm -rf`.
     */
    function createCommandDiscriminatingRunAsUser(opts: {
      writeExitCode?: number;
      writeTimedOut?: boolean;
    } = {}) {
      const writeCalls: RunAsUserOpts[] = [];
      const rmCalls: RunAsUserOpts[] = [];
      const fake: typeof runAsUser = async (callOpts) => {
        if (callOpts.command.includes('cat >')) {
          writeCalls.push(callOpts);
          return {
            stdout: '',
            stderr: '',
            exitCode: opts.writeExitCode ?? 0,
            timedOut: opts.writeTimedOut ?? false, cwdFailed: false,
          };
        }
        rmCalls.push(callOpts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      return { fake, writeCalls, rmCalls };
    }

    function buildManagerWithSeams(seams: {
      lookupOsUserFn?: LookupOsUserFn;
      runAsUserImpl?: typeof runAsUser;
      mcpTokenRegistry?: { mint: (identity: { sessionId: string; workerId: string; userId: string }) => string; revokeByWorker: (workerId: string) => void; revoke: (token: string) => void };
      assertSpawnCwdFn?: typeof assertSpawnCwdExists;
    }): WorkerManager {
      const userMode = new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' });
      return new WorkerManager(
        userMode,
        agentManager,
        new WorkerOutputFileManager(),
        seams.mcpTokenRegistry,
        seams.lookupOsUserFn,
        seams.runAsUserImpl,
        undefined,
        undefined,
        undefined,
        // Issue #1892: same rationale as the MCP token lifecycle describe
        // block's helper of the same shape -- "multi-user elevated" tests
        // here use username 'alice' under AUTH_MODE=multi-user, which would
        // otherwise drive the real assertSpawnCwdExists into a real `sudo`
        // shell-out. Default to a no-op stub unless a test injects its own.
        seams.assertSpawnCwdFn ?? (async () => {}),
      );
    }

    /**
     * Path-discriminating fake `runAsUser` for tests that need ONE `cat >`
     * write (prompt file or MCP token file) to succeed while the OTHER
     * fails, within the same activation. `failSuffix` matches against the
     * destination path embedded in the write command (`.prompt` vs
     * `.token`).
     */
    function createPathDiscriminatingRunAsUser(opts: { failSuffix: string }) {
      const writeCalls: RunAsUserOpts[] = [];
      const rmCalls: RunAsUserOpts[] = [];
      const fake: typeof runAsUser = async (callOpts) => {
        if (callOpts.command.includes('cat >')) {
          writeCalls.push(callOpts);
          return {
            stdout: '',
            stderr: '',
            exitCode: callOpts.command.includes(opts.failSuffix) ? 1 : 0,
            timedOut: false, cwdFailed: false,
          };
        }
        rmCalls.push(callOpts);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      return { fake, writeCalls, rmCalls };
    }

    const defaultLookupOsUserFn: LookupOsUserFn = async (username) => ({
      uid: 1000,
      homeDir: `/home/${username}`,
    });

    /** The actual bytes injected into the PTY as typeahead (see setupWorkerEventHandlers). */
    function getLastInjectedCommand(): string | undefined {
      const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      return mockPty?.writtenData[0];
    }

    const LONG_PROMPT = 'A'.repeat(5200);

    it('single-user mode, non-empty prompt, template with {{prompt}}: writes a prompt file and injects a bounded command (no AUTH_MODE gate)', async () => {
      // Explicit single-user-mode regression guard: this is the exact bug the
      // issue exists to fix, and the fix must NOT be gated on AUTH_MODE.
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-1',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
        initialPrompt: LONG_PROMPT,
      });

      const expectedFilePath = `${TEST_CONFIG_DIR}/prompts/prompt-agent-1.prompt`;
      expect(worker.promptFile).toEqual({ filePath: expectedFilePath, username: 'testuser' });

      expect(writeCalls.length).toBe(1);
      expect(writeCalls[0].command).toContain(`cat > '${expectedFilePath}'`);
      expect(writeCalls[0].stdin).toBe(LONG_PROMPT);

      const injectedCommand = getLastInjectedCommand();
      expect(injectedCommand).toBeDefined();
      // Bounded well under the ~1KB/4096B tty canonical-mode input buffer,
      // even though the prompt itself is 5200 bytes.
      expect(Buffer.byteLength(injectedCommand!, 'utf-8')).toBeLessThan(512);
      expect(injectedCommand).toContain(`"$(cat '`);
      expect(injectedCommand).not.toContain('AAAA');
    });

    it('multi-user elevated: prompt file path uses the OS user home directory', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-2',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'alice',
        initialPrompt: 'hello world',
      });

      expect(worker.promptFile).toEqual({
        filePath: '/home/alice/.agent-console/prompts/prompt-agent-2.prompt',
        username: 'alice',
      });
    });

    it('multi-user elevation-skip (username equals server process user): prompt file path uses getConfigDir()', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-3',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      // shouldElevateForUser bypasses elevation when username === the server
      // process's own OS user, even under AUTH_MODE=multi-user.
      const serverUsername = os.userInfo().username;

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: serverUsername,
        initialPrompt: 'hello world',
      });

      expect(worker.promptFile).toEqual({
        filePath: `${TEST_CONFIG_DIR}/prompts/prompt-agent-3.prompt`,
        username: serverUsername,
      });
    });

    it('delivers special characters (quotes, backticks, $, backslashes, newlines) to the prompt file verbatim via stdin', async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-4',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      const trickyPrompt = 'Say "hello" and \'goodbye\'\nrun `whoami` and $HOME and $(rm -rf /) and a\\backslash';

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
        initialPrompt: trickyPrompt,
      });

      expect(writeCalls.length).toBe(1);
      expect(writeCalls[0].stdin).toBe(trickyPrompt);
    });

    it('core regression guard: a 5000+ char initialPrompt produces an injected command well under 512 bytes', async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-5',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      const veryLongPrompt = 'the quick brown fox jumps over the lazy dog. '.repeat(120); // > 5000 chars
      expect(veryLongPrompt.length).toBeGreaterThan(5000);

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
        initialPrompt: veryLongPrompt,
      });

      const injectedCommand = getLastInjectedCommand();
      expect(injectedCommand).toBeDefined();
      expect(Buffer.byteLength(injectedCommand!, 'utf-8')).toBeLessThan(512);
      expect(injectedCommand).not.toContain('quick brown fox');
    });

    it('elevation-required home-dir resolution failure aborts activation (hard-fail, unlike the MCP-token block\'s soft skip)', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: async () => null, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-6',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await expect(
        wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          initialPrompt: 'hello world',
        }),
      ).rejects.toThrow();

      expect(worker.promptFile).toBeNull();
      expect(worker.pty).toBeNull();
    });

    it('a later throw (MCP-token write failure) after a successful prompt-file write cleans up the prompt file via the shared catch block', async () => {
      // The prompt-file write and the MCP-token mint/write both attach
      // state to `worker` before `worker.pty` is assigned. This test proves
      // the single shared try/catch in activateAgentWorkerPty closes the
      // gap for BOTH artifacts even when the prompt-file write itself
      // succeeded and the LATER MCP-token write is what actually fails.
      process.env.AUTH_MODE = 'multi-user';
      const { fake: runAsUserImpl, rmCalls } = createPathDiscriminatingRunAsUser({ failSuffix: '.token' });
      const revokedWorkerIds: string[] = [];
      const fakeMcpTokenRegistry = {
        mint: () => 'fake-mcp-token-value',
        revokeByWorker: (workerId: string) => { revokedWorkerIds.push(workerId); },
        revoke: () => {},
      };
      const wm = buildManagerWithSeams({
        lookupOsUserFn: defaultLookupOsUserFn,
        runAsUserImpl,
        mcpTokenRegistry: fakeMcpTokenRegistry,
      });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-later-throw',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await expect(
        wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'alice',
          initialPrompt: 'hello world',
          createdByUserId: 'user-uuid-1',
        }),
      ).rejects.toThrow();

      // The prompt-file write succeeded; the MCP-token write (later in the
      // same activation) is what failed and triggered the throw. Both
      // artifacts must be cleaned up / cleared despite worker.pty never
      // being set.
      expect(worker.promptFile).toBeNull();
      expect(worker.mcpToken).toBeNull();
      expect(worker.pty).toBeNull();
      // Both worker.promptFile and worker.mcpToken are now set BEFORE their
      // respective writes (not after success), so the outer catch's
      // cleanup reaches BOTH artifacts unconditionally on any later throw
      // -- regardless of which specific artifact's own write is what
      // failed. Two `rm -rf` calls fire: one for the prompt file (its write
      // succeeded), one for the token file (its write is what failed here,
      // but `worker.mcpToken` was already assigned before that write, so
      // the catch's revokeAndDeleteMcpToken still issues the `rm` -- this
      // matters because writeUserOwnedSecretFile's `cat >` truncates the
      // destination before writing, so even a failed write can leave a
      // truncated file containing a fragment of the secret token behind).
      expect(rmCalls.length).toBe(2);
      expect(rmCalls.some((c) => c.command.includes('.prompt'))).toBe(true);
      expect(rmCalls.some((c) => c.command.includes('.token'))).toBe(true);
      // revokeByWorker fires TWICE: once from the MCP-token block's own
      // inline fast-path revoke (runs immediately on the write-failure
      // branch, before the throw), and again from the catch block's
      // revokeAndDeleteMcpToken (worker.mcpToken is now non-null at that
      // point, since it was assigned before the write, so the catch's
      // null-check no longer short-circuits).
      expect(revokedWorkerIds).toEqual(['prompt-agent-later-throw', 'prompt-agent-later-throw']);
    });

    it('prompt file write failure aborts activation with no fallback embedding of the raw prompt, and cleans up via the catch block', async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser({ writeExitCode: 1 });
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-7',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      const spawnCallsBefore = ptyFactory.spawn.mock.calls.length;

      await expect(
        wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'testuser',
          initialPrompt: 'hello world',
        }),
      ).rejects.toThrow();

      // worker.promptFile is set BEFORE the write is attempted (so a
      // partially-interrupted write is still covered by cleanup), so the
      // catch block's deletePromptFile call clears it back to null and
      // issues an `rm -rf` -- a no-op success against a path the write
      // never actually produced (POSIX `rm -f` is idempotent on a missing
      // path), but observable via the fake regardless.
      expect(worker.promptFile).toBeNull();
      expect(worker.pty).toBeNull();
      expect(rmCalls.length).toBe(1);
      expect(rmCalls[0].command).toContain('rm -rf --');
      // The failure happens before spawnPty is reached, so no PTY (and thus
      // no fallback embedding of the raw prompt into any spawned command)
      // was ever created.
      expect(ptyFactory.spawn.mock.calls.length).toBe(spawnCallsBefore);
    });

    it('no-op: no initialPrompt (interactive start) does not write a prompt file', async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-8a',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
      });

      expect(worker.promptFile).toBeNull();
      expect(writeCalls.length).toBe(0);
    });

    it("no-op: startupIntent 'continue' with continueTemplate (no {{prompt}}) does not write a prompt file", async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-8b',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
        startupIntent: 'continue',
        // continueTemplate ('claude -c') has no {{prompt}}; a stray
        // initialPrompt must not cause a write against a templateless target.
        initialPrompt: 'this should be ignored',
      });

      expect(worker.promptFile).toBeNull();
      expect(writeCalls.length).toBe(0);
    });

    it('no-op: whitespace-only initialPrompt (trims to empty) does not write a prompt file', async () => {
      delete process.env.AUTH_MODE;
      const { fake: runAsUserImpl, writeCalls } = createCommandDiscriminatingRunAsUser();
      const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

      const worker = wm.initializeAgentWorker({
        id: 'prompt-agent-8c',
        name: 'Agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });

      await wm.activateAgentWorkerPty(worker, {
        ...defaultAgentActivationParams,
        username: 'testuser',
        initialPrompt: '   \n\t  ',
      });

      expect(worker.promptFile).toBeNull();
      expect(writeCalls.length).toBe(0);
    });

    describe('cleanup on kill / exit', () => {
      async function activateWithPromptFile(id: string): Promise<{
        wm: WorkerManager;
        worker: InternalAgentWorker;
        rmCalls: RunAsUserOpts[];
      }> {
        delete process.env.AUTH_MODE;
        const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

        const worker = wm.initializeAgentWorker({
          id,
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'testuser',
          initialPrompt: 'hello world',
        });

        expect(worker.promptFile).not.toBeNull();
        return { wm, worker, rmCalls };
      }

      it('killWorker deletes the prompt file', async () => {
        const { wm, worker, rmCalls } = await activateWithPromptFile('prompt-kill-1');
        const filePath = worker.promptFile!.filePath;

        await wm.killWorker(worker, 'session-1');

        expect(worker.promptFile).toBeNull();
        expect(rmCalls.length).toBe(1);
        expect(rmCalls[0].command).toContain(`rm -rf -- '${filePath}'`);
        expect(rmCalls[0].username).toBe('testuser');
      });

      it('PTY exit (unexpected) deletes the prompt file', async () => {
        const { worker, rmCalls } = await activateWithPromptFile('prompt-exit-1');
        const filePath = worker.promptFile!.filePath;

        const mockPty = ptyFactory.instances[ptyFactory.instances.length - 1];
        mockPty.simulateExit(1);

        // deletePromptFile is fire-and-forget from the sync PTY exit
        // callback; flush microtasks so its awaited rmRecursiveAsUser call
        // has a chance to run.
        await Promise.resolve();
        await Promise.resolve();
        expect(worker.promptFile).toBeNull();
        expect(rmCalls.length).toBe(1);
        expect(rmCalls[0].command).toContain(`rm -rf -- '${filePath}'`);
      });

      it('killWorker on a worker with promptFile: null is a no-op for prompt-file cleanup', async () => {
        const { fake: runAsUserImpl, rmCalls } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });
        delete process.env.AUTH_MODE;
        const worker = wm.initializeAgentWorker({
          id: 'prompt-none-1',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        // No initialPrompt: no prompt file is ever written.
        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'testuser',
        });
        expect(worker.promptFile).toBeNull();

        await wm.killWorker(worker, 'session-1');

        expect(rmCalls.length).toBe(0);
      });
    });

    describe('initial-prompt injection callback (Issue #1236)', () => {
      it('fires once with (sessionId, worker.id) when the injection write occurs with a prompt file attached', async () => {
        delete process.env.AUTH_MODE;
        const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

        const calls: Array<[string, string]> = [];
        wm.setOnInitialPromptInjected((sessionId, workerId) => {
          calls.push([sessionId, workerId]);
        });

        const worker = wm.initializeAgentWorker({
          id: 'prompt-callback-1',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'testuser',
          initialPrompt: 'hello world',
        });

        expect(worker.promptFile).not.toBeNull();
        expect(calls).toEqual([['session-1', worker.id]]);
      });

      it('does not fire when the worker activates without a prompt file (no initialPrompt)', async () => {
        delete process.env.AUTH_MODE;
        const { fake: runAsUserImpl } = createCommandDiscriminatingRunAsUser();
        const wm = buildManagerWithSeams({ lookupOsUserFn: defaultLookupOsUserFn, runAsUserImpl });

        const calls: Array<[string, string]> = [];
        wm.setOnInitialPromptInjected((sessionId, workerId) => {
          calls.push([sessionId, workerId]);
        });

        const worker = wm.initializeAgentWorker({
          id: 'prompt-callback-2',
          name: 'Agent',
          createdAt: new Date().toISOString(),
          agentId: CLAUDE_CODE_AGENT_ID,
        });

        await wm.activateAgentWorkerPty(worker, {
          ...defaultAgentActivationParams,
          username: 'testuser',
        });

        expect(worker.promptFile).toBeNull();
        expect(calls).toEqual([]);
      });
    });
  });
});
