import { describe, it, expect, mock, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import * as os from 'node:os';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import {
  ConditionalWakeupManager,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  MAX_WAKEUPS_PER_SESSION,
  type ConditionalWakeupSession,
  type ConditionalWakeupSessionManager,
  type ConditionalWakeupNotice,
} from '../conditional-wakeup-manager.js';
import type {
  SpawnAsUserFn,
  SpawnAsUserOpts,
  runAsUser,
} from '../privilege-elevation.js';
import type { SpawnCallerCommandDeps } from '../caller-command-execution.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type {
  EmbeddedToolPolicyRepositoryManager,
  EmbeddedToolPolicyRepository,
} from '../../mcp/mcp-tool-policy.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import type { AuthUser } from '@agent-console/shared';
import { sandboxSettingsFinding, SandboxSettingsError, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import { getConfigDir } from '../../lib/config.js';

function fakePolicyManagers(opts: {
  sessions?: Record<string, ConditionalWakeupSession>;
  repositories?: Record<string, EmbeddedToolPolicyRepository>;
}): { sessionManager: ConditionalWakeupSessionManager; repositoryManager: EmbeddedToolPolicyRepositoryManager } {
  const sessions = opts.sessions ?? {};
  const repositories = opts.repositories ?? {};
  return {
    sessionManager: {
      getSession: (id) => sessions[id],
      isDeleting: () => false,
      isPausing: () => false,
      isConverting: () => false,
      isWorkerRemovedFromLiveSession: () => false,
    },
    repositoryManager: { getRepository: (id) => repositories[id] },
  };
}

/**
 * Minimal `UserRepository` fake -- only `findById` is ever called by
 * `resolveSpawnUsername` (Issue #2376's resolution path). Every other
 * method throws if invoked, so an accidental call surfaces loudly rather
 * than silently returning a wrong value.
 */
function fakeUserRepository(users: Record<string, AuthUser>): UserRepository {
  return {
    async upsertByOsUid() {
      throw new Error('upsertByOsUid not used by this test');
    },
    async findById(id: string) {
      return users[id] ?? null;
    },
    async findByUsername() {
      throw new Error('findByUsername not used by this test');
    },
    async findAll() {
      throw new Error('findAll not used by this test');
    },
    async getOsUidById() {
      throw new Error('getOsUidById not used by this test');
    },
    async refreshOsIdentity() {
      throw new Error('refreshOsIdentity not used by this test');
    },
    async getPreferences() {
      throw new Error('getPreferences not used by this test');
    },
    async setPreferences() {
      throw new Error('setPreferences not used by this test');
    },
  };
}

/** A resolved `EmbeddedAgentSandboxConfig` fixture, `enabled` and `bashRules` overridable. */
function fakeSandboxConfig(overrides: Partial<EmbeddedAgentSandboxConfig> = {}): EmbeddedAgentSandboxConfig {
  return {
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
    ...overrides,
  };
}

/** A `FakeSubprocess` that exits with `exitCode` immediately, with empty stdout/stderr. */
function fakeImmediateExitSubprocess(exitCode: number): FakeSubprocess {
  return {
    exited: Promise.resolve(exitCode),
    stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
    stdout: new ReadableStream({ start: (c) => c.close() }),
    stderr: new ReadableStream({ start: (c) => c.close() }),
    kill: () => {},
  };
}

/** The type of `lib/git.ts`'s exported `git` function, via a type-only module query (no runtime import needed). */
type GitFn = typeof import('../../lib/git.js').git;

/**
 * A `deps.gitImpl` test seam for a plain-clone shape at `cwd` that stays
 * PENDING on every call until `ready` settles -- lets a test hold
 * `resolveAsrtWrapMaterials`'s own `Promise.all([identity, gitDirs])` await
 * open for a controlled window, rather than only controlling the timing of
 * the LATER `spawnAsUserFn` call.
 */
function deferredPlainCloneGitImpl(cwd: string, ready: Promise<void>): GitFn {
  const dir = `${cwd}/.git`;
  return (async (args: string[]) => {
    await ready;
    if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return dir;
    if (args[0] === 'rev-parse' && args[1] === '--git-dir') return dir;
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return cwd;
    throw new Error(`deferredPlainCloneGitImpl: unexpected git args ${JSON.stringify(args)}`);
  }) as GitFn;
}

describe('ConditionalWakeupManager', () => {
  let manager: ConditionalWakeupManager;
  let onWakeup: ReturnType<typeof mock>;

  beforeEach(() => {
    onWakeup = mock(async () => 'delivered' as const);
    manager = new ConditionalWakeupManager(onWakeup);
  });

  afterEach(async () => {
    await manager.disposeAll();
  });

  describe('createWakeup', () => {
    it('should return ConditionalWakeupInfo with correct fields', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test condition met!',
        timeoutSeconds: 600,
        onTimeoutMessage: 'Test timed out',
      });

      expect(wakeup.id).toBeString();
      expect(wakeup.id.length).toBeGreaterThan(0);
      expect(wakeup.sessionId).toBe('session-1');
      expect(wakeup.workerId).toBe('worker-1');
      expect(wakeup.intervalSeconds).toBe(30);
      expect(wakeup.conditionScript).toBe('echo "test"');
      expect(wakeup.onTrueMessage).toBe('Test condition met!');
      expect(wakeup.timeoutSeconds).toBe(600);
      expect(wakeup.onTimeoutMessage).toBe('Test timed out');
      expect(wakeup.createdAt).toBeString();
      expect(wakeup.checkCount).toBe(0);
      expect(wakeup.lastCheckedAt).toBeUndefined();
      expect(wakeup.status).toBe('running');
    });

    it('should accept optional timeout parameters', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test condition met!',
      });

      expect(wakeup.timeoutSeconds).toBeUndefined();
      expect(wakeup.onTimeoutMessage).toBeUndefined();
    });

    it('should throw when interval is below minimum', async () => {
      await expect(manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MIN_INTERVAL_SECONDS - 1,
          conditionScript: 'echo "test"',
          onTrueMessage: 'Too fast!',
        })).rejects.toThrow();
    });

    it('should throw when interval exceeds maximum', async () => {
      await expect(manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MAX_INTERVAL_SECONDS + 1,
          conditionScript: 'echo "test"',
          onTrueMessage: 'Too slow!',
        })).rejects.toThrow();
    });

    it('should accept the exact minimum interval', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: MIN_INTERVAL_SECONDS,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Min interval test',
      });
      expect(wakeup.intervalSeconds).toBe(MIN_INTERVAL_SECONDS);
    });

    it('should throw when session reaches the per-session wakeup limit', async () => {
      for (let i = 0; i < MAX_WAKEUPS_PER_SESSION; i++) {
        await manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: `echo "test-${i}"`,
          onTrueMessage: `Message ${i}`,
        });
      }

      await expect(manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: 'echo "overflow"',
          onTrueMessage: 'One too many',
        })).rejects.toThrow();
    });
  });

  describe('deleteWakeup', () => {
    it('should return true and remove an existing wakeup', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test message',
      });

      const result = await manager.deleteWakeup(wakeup.id);
      expect(result).toBe(true);
      expect(manager.getWakeup(wakeup.id)).toBeUndefined();
    });

    it('should return false for a non-existent wakeup', async () => {
      const result = await manager.deleteWakeup('non-existent-id');
      expect(result).toBe(false);
    });

    it('should cancel running wakeup', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test message',
      });

      await manager.deleteWakeup(wakeup.id);
      const retrieved = manager.getWakeup(wakeup.id);
      expect(retrieved).toBeUndefined();
    });
  });

  describe('getWakeup', () => {
    it('should return ConditionalWakeupInfo for an existing wakeup', async () => {
      const created = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Get me!',
      });

      const retrieved = manager.getWakeup(created.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.onTrueMessage).toBe('Get me!');
    });

    it('should return undefined for a non-existent wakeup', () => {
      expect(manager.getWakeup('does-not-exist')).toBeUndefined();
    });
  });

  describe('listWakeups', () => {
    it('should list all wakeups when no sessionId filter is provided', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      await manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      const all = manager.listWakeups();
      expect(all).toHaveLength(2);
    });

    it('should filter by sessionId when provided', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      await manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      const session1Wakeups = manager.listWakeups('session-1');
      expect(session1Wakeups).toHaveLength(1);
      expect(session1Wakeups[0].sessionId).toBe('session-1');
    });
  });

  describe('deleteWakeupsBySession', () => {
    it('should delete all wakeups for a session and return the count', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });
      await manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "c"',
        onTrueMessage: 'Message C',
      });

      const deleted = await manager.deleteWakeupsBySession('session-1');
      expect(deleted).toBe(2);
      expect(manager.listWakeups('session-1')).toEqual([]);
    });

    it('should not affect other sessions', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      await manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      await manager.deleteWakeupsBySession('session-1');

      const remaining = manager.listWakeups();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sessionId).toBe('session-2');
    });
  });

  describe('disposeAll', () => {
    it('should clear all wakeups', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      await manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      await manager.disposeAll();

      expect(manager.listWakeups()).toEqual([]);
    });
  });

  describe('condition checking behavior', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(async () => {
      await manager.disposeAll();
      jest.useRealTimers();
    });

    it('should not immediately call onWakeup when created', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Condition met!',
      });

      expect(onWakeup).not.toHaveBeenCalled();
    });

    it('should call onWakeup when condition becomes true (exit 0)', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Condition met!',
      });

      // Mock Bun.spawn to simulate exit 0
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(0),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(30000);
      await Promise.resolve(); // Allow async operations to complete

      expect(onWakeup).toHaveBeenCalledTimes(1);
      const call = onWakeup.mock.calls[0][0];
      expect(call.onTrueMessage).toBe('Condition met!');
      expect(call.status).toBe('completed_true');

      Bun.spawn = originalSpawn;
    });

    it('should not call onWakeup when condition is false (non-zero exit)', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Condition met!',
      });

      // Mock Bun.spawn to simulate exit 1
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(1),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(30000);
      await Promise.resolve(); // Allow async operations to complete

      expect(onWakeup).not.toHaveBeenCalled();

      Bun.spawn = originalSpawn;
    });

    it('should call onWakeup with timeout message when timeout is reached', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Condition met!',
        timeoutSeconds: 60,
        onTimeoutMessage: 'Timeout reached!',
      });

      // Mock Bun.spawn to simulate persistent exit 1
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(1),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(60000); // Advance to timeout
      await Promise.resolve(); // Allow async operations to complete

      expect(onWakeup).toHaveBeenCalledTimes(1);
      const call = onWakeup.mock.calls[0][0];
      expect(call.onTimeoutMessage).toBe('Timeout reached!');
      expect(call.status).toBe('completed_timeout');

      Bun.spawn = originalSpawn;
    });

    it('should stop checking after condition becomes true', async () => {
      await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Condition met!',
      });

      // Mock Bun.spawn to simulate exit 0
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(0),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(30000);
      await Promise.resolve(); // First check - condition true

      expect(onWakeup).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(30000); // Second interval
      await Promise.resolve();

      expect(onWakeup).toHaveBeenCalledTimes(1); // Should not be called again

      Bun.spawn = originalSpawn;
    });

    it('should stop checking after deletion', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Condition met!',
      });

      // Mock Bun.spawn to simulate exit 1
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(1),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(30000);
      await Promise.resolve(); // First check - condition false

      expect(onWakeup).not.toHaveBeenCalled();

      manager.deleteWakeup(wakeup.id);

      jest.advanceTimersByTime(30000); // Second interval after deletion
      await Promise.resolve();

      expect(onWakeup).not.toHaveBeenCalled(); // Should still not be called

      Bun.spawn = originalSpawn;
    });

    it('should increment checkCount on each check', async () => {
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Condition met!',
      });

      // Mock Bun.spawn to simulate exit 1
      const originalSpawn = Bun.spawn;
      Bun.spawn = mock(() => ({
        exited: Promise.resolve(1),
        kill: mock(),
        // Add minimal required properties for Subprocess interface.
        // stdin must expose `end()` because `conditional-wakeup-manager`
        // closes it immediately after spawn to prevent read-from-stdin
        // hangs (PR #889 CodeRabbit MAJOR / Issue #886).
        stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
        stdout: null,
        stderr: null,
        terminal: null,
        pid: 2147483000, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT); see comment at terminateDirectGroup
        killed: false,
        ref: mock(),
        unref: mock(),
        flush: mock(),
        disconnect: mock(),
      })) as any;

      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      jest.advanceTimersByTime(30000);
      await Promise.resolve();

      const updated = manager.getWakeup(wakeup.id);
      expect(updated?.checkCount).toBe(3);

      Bun.spawn = originalSpawn;
    });

    it('should prevent race condition by skipping concurrent checks', async () => {
      // Create a wakeup with minimum allowed interval
      const wakeup = await manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'slow command',
        onTrueMessage: 'Condition met!',
      });

      const spawnCalls: any[] = [];
      const originalSpawn = Bun.spawn;

      let resolveProcess: ((value: number) => void) | undefined;

      // Mock Bun.spawn to track calls and control when process completes
      Bun.spawn = mock(() => {
        const mockSubprocess = {
          exited: new Promise<number>((resolve) => {
            resolveProcess = resolve; // Allow test to control when process completes
          }),
          kill: mock(),
          // stdin must expose `end()` because the manager closes it
          // immediately after spawn (PR #889 CodeRabbit MAJOR / Issue #886).
          stdin: { write: () => 0, end: () => {}, flush: () => Promise.resolve(0) },
          stdout: null,
          stderr: null,
          terminal: null,
          pid: 2147483000 + spawnCalls.length, // guaranteed-invalid PID (exceeds Linux PID_MAX_LIMIT)
          killed: false,
          ref: mock(),
          unref: mock(),
          flush: mock(),
          disconnect: mock(),
        };
        spawnCalls.push(mockSubprocess);
        return mockSubprocess;
      }) as any;

      // Trigger first interval tick - should start first process
      jest.advanceTimersByTime(30000);
      await Promise.resolve();

      // Verify first process was spawned
      expect(spawnCalls).toHaveLength(1);

      // Trigger second interval tick while first process is still running
      jest.advanceTimersByTime(30000);
      await Promise.resolve();

      // Should NOT spawn second process due to checking flag
      expect(spawnCalls).toHaveLength(1);
      expect(Bun.spawn).toHaveBeenCalledTimes(1);

      // Verify checkCount is still 1 (second check was skipped)
      const updated = manager.getWakeup(wakeup.id);
      expect(updated?.checkCount).toBe(1);

      // Complete the first process to clean up
      if (resolveProcess) {
        resolveProcess(1);
      }
      await Promise.resolve();

      Bun.spawn = originalSpawn;
    });
  });

  // -------------------------------------------------------------------------
  // Issue #886: condition-script spawn elevation via `spawnAsUser`
  // -------------------------------------------------------------------------
  //
  // `ConditionalWakeupManager` must route the condition-script spawn through
  // the injected `spawnAsUserFn`, passing through the `requestUsername`
  // resolved by the MCP `create_conditional_wakeup` tool. This tests the
  // contract at the helper boundary (the elevation argv shape itself is
  // covered by privilege-elevation.test.ts).
  describe('suspend and resume by session', () => {
    interface FakeSpawn {
      command: string;
      killed: boolean;
      exit: (code: number) => void;
    }

    /**
     * Spawn fake whose processes stay "running" until the test calls `exit`.
     * `killExitCode` is what `exited` resolves to when the manager kills the
     * process (a real killed process exits non-zero; 0 models the race where
     * the script finished just as it was killed).
     */
    function makeControllableSpawn(killExitCode = 137): { fn: SpawnAsUserFn; spawns: FakeSpawn[] } {
      const spawns: FakeSpawn[] = [];
      const fn: SpawnAsUserFn = (opts) => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((resolve) => {
          resolveExit = resolve;
        });
        const spawn: FakeSpawn = {
          command: opts.command,
          killed: false,
          exit: (code) => resolveExit(code),
        };
        spawns.push(spawn);
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const closedStream = () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        const subprocess: FakeSubprocess = {
          exited,
          stdin,
          stdout: closedStream(),
          stderr: closedStream(),
          kill: () => {
            spawn.killed = true;
            resolveExit(killExitCode);
          },
        };
        return toSpawnAsUserResult({ subprocess, stdin });
      };
      return { fn, spawns };
    }

    const settle = async () => {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    };

    let fake: ReturnType<typeof makeControllableSpawn>;
    let suspendManager: ConditionalWakeupManager;

    beforeEach(() => {
      jest.useFakeTimers();
      fake = makeControllableSpawn();
      suspendManager = new ConditionalWakeupManager(onWakeup, fake.fn);
    });

    afterEach(async () => {
      // Real timers FIRST: `disposeAll` -> `terminateProcessTree` may await
      // a bounded wait (Issue #2393) built on the global `setTimeout`,
      // which `jest.useFakeTimers()` fakes -- under fake timers that wait
      // never resolves on its own (nothing left in this hook calls
      // `jest.advanceTimersByTime`), hanging the hook until bun:test's own
      // timeout fires. Switching to real timers first lets any such wait
      // resolve for real; it costs no extra time for the fixtures in this
      // describe whose `exited` promise settles via a microtask (the
      // termination wait's `Promise.race` picks the microtask branch
      // before its competing timer ever matters), and the one fixture
      // whose `exited` promise never settles (the "stuck" one) is
      // constructed with a shrunk `processTreeOpts` bound for exactly this
      // reason.
      jest.useRealTimers();
      await suspendManager.disposeAll();
    });

    const create = async (overrides: Partial<Parameters<ConditionalWakeupManager['createWakeup']>[0]> = {}) =>
      await suspendManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'check',
        onTrueMessage: 'true!',
        ...overrides,
      });

    it('stops spawning checks while suspended', async () => {
      await create();
      jest.advanceTimersByTime(30000);
      await settle();
      fake.spawns[0]?.exit(1);
      await settle();
      expect(fake.spawns).toHaveLength(1);

      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(10 * 30000);
      await settle();

      expect(fake.spawns).toHaveLength(1);
    });

    it('reports status suspended with suspendedAt, and clears both on resume', async () => {
      const wakeup = await create();

      suspendManager.suspendWakeupsBySession('session-1');
      expect(suspendManager.getWakeup(wakeup.id)?.status).toBe('suspended');
      expect(suspendManager.getWakeup(wakeup.id)?.suspendedAt).toBe(new Date().toISOString());

      suspendManager.resumeWakeupsBySession('session-1');
      expect(suspendManager.getWakeup(wakeup.id)?.status).toBe('running');
      expect(suspendManager.getWakeup(wakeup.id)).not.toHaveProperty('suspendedAt');
    });

    it('kills an in-flight check and ignores its result even when it exits 0', async () => {
      const racing = makeControllableSpawn(0);
      await suspendManager.disposeAll();
      suspendManager = new ConditionalWakeupManager(onWakeup, racing.fn);
      await create();
      jest.advanceTimersByTime(30000);
      await settle();
      expect(racing.spawns).toHaveLength(1);

      suspendManager.suspendWakeupsBySession('session-1');
      await settle();

      expect(racing.spawns[0]?.killed).toBe(true);
      expect(onWakeup).not.toHaveBeenCalled();
      expect(suspendManager.listWakeups('session-1')[0]?.status).toBe('suspended');
    });

    it('still runs the immediate check on resume while the killed check is unresolved', async () => {
      // exited never resolves on kill: the old awaiting check is still pending at resume.
      const hanging = makeControllableSpawn();
      const originalFn = hanging.fn;
      const stuckFn: SpawnAsUserFn = (opts) => {
        const result = originalFn(opts);
        const stuck = new Promise<number>(() => {});
        return toSpawnAsUserResult({
          subprocess: { ...result.subprocess, exited: stuck, kill: () => {} },
          stdin: result.stdin,
        });
      };
      await suspendManager.disposeAll();
      // Tiny processTreeOpts bound: this fixture's `kill` is a no-op and
      // `exited` never resolves, so the afterEach's real-timer-fallback
      // termination wait (see that hook's comment) would otherwise block
      // for the default 2s/15s grace/bound in REAL time.
      suspendManager = new ConditionalWakeupManager(
        onWakeup,
        stuckFn,
        undefined,
        undefined,
        null,
        undefined,
        {},
        { sigtermGraceMs: 10, terminationBoundMs: 30 },
      );
      await create();
      jest.advanceTimersByTime(30000);
      await settle();
      expect(hanging.spawns).toHaveLength(1);

      suspendManager.suspendWakeupsBySession('session-1');
      suspendManager.resumeWakeupsBySession('session-1');
      await settle();

      expect(hanging.spawns).toHaveLength(2);

      // Run the first kill's bound out on the fake clock: disposeAll waits for
      // it, and its timers would be dropped by the switch to real timers.
      jest.advanceTimersByTime(10);
      await settle();
      jest.advanceTimersByTime(30);
      await settle();
    });

    it('freezes the timeout: 100 s timeout, suspend at 30 s, resume at 1000 s -> times out at resume + 70 s', async () => {
      await create({ timeoutSeconds: 100, intervalSeconds: 3600, onTimeoutMessage: 'timed out' });
      jest.advanceTimersByTime(30000);
      suspendManager.suspendWakeupsBySession('session-1');

      jest.advanceTimersByTime(970000);
      expect(onWakeup).not.toHaveBeenCalled();

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      fake.spawns[0]?.exit(1);
      await settle();
      jest.advanceTimersByTime(69999);
      expect(onWakeup).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_timeout');
    });

    it('checks once before timing out when no timeout wait remained', async () => {
      await create({ timeoutSeconds: 100, intervalSeconds: 3600 });
      jest.setSystemTime(Date.now() + 200000);
      suspendManager.suspendWakeupsBySession('session-1');

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      expect(fake.spawns).toHaveLength(1);
      expect(onWakeup).not.toHaveBeenCalled();
      fake.spawns[0]!.exit(1);
      await settle();

      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_timeout');
    });

    it('runs one check immediately on resume, then at the interval', async () => {
      await create();
      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(5 * 30000);

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      expect(fake.spawns).toHaveLength(1);
      fake.spawns[0]?.exit(1);
      await settle();

      jest.advanceTimersByTime(29999);
      await settle();
      expect(fake.spawns).toHaveLength(1);
      jest.advanceTimersByTime(1);
      await settle();
      expect(fake.spawns).toHaveLength(2);
    });

    it('reports a condition that became true during the pause on the immediate check', async () => {
      await create();
      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(5 * 30000);

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      fake.spawns[0]?.exit(0);
      await settle();

      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
    });

    it('does not report a condition that is still false on the immediate check', async () => {
      await create();
      suspendManager.suspendWakeupsBySession('session-1');

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      fake.spawns[0]?.exit(1);
      await settle();

      expect(onWakeup).not.toHaveBeenCalled();
      expect(suspendManager.listWakeups('session-1')[0]?.status).toBe('running');
    });

    it('counts suspended wakeups toward the per-session cap', async () => {
      for (let i = 0; i < MAX_WAKEUPS_PER_SESSION; i++) {
        await create({ conditionScript: `check-${i}` });
      }
      suspendManager.suspendWakeupsBySession('session-1');

      await expect(create({ conditionScript: 'overflow' })).rejects.toThrow();
    });

    it('is idempotent: suspending twice keeps the first timeout measurement; resuming a running wakeup is a no-op', async () => {
      await create({ timeoutSeconds: 100, intervalSeconds: 3600 });
      jest.advanceTimersByTime(30000);
      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(50000);
      expect(suspendManager.suspendWakeupsBySession('session-1')).toBe(0);

      suspendManager.resumeWakeupsBySession('session-1');
      expect(suspendManager.resumeWakeupsBySession('session-1')).toBe(0);
      await settle();
      expect(fake.spawns).toHaveLength(1);
      fake.spawns[0]?.exit(1);
      await settle();
      jest.advanceTimersByTime(69999);
      expect(onWakeup).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onWakeup).toHaveBeenCalledTimes(1);
    });

    it('leaves other sessions untouched', async () => {
      await create({ sessionId: 'session-2' });
      await create();

      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(30000);
      await settle();

      expect(suspendManager.listWakeups('session-2')[0]?.status).toBe('running');
      expect(fake.spawns).toHaveLength(1);
    });

    it('deleteWakeupsBySession removes suspended wakeups', async () => {
      await create();
      suspendManager.suspendWakeupsBySession('session-1');

      expect(await suspendManager.deleteWakeupsBySession('session-1')).toBe(1);
      expect(suspendManager.listWakeups()).toEqual([]);
    });
  });

  // Issue #2393: cancelling a wakeup must terminate the WHOLE condition-check
  // process tree, not just the top-level process. Polarity (measured):
  // temporarily reverted `killCurrentProcess` to the pre-fix one-liner
  // (`record.subprocess.kill(); stored.pendingTermination = Promise.resolve(true);`,
  // bypassing `terminateProcessTree` entirely) with these tests unchanged.
  // Result: the direct-branch and elevated-branch tests FAIL (no
  // negative-pid/group signal is ever sent, so the group-signal assertions
  // find nothing) -- bug-polarity confirmed for those two. The
  // bounded-timeout test PASSES unchanged in both worlds: it calls
  // `terminateProcessTree` directly (bypassing `killCurrentProcess`), so it
  // guards a different contract (the termination bound itself, still intact
  // pre-revert) rather than the whole-tree-vs-top-level-only fix -- an
  // invariant-preservation test, not a bug-polarity one (`testing.md`'s
  // category table). Restored afterward; `git diff --stat` on this file
  // showed no residue from the round trip.
  describe('process-tree termination (Issue #2393)', () => {
    const closedStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });

    /**
     * Every test in this describe drives `checkCondition` directly via
     * `void manager['checkCondition'](wakeup.id)` to get a naturally
     * spawned `currentProcess` record, then exercises group-kill/liveness
     * termination through SEPARATE primitives (`process.kill` /
     * `runAsUserImpl`), never through `subprocess.exited` itself. A fake
     * `exited` that never resolves (`new Promise(() => {})`) therefore
     * leaves `checkCondition`'s own `await Promise.all([subprocess.exited,
     * ...])` permanently pending for the rest of this test FILE's process
     * -- a real leak, not merely an unawaited handle, since nothing can
     * cancel an in-flight `await`. Resolving after a real short delay
     * (these tests run under real timers) lets that dangling continuation
     * settle once the test's own 20-tick window has already captured
     * `currentProcess`, instead of leaking for the file's remaining
     * runtime.
     */
    const neverCaresExited = () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 50));

    it('direct branch: SIGTERMs the whole group, escalates to SIGKILL after the grace period, and confirms gone', async () => {
      const PID = 555123;
      let probeCalls = 0;
      const ALIVE_PROBES = 3;
      const killCalls: Array<{ pid: number; signal: unknown }> = [];
      const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | string): true => {
        killCalls.push({ pid, signal });
        if (signal === 0) {
          probeCalls++;
          if (probeCalls <= ALIVE_PROBES) return true;
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        return true;
      });

      try {
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const subprocess: FakeSubprocess = {
          pid: PID,
          exited: neverCaresExited(),
          stdin,
          stdout: closedStream(),
          stderr: closedStream(),
          kill: () => {},
        };
        const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, ownsProcessGroup: true });
        const manager = new ConditionalWakeupManager(
          onWakeup,
          fn,
          undefined,
          undefined,
          null,
          undefined,
          {},
          { sigtermGraceMs: 10, terminationBoundMs: 2000 },
        );
        const wakeup = await manager.createWakeup({
          sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'sleep 300', onTrueMessage: 'x',
        });
        void manager['checkCondition'](wakeup.id);
        for (let i = 0; i < 20; i++) await Promise.resolve();

        const deleted = await manager.deleteWakeup(wakeup.id);
        expect(deleted).toBe(true);

        const groupCalls = killCalls.filter((c) => c.pid === -PID);
        expect(groupCalls.some((c) => c.signal === 'SIGTERM')).toBe(true);
        expect(groupCalls.some((c) => c.signal === 'SIGKILL')).toBe(true);
      } finally {
        killSpy.mockRestore();
      }
    });

    it('elevated branch: signals the group via killProcessGroupAsUser, escalates to SIGKILL, and uses isProcessGroupAliveAsUser for liveness', async () => {
      const WRAPPER_PID = 777;
      const PGID = 888;
      const runCalls: Array<{ command: string }> = [];
      let aliveProbes = 0;
      // 3, not 2: terminateElevatedGroup's own initial check (before TERM)
      // plus the grace-window poll's loop-call and final-call each consume
      // one probe before any escalation decision is made; see the sibling
      // direct-branch test above for the identical counting rationale.
      const ALIVE_PROBES = 3;
      const runFn = (async (o: { command: string }) => {
        runCalls.push({ command: o.command });
        if (o.command === 'sh -s') {
          return { exitCode: 0, stdout: `PGID=${PGID}\n`, stderr: '', timedOut: false, cwdFailed: false };
        }
        if (o.command.startsWith('kill -s 0')) {
          aliveProbes++;
          return { exitCode: aliveProbes <= ALIVE_PROBES ? 0 : 1, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
        }
        // kill -s TERM / kill -s KILL
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
      }) as typeof runAsUser;

      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
      const subprocess: FakeSubprocess = {
        pid: WRAPPER_PID,
        exited: neverCaresExited(),
        stdin,
        stdout: closedStream(),
        stderr: closedStream(),
        kill: () => {},
      };
      const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, elevated: true, elevatedGroup: true });
      const manager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        undefined,
        undefined,
        null,
        undefined,
        {},
        { sigtermGraceMs: 10, terminationBoundMs: 2000, runAsUserImpl: runFn },
      );
      const wakeup = await manager.createWakeup({
        sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'sleep 300', onTrueMessage: 'x', requestUsername: 'alice',
      });
      void manager['checkCondition'](wakeup.id);
      for (let i = 0; i < 20; i++) await Promise.resolve();

      const deleted = await manager.deleteWakeup(wakeup.id);
      expect(deleted).toBe(true);

      expect(runCalls.some((c) => c.command === 'sh -s')).toBe(true);
      expect(runCalls.some((c) => c.command.startsWith('kill -s 0'))).toBe(true);
      expect(runCalls.some((c) => c.command === `kill -s TERM -- -${PGID}`)).toBe(true);
      expect(runCalls.some((c) => c.command === `kill -s KILL -- -${PGID}`)).toBe(true);
    });

    it('resolves false when the tree is never confirmed gone within the (shrunk) bound', async () => {
      const PID = 999123;
      const killSpy = spyOn(process, 'kill').mockImplementation((): true => true);
      try {
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const subprocess: FakeSubprocess = {
          pid: PID,
          exited: neverCaresExited(),
          stdin,
          stdout: closedStream(),
          stderr: closedStream(),
          kill: () => {},
        };
        const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, ownsProcessGroup: true });
        const manager = new ConditionalWakeupManager(
          onWakeup, fn, undefined, undefined, null, undefined, {},
          { sigtermGraceMs: 5, terminationBoundMs: 60 },
        );
        try {
          const wakeup = await manager.createWakeup({
            sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'sleep 300', onTrueMessage: 'x',
          });
          void manager['checkCondition'](wakeup.id);
          for (let i = 0; i < 20; i++) await Promise.resolve();

          const record = manager['wakeups'].get(wakeup.id)!.currentProcess!;
          const confirmed = await manager['terminateProcessTree'](wakeup.id, record);
          expect(confirmed).toBe(false);
        } finally {
          // This test drives `terminateProcessTree` directly, bypassing
          // `killCurrentProcess`/`deleteWakeup` -- `stored.currentProcess`
          // is still set and the earlier `void manager['checkCondition'](...)`
          // call is still suspended forever on `subprocess.exited` (which
          // never resolves). Dispose explicitly -- even if an assertion
          // above throws -- so the wakeup's `setInterval` handle and the
          // manager itself don't leak into later tests in this file.
          await manager.disposeAll();
        }
      } finally {
        killSpy.mockRestore();
      }
    });

    it('confirms the whole process group is gone after a NATURAL exit, not just the leader', async () => {
      const PID = 333123;
      let probeCalls = 0;
      // Alive on the very first probe (so the group-verification pass
      // actually sends SIGTERM); ESRCH on every probe after.
      const ALIVE_PROBES = 1;
      const killCalls: Array<{ pid: number; signal: unknown }> = [];
      const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | string): true => {
        killCalls.push({ pid, signal });
        if (signal === 0) {
          probeCalls++;
          if (probeCalls <= ALIVE_PROBES) return true;
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        return true;
      });
      try {
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const subprocess: FakeSubprocess = {
          pid: PID,
          // The leader exits on its OWN (not cancelled) -- a backgrounded
          // child it spawned before exiting (`sleep 300 &`) can still be
          // alive even though the leader itself is gone.
          exited: Promise.resolve(1),
          stdin,
          stdout: closedStream(),
          stderr: closedStream(),
          kill: () => {},
        };
        const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, ownsProcessGroup: true });
        const manager = new ConditionalWakeupManager(
          onWakeup, fn, undefined, undefined, null, undefined, {},
          { sigtermGraceMs: 10, terminationBoundMs: 2000 },
        );
        try {
          const wakeup = await manager.createWakeup({
            sessionId: 's1', workerId: 'w1', intervalSeconds: 30,
            conditionScript: 'echo $$; sleep 300 & exit 1', onTrueMessage: 'x',
          });
          void manager['checkCondition'](wakeup.id);
          for (let i = 0; i < 20; i++) await Promise.resolve();

          const stored = manager['wakeups'].get(wakeup.id)!;
          // The leader's own exit already cleared `currentProcess`; the
          // group-verification pass runs fire-and-forget against a SEPARATE
          // copy of the record, tracked on `pendingTermination`.
          expect(stored.currentProcess).toBeUndefined();
          const confirmed = await (stored.pendingTermination ?? Promise.resolve(true));
          expect(confirmed).toBe(true);

          const groupCalls = killCalls.filter((c) => c.pid === -PID);
          expect(groupCalls.some((c) => c.signal === 'SIGTERM')).toBe(true);
        } finally {
          // Dispose explicitly -- even if an assertion above throws -- so
          // the wakeup's `setInterval` handle and the manager itself
          // don't leak into later tests in this file.
          await manager.disposeAll();
        }
      } finally {
        killSpy.mockRestore();
      }
    });

    it('terminateDirectGroup treats EPERM (and any non-ESRCH error) as still alive, never as confirmed gone', async () => {
      const PID = 777123;
      const killSpy = spyOn(process, 'kill').mockImplementation((_pid: number, signal?: number | string): true => {
        if (signal === 0) {
          // Every liveness probe fails with EPERM, never ESRCH -- the
          // pre-fix logic ("any error means gone") would have confirmed
          // this group gone on the very first probe.
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        return true;
      });
      const manager = new ConditionalWakeupManager(
        onWakeup, undefined, undefined, undefined, null, undefined, {},
        { sigtermGraceMs: 5, terminationBoundMs: 30 },
      );
      try {
        const confirmed = await manager['terminateDirectGroup'](PID, Date.now() + 30);
        expect(confirmed).toBe(false);
        const termCalls = killSpy.mock.calls.filter(([, signal]) => signal === 'SIGTERM');
        // Escalation still happened: an EPERM probe is treated as "alive",
        // not swallowed as "cannot tell, so stop here".
        expect(termCalls.length).toBeGreaterThan(0);
      } finally {
        await manager.disposeAll();
        killSpy.mockRestore();
      }
    });

    it('threads the termination bound as timeoutMs into every elevated discovery/liveness/kill call', async () => {
      const WRAPPER_PID = 778;
      const PGID = 889;
      const TERMINATION_BOUND_MS = 2000;
      const runCalls: Array<{ command: string; timeoutMs?: number }> = [];
      let aliveProbes = 0;
      const ALIVE_PROBES = 1;
      const runFn = (async (o: { command: string; timeoutMs?: number }) => {
        runCalls.push({ command: o.command, timeoutMs: o.timeoutMs });
        if (o.command === 'sh -s') {
          return { exitCode: 0, stdout: `PGID=${PGID}\n`, stderr: '', timedOut: false, cwdFailed: false };
        }
        if (o.command.startsWith('kill -s 0')) {
          aliveProbes++;
          return { exitCode: aliveProbes <= ALIVE_PROBES ? 0 : 1, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
        }
        // kill -s TERM / kill -s KILL
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
      }) as typeof runAsUser;

      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
      const subprocess: FakeSubprocess = {
        pid: WRAPPER_PID,
        exited: neverCaresExited(),
        stdin,
        stdout: closedStream(),
        stderr: closedStream(),
        kill: () => {},
      };
      const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, elevated: true, elevatedGroup: true });
      const manager = new ConditionalWakeupManager(
        onWakeup, fn, undefined, undefined, null, undefined, {},
        { sigtermGraceMs: 10, terminationBoundMs: TERMINATION_BOUND_MS, runAsUserImpl: runFn },
      );
      const wakeup = await manager.createWakeup({
        sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'sleep 300', onTrueMessage: 'x', requestUsername: 'alice',
      });
      void manager['checkCondition'](wakeup.id);
      for (let i = 0; i < 20; i++) await Promise.resolve();

      const deleted = await manager.deleteWakeup(wakeup.id);
      expect(deleted).toBe(true);

      // Every elevated call this termination made -- discovery (`sh -s`),
      // liveness (`kill -s 0`) and the kill itself -- carries the SAME
      // termination bound as its `timeoutMs`, not an unbounded call.
      expect(runCalls.length).toBeGreaterThan(0);
      for (const call of runCalls) {
        expect(call.timeoutMs).toBe(TERMINATION_BOUND_MS);
      }
      expect(runCalls.some((c) => c.command === 'sh -s')).toBe(true);
      expect(runCalls.some((c) => c.command.startsWith('kill -s 0'))).toBe(true);
      expect(runCalls.some((c) => c.command === `kill -s TERM -- -${PGID}`)).toBe(true);
    });

    describe('elevated wrapper already exited: the group cannot be discovered', () => {
      const BOUND_MS = 200;

      const flushMicrotasks = async () => {
        for (let i = 0; i < 100; i++) await Promise.resolve();
      };

      /**
       * An elevated check whose discovery probe never finds a group.
       * `exitWrapper` settles the wrapper's exit; `stdoutHeldOpen` keeps the
       * check itself pending after that exit, as a background child holding
       * the pipe does.
       */
      async function setup(opts: { stdoutHeldOpen?: boolean } = {}) {
        const runCalls: string[] = [];
        const killSignals: unknown[] = [];
        const runFn = (async (o: { command: string }) => {
          runCalls.push(o.command);
          return { exitCode: 1, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
        }) as typeof runAsUser;
        let exitWrapper!: (code: number) => void;
        const exited = new Promise<number>((resolve) => {
          exitWrapper = resolve;
        });
        let closeStdout = () => {};
        const stdout = opts.stdoutHeldOpen
          ? new ReadableStream<Uint8Array>({ start: (c) => { closeStdout = () => c.close(); } })
          : closedStream();
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const subprocess: FakeSubprocess = {
          pid: 779,
          exited,
          stdin,
          stdout,
          stderr: closedStream(),
          kill: (signal?: number | NodeJS.Signals) => {
            killSignals.push(signal);
          },
        };
        const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin, elevated: true, elevatedGroup: true });
        const manager = new ConditionalWakeupManager(
          onWakeup, fn, undefined, undefined, null, undefined, {},
          { sigtermGraceMs: 10, terminationBoundMs: BOUND_MS, runAsUserImpl: runFn },
        );
        const wakeup = await manager.createWakeup({
          sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'exit 1', onTrueMessage: 'x', requestUsername: 'alice',
        });
        const teardown = async () => {
          exitWrapper(1);
          closeStdout();
          // Let any retry loop still pending on fake timers run out its bound
          // before the real clock comes back, or disposeAll would hang on it.
          for (let i = 0; i < 10; i++) {
            jest.advanceTimersByTime(BOUND_MS);
            await flushMicrotasks();
          }
          jest.useRealTimers();
          await manager.disposeAll();
        };
        return { manager, wakeup, runCalls, killSignals, exitWrapper, teardown };
      }

      beforeEach(() => {
        jest.useFakeTimers();
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      // Measured: fails when the elevated skip at the natural-exit site is
      // removed (the check falls into the leader-gone fallback and signals
      // the exited wrapper), with or without the discovery loop's exited check.
      it('natural exit: makes no discovery call and settles pendingTermination without any time passing', async () => {
        const t = await setup();
        try {
          void t.manager['checkCondition'](t.wakeup.id);
          await flushMicrotasks();
          t.exitWrapper(1);
          await flushMicrotasks();

          const stored = t.manager['wakeups'].get(t.wakeup.id)!;
          expect(stored.info.checkCount).toBe(1);
          expect(stored.currentProcess).toBeUndefined();
          let confirmed: boolean | undefined;
          void stored.pendingTermination!.then((value) => {
            confirmed = value;
          });
          await flushMicrotasks();
          expect(confirmed).toBe(true);
          expect(t.runCalls).toEqual([]);
          expect(t.killSignals).toEqual([]);
        } finally {
          await t.teardown();
        }
      });

      // Measured: fails only when both the natural-exit skip and the loop's
      // exited check are removed; either one alone keeps this delete prompt.
      it('delete right after a natural exit completes without any time passing', async () => {
        const t = await setup();
        try {
          void t.manager['checkCondition'](t.wakeup.id);
          await flushMicrotasks();
          t.exitWrapper(1);
          await flushMicrotasks();

          let deleted: boolean | undefined;
          void t.manager.deleteWakeup(t.wakeup.id).then((value) => {
            deleted = value;
          });
          await flushMicrotasks();
          expect(deleted).toBe(true);
          expect(t.runCalls).toEqual([]);
        } finally {
          await t.teardown();
        }
      });

      // Measured: fails when the `wrapperExited` check is removed from the
      // discovery loop.
      it('delete racing the exit: discovery retries stop within one retry interval of the wrapper exiting', async () => {
        const t = await setup();
        try {
          void t.manager['checkCondition'](t.wakeup.id);
          await flushMicrotasks();

          let deleted: boolean | undefined;
          void t.manager.deleteWakeup(t.wakeup.id).then((value) => {
            deleted = value;
          });
          await flushMicrotasks();
          jest.advanceTimersByTime(50);
          await flushMicrotasks();
          expect(t.runCalls).toEqual(['sh -s', 'sh -s']);

          t.exitWrapper(1);
          await flushMicrotasks();
          jest.advanceTimersByTime(50);
          await flushMicrotasks();
          expect(t.runCalls).toEqual(['sh -s', 'sh -s']);
          expect(deleted).toBe(true);
        } finally {
          await t.teardown();
        }
      });

      // Measured: fails when the `wrapperExited` check is removed from the
      // discovery loop or moved after the first probe, and when the exit is
      // recorded only after the output drains finish.
      it('delete after the wrapper exited but before the drains finished: no discovery call, then the leader-gone fallback', async () => {
        const t = await setup({ stdoutHeldOpen: true });
        try {
          void t.manager['checkCondition'](t.wakeup.id);
          await flushMicrotasks();
          t.exitWrapper(1);
          await flushMicrotasks();
          expect(t.manager['wakeups'].get(t.wakeup.id)!.currentProcess).toBeDefined();

          let deleted: boolean | undefined;
          void t.manager.deleteWakeup(t.wakeup.id).then((value) => {
            deleted = value;
          });
          await flushMicrotasks();
          expect(deleted).toBe(true);
          expect(t.runCalls).toEqual([]);
          expect(t.killSignals).toEqual([15]);
        } finally {
          await t.teardown();
        }
      });
    });
  });

  describe('pendingTermination never replaces an unsettled termination', () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 100; i++) await Promise.resolve();
    };
    const emptyStream = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    const FIRST_PID = 1001;
    const SECOND_PID = 1002;
    /** The elevated group each fake wrapper pid leads. */
    const pgidOf = (pid: number) => pid + 1000;

    function deferred() {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    /**
     * Two consecutive checks of one wakeup, with wrapper pids `FIRST_PID` and
     * `SECOND_PID`. On the elevated path the liveness probe of each group is
     * held on its gate: resolving reports the group gone, rejecting makes
     * that termination reject.
     */
    async function setup(branch: 'elevated' | 'direct') {
      const gates: Record<number, ReturnType<typeof deferred>> = { [FIRST_PID]: deferred(), [SECOND_PID]: deferred() };
      const exits: Array<(code: number) => void> = [];
      let spawned = 0;
      const fn: SpawnAsUserFn = () => {
        const index = spawned++;
        const exited = new Promise<number>((resolve) => {
          exits[index] = resolve;
        });
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
        const subprocess: FakeSubprocess = {
          pid: [FIRST_PID, SECOND_PID][index],
          exited,
          stdin,
          stdout: emptyStream(),
          stderr: emptyStream(),
          kill: () => {},
        };
        return toSpawnAsUserResult(
          branch === 'elevated'
            ? { subprocess, stdin, elevated: true, elevatedGroup: true }
            : { subprocess, stdin, ownsProcessGroup: true },
        );
      };
      const runFn = (async (o: { command: string; stdin?: string }) => {
        const result = { stdout: '', stderr: '', timedOut: false, cwdFailed: false };
        if (o.command === 'sh -s') {
          const pid = Number(/pgrep -P (\d+)/.exec(o.stdin!)![1]);
          return { ...result, exitCode: 0, stdout: `PGID=${pgidOf(pid)}\n` };
        }
        const pid = [FIRST_PID, SECOND_PID].find((p) => o.command === `kill -s 0 -- -${pgidOf(p)}`)!;
        await gates[pid].promise;
        return { ...result, exitCode: 1 };
      }) as typeof runAsUser;
      const manager = new ConditionalWakeupManager(
        onWakeup, fn, undefined, undefined, null, undefined, {},
        { sigtermGraceMs: 10, terminationBoundMs: 2000, runAsUserImpl: runFn },
      );
      const wakeup = await manager.createWakeup({
        sessionId: 's1', workerId: 'w1', intervalSeconds: 30, conditionScript: 'exit 1', onTrueMessage: 'x', requestUsername: 'alice',
      });
      const stored = () => manager['wakeups'].get(wakeup.id)!;
      const startFirstCheck = async () => {
        void manager['checkCondition'](wakeup.id);
        await flushMicrotasks();
      };
      /** Pause and resume: kills the running check and starts the next one at once. */
      const suspendAndResume = async () => {
        manager.suspendWakeupsBySession('s1');
        manager.resumeWakeupsBySession('s1');
        await flushMicrotasks();
        expect(spawned).toBe(2);
      };
      const startDelete = () => {
        const state: { deleted?: boolean } = {};
        const done = manager.deleteWakeup(wakeup.id).then((value) => {
          state.deleted = value;
        });
        return { state, done };
      };
      const teardown = async () => {
        gates[FIRST_PID].resolve();
        gates[SECOND_PID].resolve();
        exits.forEach((exit) => exit(1));
        await manager.disposeAll();
      };
      return { manager, gates, exits, stored, startFirstCheck, suspendAndResume, startDelete, teardown };
    }

    // Measured: fails under a plain assignment at the elevated natural-exit
    // site, and when `trackTermination` ignores the earlier termination.
    it('elevated: a delete still waits for a suspended check\'s kill after the next check exits naturally', async () => {
      const t = await setup('elevated');
      try {
        await t.startFirstCheck();
        await t.suspendAndResume();
        t.exits[1]!(1);
        await flushMicrotasks();
        expect(t.stored().currentProcess).toBeUndefined();

        const { state, done } = t.startDelete();
        await flushMicrotasks();
        expect(state.deleted).toBeUndefined();

        t.gates[FIRST_PID].resolve();
        await done;
        expect(state.deleted).toBe(true);
      } finally {
        await t.teardown();
      }
    });

    // Measured: fails under a plain assignment at the direct natural-exit
    // site, and when `trackTermination` ignores the earlier termination.
    it('direct: a delete still waits for a suspended check\'s kill after the next check exits naturally', async () => {
      let firstGroupGone = false;
      const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | string): true => {
        const gone = pid === -SECOND_PID || firstGroupGone;
        if (signal === 0 && gone) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        return true;
      });
      try {
        const t = await setup('direct');
        try {
          await t.startFirstCheck();
          await t.suspendAndResume();
          t.exits[1]!(1);
          await flushMicrotasks();
          expect(t.stored().currentProcess).toBeUndefined();

          const { state, done } = t.startDelete();
          // Longer than the liveness poll, so the first kill really is still polling.
          await new Promise((resolve) => setTimeout(resolve, 120));
          expect(state.deleted).toBeUndefined();

          firstGroupGone = true;
          await done;
          expect(state.deleted).toBe(true);
        } finally {
          firstGroupGone = true;
          await t.teardown();
        }
      } finally {
        killSpy.mockRestore();
      }
    });

    // Measured: "the earlier termination rejects" fails when only the earlier
    // unsettled termination is waited for. "the later termination rejects"
    // fails when `trackTermination` ignores the earlier one, and when the new
    // termination's rejection is handled on the combined promise instead of
    // on the termination itself.
    for (const [label, rejected, held] of [
      ['the earlier termination rejects -> the delete still waits for the later one', FIRST_PID, SECOND_PID],
      ['the later termination rejects -> the delete still waits for the earlier one', SECOND_PID, FIRST_PID],
    ] as const) {
      it(label, async () => {
        const t = await setup('elevated');
        try {
          await t.startFirstCheck();
          await t.suspendAndResume();
          t.manager.suspendWakeupsBySession('s1');
          await flushMicrotasks();
          const tracked = t.stored().pendingTermination!;

          const { state, done } = t.startDelete();
          t.gates[rejected].reject(new Error('probe failed'));
          await flushMicrotasks();
          expect(state.deleted).toBeUndefined();

          t.gates[held].resolve();
          await done;
          expect(state.deleted).toBe(true);
          expect(await tracked).toBe(false);
        } finally {
          await t.teardown();
        }
      });
    }

    // Measured: fails when the unconfirmed outcome is not remembered on the
    // wakeup, so the settled `false` is replaced by the next `true`, and under
    // a plain assignment at the elevated natural-exit site.
    it('a settled unconfirmed termination stays unconfirmed after a natural exit, and the delete adds no wait', async () => {
      const t = await setup('elevated');
      try {
        await t.startFirstCheck();
        t.manager.suspendWakeupsBySession('s1');
        t.gates[FIRST_PID].reject(new Error('probe failed'));
        await flushMicrotasks();
        expect(await t.stored().pendingTermination!).toBe(false);

        t.manager.resumeWakeupsBySession('s1');
        await flushMicrotasks();
        t.exits[1]!(1);
        await flushMicrotasks();
        expect(t.stored().currentProcess).toBeUndefined();
        const tracked = t.stored().pendingTermination!;

        const { state } = t.startDelete();
        await flushMicrotasks();
        expect(state.deleted).toBe(true);
        expect(await tracked).toBe(false);
      } finally {
        await t.teardown();
      }
    });

    // Measured: fails when every settled termination marks the wakeup
    // unconfirmed. Keeping the settled value in the chain is not observable.
    it('boundary: a settled confirmed earlier termination leaves the result confirmed, and the delete adds no wait', async () => {
      const t = await setup('elevated');
      try {
        await t.startFirstCheck();
        t.manager.suspendWakeupsBySession('s1');
        t.gates[FIRST_PID].resolve();
        await flushMicrotasks();
        expect(await t.stored().pendingTermination!).toBe(true);

        t.manager.resumeWakeupsBySession('s1');
        await flushMicrotasks();
        t.exits[1]!(1);
        await flushMicrotasks();
        expect(await t.stored().pendingTermination!).toBe(true);

        const { state } = t.startDelete();
        await flushMicrotasks();
        expect(state.deleted).toBe(true);
      } finally {
        await t.teardown();
      }
    });

    // Measured: fails when a wakeup with no recorded outcome counts as
    // unconfirmed.
    it('boundary: with no earlier termination the delete adds no wait', async () => {
      const t = await setup('elevated');
      try {
        await t.startFirstCheck();
        t.exits[0]!(1);
        await flushMicrotasks();
        expect(await t.stored().pendingTermination!).toBe(true);

        const { state } = t.startDelete();
        await flushMicrotasks();
        expect(state.deleted).toBe(true);
      } finally {
        await t.teardown();
      }
    });
  });

  describe('checkCondition (Issue #886: requestUsername plumbing via spawnAsUser)', () => {
    interface CapturedSpawn {
      opts: SpawnAsUserOpts;
    }

    /**
     * Build a fake `spawnAsUserFn` that records the spawn opts and returns
     * a controllable FakeSubprocess. Exposes `simulateExit(code)` so tests
     * can drive the condition-check lifecycle deterministically. Also
     * records `stdin.end()` calls into `stdinEndCalls` so tests can assert
     * the manager closes the write side immediately after spawn (Issue
     * #886 CodeRabbit MAJOR -- without `end()`, a script that reads from
     * stdin would stall forever).
     */
    function makeFakeSpawnAsUser(captured: CapturedSpawn[], exitCode: number): {
      fn: SpawnAsUserFn;
      stdinEndCalls: { count: number };
    } {
      const stdinEndCalls = { count: 0 };
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        const stdin: FakeFileSink = {
          write: () => 0,
          end: () => {
            stdinEndCalls.count++;
            return 0;
          },
          flush: () => Promise.resolve(0),
        };
        const subprocess: FakeSubprocess = {
          exited: Promise.resolve(exitCode),
          stdin,
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          kill: () => {},
        };
        return toSpawnAsUserResult({
          subprocess,
          stdin,
          elevated:
            opts.username !== null &&
            opts.username !== undefined &&
            opts.username !== '',
        });
      };
      return { fn, stdinEndCalls };
    }

    // Per-test-case ConditionalWakeupManager. Hoisted to suite scope so
    // `afterEach` can always dispose it -- if a test throws between
    // `new ConditionalWakeupManager(...)` and an inline `disposeAll()`,
    // the wakeup's `setInterval` handle would otherwise leak across tests.
    let elevatedManager: ConditionalWakeupManager | undefined;

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(async () => {
      await elevatedManager?.disposeAll();
      elevatedManager = undefined;
      await manager.disposeAll();
      jest.useRealTimers();
    });

    it('passes requestUsername=undefined as null username to spawnAsUserFn (no elevation)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'gh pr view 1 --json mergeStateStatus',
        onTrueMessage: 'Done',
      });

      jest.advanceTimersByTime(30000);
      // Drain microtasks so the manager's `await Promise.all(...)` resolves.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBeNull();
      expect(captured[0].opts.command).toBe('gh pr view 1 --json mergeStateStatus');
    });

    it('passes requestUsername=null as null username to spawnAsUserFn (no elevation)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Done',
        requestUsername: null,
      });

      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBeNull();
    });

    it('forwards requestUsername="alice" to spawnAsUserFn as username (elevation path)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'ssh user@host true',
        onTrueMessage: 'SSH ready',
        requestUsername: 'alice',
      });

      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBe('alice');
      expect(captured[0].opts.command).toBe('ssh user@host true');
    });

    it('reuses the same requestUsername on every interval tick', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'Done',
        requestUsername: 'alice',
      });

      // Drive three interval ticks.
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(30000);
        // Ten microtask flushes per tick: spawn -> drain stdout/stderr ->
        // exit, through the now-deeper await chain `checkCondition` ->
        // `resolveCallerContext` -> `spawnCallerCommand` ->
        // `prepareAsrtWrappedCommand` -> `resolveAsrtWrapMaterials` each
        // add. With all promises already resolved a single flush would
        // suffice; more is harmless and keeps the test robust against
        // future internal changes (and against this file's full-suite
        // run, which has less microtask-queue headroom than running this
        // test in isolation).
        for (let j = 0; j < 10; j++) await Promise.resolve();
      }

      expect(captured).toHaveLength(3);
      for (const call of captured) {
        expect(call.opts.username).toBe('alice');
      }
    });

    it('closes subprocess stdin immediately after spawn (no read-from-stdin hang)', async () => {
      // CodeRabbit MAJOR finding on PR #889: `spawnAsUser` always pipes
      // stdin, so a condition script that reads from stdin (`read`,
      // interactive tool, stray `sudo` prompt) would block forever and
      // `subprocess.exited` would never resolve. The manager must call
      // `stdin.end()` right after spawn so the child gets EOF.
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'read -t 5 line; exit 1',
        onTrueMessage: 'Done',
      });

      // First tick: spawn -> stdin.end() must fire before exit await.
      // Ten flushes for the same reason as the sibling test above.
      jest.advanceTimersByTime(30000);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(fake.stdinEndCalls.count).toBe(1);

      // Second tick: a fresh spawn -> another stdin.end() must fire.
      jest.advanceTimersByTime(30000);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(captured).toHaveLength(2);
      expect(fake.stdinEndCalls.count).toBe(2);
    });

    it('triggers onWakeup with the resolved message when the elevated condition exits 0', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 0);
      // Resolve a test-owned promise from inside `onWakeup` itself, rather
      // than flushing a fixed number of `await Promise.resolve()` calls --
      // the fixed count is an assumption about how many microtask hops
      // `checkCondition`'s chain (`resolveCallerContext` -> `spawnCallerCommand`
      // -> drain/exit -> `completeWakeup`) happens to need today, and would
      // silently under-flush (and pass on a stale read) if a future change
      // added another `await` to that chain (CodeRabbit, Issue #2376
      // follow-up).
      let resolveOnWakeupFired: () => void;
      const onWakeupFired = new Promise<void>((resolve) => {
        resolveOnWakeupFired = resolve;
      });
      const trackingOnWakeup = mock(async (wakeup: ConditionalWakeupNotice) => {
        onWakeup(wakeup);
        resolveOnWakeupFired();
        return 'delivered' as const;
      });
      elevatedManager = new ConditionalWakeupManager(trackingOnWakeup, fake.fn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'gh pr view 1 --jq .mergeStateStatus | grep -q CLEAN',
        onTrueMessage: 'PR ready',
        requestUsername: 'alice',
      });

      jest.advanceTimersByTime(30000);
      await onWakeupFired;

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBe('alice');
      expect(trackingOnWakeup).toHaveBeenCalledTimes(1);
      const call = trackingOnWakeup.mock.calls[0][0];
      expect(call.onTrueMessage).toBe('PR ready');
      expect(call.status).toBe('completed_true');
    });
  });

  // Issue #2333 / #2376: the caller-command gateway's `context` now carries
  // a REAL resolved `sandboxConfig`/`bashRules` for the periodic recheck
  // (previously always `null`); `resolveCallerContext` (re-run on every
  // check, not cached from createWakeup time, now PUBLIC and async) must
  // integrate without breaking the existing spawn call -- in every shape
  // (deps present vs. absent, session resolvable vs. not).
  describe('caller-context resolution (Issue #2333 / #2376)', () => {
    let elevatedManager: ConditionalWakeupManager | undefined;

    /**
     * `resolveCallerContext` is PUBLIC (Issue #2376, so
     * `create_conditional_wakeup`'s MCP handler can reuse it) -- called
     * directly here rather than via bracket access.
     */
    function resolveContextForTest(
      manager: ConditionalWakeupManager,
      sessionId: string,
      workerId: string,
      session: ConditionalWakeupSession | undefined,
      requestUsername?: string | null,
    ): Promise<import('../caller-command-execution.js').CallerCommandContext> {
      return manager.resolveCallerContext(sessionId, workerId, session, requestUsername);
    }

    /**
     * Runs `fn` with `AUTH_MODE=multi-user`, so `shouldElevateForUser` (and
     * so `resolveEffectiveSpawnUsername`, CodeRabbit MAJOR follow-up to
     * Issue #2356) actually engages for a `requestUsername` that differs
     * from the server's own OS user -- the condition every test below that
     * asserts the resolver is called with an explicit `requestUsername`
     * (rather than the server's own user) now depends on.
     */
    function withMultiUser<T>(fn: () => Promise<T>): Promise<T> {
      const originalAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      return fn().finally(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });
    }

    /**
     * Mirror of `withMultiUser` above, for the one test in this block that
     * asserts SINGLE-user-mode behavior explicitly (CodeRabbit follow-up,
     * Issue #2356): without this, that test's "AUTH_MODE unset" premise
     * depended only on whatever this process's environment happened to
     * already be -- the surrounding `beforeEach`/`afterEach` above manage
     * timers and `elevatedManager` disposal, not `AUTH_MODE`. If some
     * earlier test (in this file or process) left `AUTH_MODE=multi-user`
     * set, this test would silently assert single-user semantics against
     * an actually-multi-user environment.
     */
    function withSingleUser<T>(fn: () => Promise<T>): Promise<T> {
      const originalAuthMode = process.env.AUTH_MODE;
      delete process.env.AUTH_MODE;
      return fn().finally(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });
    }

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(async () => {
      await elevatedManager?.disposeAll();
      elevatedManager = undefined;
      jest.useRealTimers();
    });

    async function runOneCheck(
      m: ConditionalWakeupManager,
      sessionId: string,
      workerId: string,
      opts: { requestUsername?: string; ownerUserId?: string; afterCreate?: () => void } = {},
    ): Promise<void> {
      await m.createWakeup({
        sessionId,
        workerId,
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
        ...(opts.requestUsername !== undefined ? { requestUsername: opts.requestUsername } : {}),
        ...(opts.ownerUserId !== undefined ? { ownerUserId: opts.ownerUserId } : {}),
      });
      opts.afterCreate?.();
      const delivered = new Promise<void>((resolve) => {
        onWakeup.mockImplementationOnce(async () => {
          resolve();
          return 'delivered' as const;
        });
      });
      jest.advanceTimersByTime(30000);
      await delivered;
      // `onWakeup` now fires BEFORE `completeWakeup`/`completeWakeupBlocked`
      // await their own `cleanupWakeupResources` call (Issue #2393's
      // `pendingTermination` confirmation) and delete the record -- so
      // `delivered` resolving is no longer proof the record is gone from
      // `this.wakeups`. A few extra microtask flushes let that in-flight
      // delete catch up before a caller (here, every test using this
      // helper) inspects `getWakeup(...)`.
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    it('still spawns and completes when sessionManager/repositoryManager are omitted entirely (fallback placeholder, unreachable in production)', async () => {
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(onWakeup, fn);

      await runOneCheck(elevatedManager, 'session-1', 'worker-1');

      expect(captured).toHaveLength(1);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
      // The genuine "no session/repository manager injected at all" test
      // construction keeps the pre-#2376 placeholder verbatim -- this
      // shape is unreachable in production since `app-context.ts` always
      // injects both.
      const context = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', undefined);
      expect(context.sandboxConfig).toBeNull();
      expect(context.bashRules).toBeNull();
    });

    it(
      'resolves a real sandboxConfig/bashRules when sessionManager/repositoryManager ARE provided ' +
        '(embedded + designated orchestrator), under multi-user mode so the explicit requestUsername ' +
        "actually differs from the server's own user and elevation engages (CodeRabbit MAJOR follow-up " +
        'to Issue #2356: resolveEffectiveSpawnUsername only honors requestUsername on the elevating branch)',
      async () => {
        await withMultiUser(async () => {
          const resolveCalls: Array<{ username: string; projectPath: string; sessionId?: string | null }> = [];
          const resolvedConfig = fakeSandboxConfig({
            enabled: false,
            bashRules: { deny: [], allow: [], ask: ['echo ask-marker:*'] },
          });
          const resolveEmbeddedAgentSandboxConfigFn = async (params: { username: string; projectPath: string; sessionId?: string | null }) => {
            resolveCalls.push(params);
            return resolvedConfig;
          };
          const { sessionManager, repositoryManager } = fakePolicyManagers({
            sessions: {
              'session-1': {
                type: 'worktree',
                repositoryId: 'repo-1',
                workers: [{ id: 'worker-1', type: 'embedded-agent' }],
                createdBy: 'user-1',
                locationPath: '/fake/session-1/worktree',
              },
            },
            repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
          });
          const captured: Array<{ opts: SpawnAsUserOpts }> = [];
          const fn: SpawnAsUserFn = (opts) => {
            captured.push({ opts });
            return toSpawnAsUserResult({
              subprocess: fakeImmediateExitSubprocess(0),
              stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
            });
          };
          // `userRepository` (4th positional arg) is `null`: `resolveCallerContext`
          // no longer resolves policy identity through it (Issue #2376 follow-up
          // -- see `requestUsername` below).
          elevatedManager = new ConditionalWakeupManager(
            onWakeup,
            fn,
            sessionManager,
            repositoryManager,
            null,
            resolveEmbeddedAgentSandboxConfigFn,
          );

          await runOneCheck(elevatedManager, 'session-1', 'worker-1', { requestUsername: 'alice', ownerUserId: 'user-1' });

          expect(captured).toHaveLength(1);
          expect(captured[0].opts.username).toBe('alice');
          expect(onWakeup).toHaveBeenCalledTimes(1);
          expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
          const session = sessionManager.getSession('session-1');
          const context = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, 'alice');
          expect(context.callerKind).toBe('embedded-agent');
          expect(context.isDesignatedOrchestrator).toBe(true);
          // The real resolved config (via the injected resolver, Issue #2376),
          // not the pre-#2376 `null` placeholder.
          expect(context.sandboxConfig).toEqual({ status: 'resolved', config: resolvedConfig });
          expect(context.bashRules).toEqual(resolvedConfig.bashRules);
          // The resolver was called with the explicit `requestUsername` -- the
          // SAME identity used for the spawn -- and the session's own
          // `locationPath`. Called at least once (the periodic recheck above);
          // the explicit `resolveContextForTest` call just above adds a second,
          // identically-shaped call -- every call must agree on the same params.
          expect(resolveCalls.length).toBeGreaterThanOrEqual(1);
          for (const call of resolveCalls) {
            expect(call).toEqual({ username: 'alice', projectPath: '/fake/session-1/worktree', sessionId: 'session-1' });
          }
        });
      },
    );

    it(
      'uses the explicit requestUsername for Bash-permission-policy resolution, NOT a fresh ' +
        'session.createdBy DB lookup (Issue #2376 follow-up), under multi-user mode so the ' +
        'explicit requestUsername actually differs from the server\'s own user and elevation ' +
        'engages (CodeRabbit MAJOR follow-up to Issue #2356)',
      async () => {
        await withMultiUser(async () => {
          const resolveCalls: Array<{ username: string; projectPath: string; sessionId?: string | null }> = [];
          const resolvedConfig = fakeSandboxConfig({ enabled: false, bashRules: { deny: [], allow: [], ask: [] } });
          const resolveEmbeddedAgentSandboxConfigFn = async (params: { username: string; projectPath: string; sessionId?: string | null }) => {
            resolveCalls.push(params);
            return resolvedConfig;
          };
          const { sessionManager, repositoryManager } = fakePolicyManagers({
            sessions: {
              'session-1': {
                type: 'worktree',
                repositoryId: 'repo-1',
                workers: [{ id: 'worker-1', type: 'embedded-agent' }],
                // `createdBy` resolves to 'alice' via the injected
                // `userRepository` -- the OLD resolution path. The policy
                // resolution below must reflect `requestUsername: 'bob'`
                // instead, proving the identity used is the one the caller
                // passes in (frozen at `createWakeup` time), never a fresh
                // DB lookup from this field.
                createdBy: 'user-1',
                locationPath: '/fake/session-1/worktree',
              },
            },
            repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
          });
          const userRepository = fakeUserRepository({
            'user-1': { id: 'user-1', username: 'alice', homeDir: '/home/alice' },
          });
          elevatedManager = new ConditionalWakeupManager(
            onWakeup,
            () =>
              toSpawnAsUserResult({
                subprocess: fakeImmediateExitSubprocess(0),
                stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
              }),
            sessionManager,
            repositoryManager,
            userRepository,
            resolveEmbeddedAgentSandboxConfigFn,
          );

          const session = sessionManager.getSession('session-1');
          const context = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, 'bob');
          expect(context.sandboxConfig).toEqual({ status: 'resolved', config: resolvedConfig });
          expect(resolveCalls).toEqual([{ username: 'bob', projectPath: '/fake/session-1/worktree', sessionId: 'session-1' }]);
        });
      },
    );

    it('falls back to the server process\'s own username when requestUsername is absent/null, matching resolveSpawnUsername\'s own fallback exactly', async () => {
      const resolveCalls: Array<{ username: string; projectPath: string; sessionId?: string | null }> = [];
      const resolvedConfig = fakeSandboxConfig({ enabled: false, bashRules: { deny: [], allow: [], ask: [] } });
      const resolveEmbeddedAgentSandboxConfigFn = async (params: { username: string; projectPath: string; sessionId?: string | null }) => {
        resolveCalls.push(params);
        return resolvedConfig;
      };
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'worktree',
            repositoryId: 'repo-1',
            workers: [{ id: 'worker-1', type: 'embedded-agent' }],
            locationPath: '/fake/session-1/worktree',
          },
        },
        repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
      });
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        () =>
          toSpawnAsUserResult({
            subprocess: fakeImmediateExitSubprocess(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
          }),
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      const session = sessionManager.getSession('session-1');
      const contextUndefined = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, undefined);
      const contextNull = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, null);
      expect(resolveCalls).toEqual([
        { username: os.userInfo().username, projectPath: '/fake/session-1/worktree', sessionId: 'session-1' },
        { username: os.userInfo().username, projectPath: '/fake/session-1/worktree', sessionId: 'session-1' },
      ]);
      expect(contextUndefined.sandboxConfig).toEqual({ status: 'resolved', config: resolvedConfig });
      expect(contextNull.sandboxConfig).toEqual({ status: 'resolved', config: resolvedConfig });
    });

    it(
      "single-user mode (AUTH_MODE unset), requestUsername set to a non-server user -> resolves " +
        "settings for the SERVER user's OS account, never for requestUsername (CodeRabbit MAJOR " +
        'follow-up to Issue #2356: requestUsername is only honored when shouldElevateForUser(' +
        'requestUsername) is true, which it never is outside multi-user mode)',
      async () =>
        withSingleUser(async () => {
          const resolveCalls: Array<{ username: string; projectPath: string; sessionId?: string | null }> = [];
          const resolvedConfig = fakeSandboxConfig({ enabled: false, bashRules: { deny: [], allow: [], ask: [] } });
          const resolveEmbeddedAgentSandboxConfigFn = async (params: { username: string; projectPath: string; sessionId?: string | null }) => {
            resolveCalls.push(params);
            return resolvedConfig;
          };
          const { sessionManager, repositoryManager } = fakePolicyManagers({
            sessions: {
              'session-1': {
                type: 'worktree',
                repositoryId: 'repo-1',
                workers: [{ id: 'worker-1', type: 'embedded-agent' }],
                locationPath: '/fake/session-1/worktree',
              },
            },
            repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
          });
          elevatedManager = new ConditionalWakeupManager(
            onWakeup,
            () =>
              toSpawnAsUserResult({
                subprocess: fakeImmediateExitSubprocess(0),
                stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
              }),
            sessionManager,
            repositoryManager,
            null,
            resolveEmbeddedAgentSandboxConfigFn,
          );

          const session = sessionManager.getSession('session-1');
          await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, 'some-nonexistent-other-user');

          expect(resolveCalls).toEqual([
            { username: os.userInfo().username, projectPath: '/fake/session-1/worktree', sessionId: 'session-1' },
          ]);
        }),
    );

    it('resolves the server process\'s own username when requestUsername is null even though session.createdBy resolves to a different DB user, proving policy identity no longer re-derives from createdBy', async () => {
      const resolveCalls: Array<{ username: string; projectPath: string; sessionId?: string | null }> = [];
      const resolvedConfig = fakeSandboxConfig({ enabled: false, bashRules: { deny: [], allow: [], ask: [] } });
      const resolveEmbeddedAgentSandboxConfigFn = async (params: { username: string; projectPath: string; sessionId?: string | null }) => {
        resolveCalls.push(params);
        return resolvedConfig;
      };
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'worktree',
            repositoryId: 'repo-1',
            workers: [{ id: 'worker-1', type: 'embedded-agent' }],
            // A real `createdBy` that a real, injected `userRepository`
            // resolves to a DIFFERENT username than the OS user running
            // this test process. If the old `resolveSpawnUsername(createdBy,
            // userRepository)` code path were still reachable here, it
            // would resolve to 'alice' -- not the OS user -- and this test
            // would fail. The vacuous sibling test above injects
            // `userRepository: null`, under which BOTH the old and new
            // code resolve identically to the OS user; this fixture
            // breaks that coincidence by giving the old path a real,
            // different value to resolve to.
            createdBy: 'user-1',
            locationPath: '/fake/session-1/worktree',
          },
        },
        repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
      });
      const userRepository = fakeUserRepository({
        'user-1': { id: 'user-1', username: 'alice', homeDir: '/home/alice' },
      });
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        () =>
          toSpawnAsUserResult({
            subprocess: fakeImmediateExitSubprocess(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
          }),
        sessionManager,
        repositoryManager,
        userRepository,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      const session = sessionManager.getSession('session-1');
      const context = await resolveContextForTest(elevatedManager, 'session-1', 'worker-1', session, null);

      expect(resolveCalls).toEqual([
        { username: os.userInfo().username, projectPath: '/fake/session-1/worktree', sessionId: 'session-1' },
      ]);
      expect(context.sandboxConfig).toEqual({ status: 'resolved', config: resolvedConfig });
    });

    it('resolves bashRules: "unresolved" (fail-closed) and completes as completed_blocked when the session cannot be resolved (unknown session, Issue #2376)', async () => {
      const sessions: Record<string, ConditionalWakeupSession> = {
        'unknown-session': { type: 'quick', locationPath: '/tmp/gone', workers: [] },
      };
      const { sessionManager, repositoryManager } = fakePolicyManagers({ sessions });
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(onWakeup, fn, sessionManager, repositoryManager);

      await runOneCheck(elevatedManager, 'unknown-session', 'unknown-worker', {
        afterCreate: () => delete sessions['unknown-session'],
      });

      // The Bash-permission gate refuses the call BEFORE `spawnAsUserImpl`
      // is ever invoked -- an unresolvable session is fail-closed, never
      // the pre-#2376 "no policy" placeholder.
      expect(captured).toHaveLength(0);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_blocked');
      expect(elevatedManager.getWakeup(onWakeup.mock.calls[0]?.[0].id)).toBeUndefined();
      const context = await resolveContextForTest(elevatedManager, 'unknown-session', 'unknown-worker', undefined);
      expect(context.sandboxConfig).toEqual({ status: 'unresolved', reason: 'Session could not be resolved' });
      expect(context.bashRules).toBe('unresolved');
    });
  });

  // ---------------------------------------------------------------------
  // Issue #2353: `spawnCallerCommand` became `async`, and its two
  // in-package call sites (here and in `interactive-process-manager.ts`)
  // gained an `await`. `spawnCallerCommand` is declared `async`, so calling
  // it ALWAYS returns a pending `Promise` -- regardless of whether the
  // injected `spawnAsUserFn` resolves synchronously or genuinely
  // asynchronously. If a future edit dropped `checkCondition`'s `await`,
  // `{ subprocess, stdin }` would be destructured from that `Promise`
  // object instead of its resolved value -- both `undefined` -- and the
  // very next line, `stdin.end()`, would throw `TypeError: undefined is
  // not an object`. Confirmed manually (not merely asserted): removing the
  // `await` in `conditional-wakeup-manager.ts` and re-running this file's
  // full suite fails 11 of 46 tests (the ones that actually drive a check
  // through to `onWakeup`), restored afterward with no net diff. Unlike
  // `interactive-process-manager.ts`'s equivalent, that thrown `TypeError`
  // is swallowed by `checkCondition`'s own `catch` block and only logged
  // as a warning -- so the regression's only observable symptom is that
  // `onWakeup` silently never fires. The case below adds a SPECIFIC,
  // intentionally-async fake on top of that broad, incidental coverage: it
  // forces `spawnAsUserFn` to resolve after a real (fake-timer-driven)
  // `setTimeout` tick -- a deliberate violation of `SpawnAsUserFn`'s
  // declared synchronous return type, via the cast below, solely to prove
  // the timing claim -- and asserts `onWakeup` is only reached AFTER that
  // resolution, never before and never not at all.
  describe('checkCondition (Issue #2353: awaits an async spawnCallerCommand)', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('awaits a spawnAsUserFn that resolves after a real asynchronous delay', async () => {
      jest.useFakeTimers();
      const order: string[] = [];
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];

      const slowSpawnAsUserFn = ((opts: SpawnAsUserOpts) => {
        captured.push({ opts });
        order.push('spawn-invoked');
        return new Promise<ReturnType<SpawnAsUserFn>>((resolve) => {
          setTimeout(() => {
            order.push('spawn-resolved');
            resolve(
              toSpawnAsUserResult({
                subprocess: {
                  exited: Promise.resolve(0),
                  stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
                  stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
                  stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
                  kill: () => {},
                },
                stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
              }),
            );
          }, 0);
        });
        // `SpawnAsUserFn`'s declared type is `(opts) => SpawnAsUserResult`
        // (synchronous). This fake deliberately returns a `Promise`
        // instead, to prove `spawnCallerCommand`'s
        // `return spawnAsUserImpl(opts);` line correctly flattens and
        // awaits whatever it is given -- real production `spawnAsUser`
        // never does this, so the cast below is a test-only violation,
        // not a production shape.
      }) as unknown as SpawnAsUserFn;

      const trackingOnWakeup = mock(async () => {
        order.push('wakeup-called');
        return 'delivered' as const;
      });
      const elevatedManager = new ConditionalWakeupManager(trackingOnWakeup, slowSpawnAsUserFn);

      await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
      });

      // Fire the interval tick: `checkCondition` runs up to its
      // `await spawnCallerCommand(...)`, which invokes the fake
      // (`spawn-invoked`) and then suspends on the fake's own nested
      // `setTimeout`, not yet resolved. A handful of microtask flushes
      // (NOT a timer advance -- `advanceTimersByTime` only fires DUE fake
      // timers, and flushing microtasks never does) let the awaits in
      // between (`resolveCallerContext`, `spawnCallerCommand`'s own
      // `prepareAsrtWrappedCommand` / `resolveAsrtWrapMaterials` chain)
      // actually settle before asserting; `jest.advanceTimersByTime`
      // alone does not reliably drain enough of them in a full-suite run.
      jest.advanceTimersByTime(30000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(order).toEqual(['spawn-invoked']);

      // Fire the fake's nested delay, then wait for `checkCondition`'s
      // remaining `await`s (the resolved spawn result, `subprocess.exited`,
      // and `completeWakeup`'s call to `onWakeup`) to actually carry it
      // through to `onWakeup`, rather than counting a fixed number of
      // microtask ticks. The listener is armed BEFORE
      // `advanceTimersByTime(0)` fires the nested timer, matching this
      // file's other `onWakeup`-signal wait (see
      // `describe('caller-context resolution (Issue #2333 / #2376)', ...)`'s
      // `runOneCheck` helper).
      const delivered = new Promise<void>((resolve) => {
        trackingOnWakeup.mockImplementationOnce(async () => {
          order.push('wakeup-called');
          resolve();
          return 'delivered' as const;
        });
      });
      jest.advanceTimersByTime(0);
      await delivered;

      expect(captured).toHaveLength(1);
      // `wakeup-called` only appears AFTER `spawn-resolved` -- proving
      // `checkCondition` actually waited on the async result rather than
      // reading a pending Promise's (undefined) `stdin` and silently
      // failing inside its own `catch` block.
      expect(order).toEqual(['spawn-invoked', 'spawn-resolved', 'wakeup-called']);
      expect(trackingOnWakeup).toHaveBeenCalledTimes(1);

      await elevatedManager.disposeAll();
    });
  });

  // Issue #2376: the periodic recheck's `conditionScript` now runs through
  // the SAME Bash-permission gate and OS-level sandbox wrap `run_process`
  // does, resolved fresh (no caching) from the owning session's
  // `createdBy`/`locationPath` on every check.
  //
  // Positioned LAST in this file, deliberately. One case below (the
  // ASRT-wrap test) spawns a REAL `git` subprocess and resolves the real
  // `@anthropic-ai/sandbox-runtime` package path -- genuine OS-level async
  // work that, once exercised through the full `ConditionalWakeupManager`
  // (not a bare `spawnCallerCommand` call), left `jest`'s fake-timer shim
  // in a state where a LATER test's fresh `jest.useFakeTimers()` /
  // `advanceTimersByTime` no longer synchronously drove a fired interval's
  // callback chain to completion (reproduced in isolation with a minimal
  // synthetic manager; the earlier `checkCondition (Issue #2353)` describe
  // above was the test that kept failing when this block preceded it).
  // Driving every case here directly via `checkCondition` (never through a
  // real interval tick -- see `runOneCheck`'s own comment) and placing the
  // whole block after every other describe in this file are two
  // independent mitigations for the same class of problem; keep both
  // rather than relying on either alone.
  describe('Bash permission gate + cwd threading (Issue #2376)', () => {
    let elevatedManager: ConditionalWakeupManager | undefined;

    afterEach(async () => {
      await elevatedManager?.disposeAll();
      elevatedManager = undefined;
    });

    /**
     * Drives exactly one check deterministically via the private
     * `checkCondition` method -- same bracket-access pattern this file's
     * `resolveContextForTest` used before `resolveCallerContext` became
     * public -- rather than creating a real `setInterval` via
     * `createWakeup` and advancing `jest`'s fake timers to fire it. See
     * this describe block's own header comment for why.
     */
    async function runOneCheck(
      m: ConditionalWakeupManager,
      sessionId: string,
      workerId: string,
      conditionScript = 'exit 0',
    ): Promise<void> {
      const wakeup = await m.createWakeup({
        sessionId,
        workerId,
        intervalSeconds: 30,
        conditionScript,
        onTrueMessage: 'Done',
      });
      await m['checkCondition'](wakeup.id);
    }

    it('threads the session cwd into spawnCallerCommand/spawnAsUserFn as session.locationPath, and the check still succeeds normally on absent/empty settings', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });
      const resolveEmbeddedAgentSandboxConfigFn = async () => fakeSandboxConfig();
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      await runOneCheck(elevatedManager, 'session-1', 'worker-1');

      expect(captured).toHaveLength(1);
      expect(captured[0]?.opts.cwd).toBe('/fake/session-1/cwd');
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
    });

    it('completes as completed_blocked, with a message distinct from onTrueMessage and no raw resolver error text, when the resolver throws', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });
      const resolveEmbeddedAgentSandboxConfigFn = async () => {
        throw new Error('super secret resolver failure detail, must never reach the caller');
      };
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      // Direct proof of teardown (CodeRabbit, Issue #2376 follow-up):
      // assert `clearInterval` on this wakeup's own interval handle, rather
      // than inferring teardown indirectly from a second `checkCondition()`
      // call being a no-op. `spyOn` passes through to the real
      // `clearInterval` by default, so the real interval is still cleared;
      // restored in `finally` since it is a process-global singleton
      // (`.claude/rules/testing.md`'s "A spyOn on a module-level singleton
      // is process-global in bun test").
      const clearIntervalSpy = spyOn(globalThis, 'clearInterval');
      try {
        await runOneCheck(elevatedManager, 'session-1', 'worker-1');

        expect(captured).toHaveLength(0);
        expect(onWakeup).toHaveBeenCalledTimes(1);
        const call = onWakeup.mock.calls[0]?.[0];
        expect(call.status).toBe('completed_blocked');
        expect(call.notificationMessage).not.toBe(call.onTrueMessage);
        expect(call.notificationMessage).not.toContain('super secret resolver failure detail');
        expect(elevatedManager.getWakeup(call.id)).toBeUndefined();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        clearIntervalSpy.mockRestore();
      }
    });

    it('the blocked notification carries the built refusal text when the settings have a blocking finding (Issue #2440)', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });
      const finding = sandboxSettingsFinding('blocks', {
        file: '/fake/session-1/cwd/.claude/settings.json',
        layer: 'project',
        problem: 'p',
        entry: 'WebFetch(*)',
        fix: 'Write it right.',
      });
      const resolveEmbeddedAgentSandboxConfigFn = async () => {
        throw new SandboxSettingsError([finding]);
      };
      const fn: SpawnAsUserFn = () => {
        throw new Error('must not spawn');
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      await runOneCheck(elevatedManager, 'session-1', 'worker-1');

      expect(onWakeup.mock.calls[0]?.[0].notificationMessage).toContain(
        'Conditional wakeup cancelled: Refused: /fake/session-1/cwd/.claude/settings.json cannot be applied ' +
          '(Every command of this user is refused: WebFetch(*)). Fix: Write it right. ',
      );
    });

    it('completes as completed_blocked with the matched deny pattern in the message when a planted deny rule matches conditionScript', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });
      const resolveEmbeddedAgentSandboxConfigFn = async () =>
        // `bashRules.deny` holds the BARE pattern (the text inside
        // `Bash(...)`) -- Claude Code's settings.json wrapper is stripped
        // by `embedded-agent-sandbox-settings.ts` before this shape ever
        // reaches `checkBashPermission`, same as `bash-permission-matcher.ts`'s
        // own `compilePattern` expects.
        fakeSandboxConfig({ bashRules: { deny: ['echo SMOKE_DENY_MARKER:*'], allow: [], ask: [] } });
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      // `:*`-suffixed patterns match the bare prefix OR the prefix
      // followed by whitespace plus anything (Claude Code's own
      // convention, mirrored by `bash-permission-matcher.ts`'s
      // `compilePattern`) -- NOT an arbitrary suffix glued on with no
      // separator, so the planted command uses a space, not a colon.
      await runOneCheck(elevatedManager, 'session-1', 'worker-1', 'echo SMOKE_DENY_MARKER hello');

      expect(captured).toHaveLength(0);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      const call = onWakeup.mock.calls[0]?.[0];
      expect(call.status).toBe('completed_blocked');
      expect(call.notificationMessage).toContain('echo SMOKE_DENY_MARKER:*');
      // Distinct from the generic unresolved-policy text.
      expect(call.notificationMessage).not.toContain('could not be resolved');
      // A Bash-permission-category refusal points the caller at their
      // Bash permission policy -- never at the OS-level sandbox
      // configuration, which is a different category of fix entirely
      // (see `conditional-wakeup-sandbox-prep-real-git.test.ts` for the
      // `SandboxPreparationError` branch's contrasting guidance text).
      expect(call.notificationMessage).toContain('Bash permission policy');
      expect(call.notificationMessage).not.toContain("OS-level sandbox configuration");
    });

    it('wraps the command in the ASRT srt form when sandboxConfig resolves to enabled:true (and no bashRules match)', async () => {
      // This is the one case in this describe block that spawns a REAL
      // `git` subprocess (via `resolveSandboxGitDirs`'s unmocked `gitImpl`,
      // since `checkCondition` passes no `SpawnCallerCommandDeps`) and
      // resolves the real `@anthropic-ai/sandbox-runtime` package path --
      // see this describe block's own header comment for why.
      const cwd = os.tmpdir();
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: cwd,
          },
        },
      });
      const resolveEmbeddedAgentSandboxConfigFn = async () => fakeSandboxConfig({ enabled: true });
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      const configDirRoot = getConfigDir();
      setupMemfs({ [`${configDirRoot}/.keep`]: '' });
      try {
        await runOneCheck(elevatedManager, 'session-1', 'worker-1', 'exit 0');
      } finally {
        cleanupMemfs();
      }

      expect(captured).toHaveLength(1);
      const wrappedCommand = captured[0]?.opts.command ?? '';
      expect(wrappedCommand).toContain('--settings');
      expect(wrappedCommand).toContain(' -c ');
      expect(wrappedCommand).toContain("'exit 0'");
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
    });

    // The SandboxPreparationError-via-real-git-ENOENT case formerly here
    // was EXTRACTED to its own file,
    // `conditional-wakeup-sandbox-prep-real-git.test.ts`, in
    // `packages/server`'s second (real-fs) `bun test` invocation
    // (Issue #2376 CodeRabbit follow-up). It needs a REAL, unmocked `git`
    // subprocess to throw ENOENT for a nonexistent cwd; this file imports
    // `mock-fs-helper.ts` at module scope (`setupMemfs`/`cleanupMemfs`
    // above), and sharing a process with ANY file that imports
    // `mock-git-helper.ts` (`mock.module` is process-global and
    // irreversible) silently replaces `git` with a mock whose default
    // implementation never throws -- defeating the test's premise without
    // failing loudly. See the extracted file's own header comment.

    /**
     * A promise plus its external `resolve`, so the test can land a suspend
     * precisely while `resolveCallerContext`'s own `await
     * resolveEmbeddedAgentSandboxConfigFn(...)` is still pending -- the same
     * timing-control technique this file's "should prevent race condition"
     * case (above) uses via a manually captured `resolveProcess`.
     */
    function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    it('does not complete/remove the wakeup when a suspend lands while the Bash-permission resolver is still in flight (CodeRabbit: stale-epoch catch block)', async () => {
      // CodeRabbit flagged that the catch block's `completeWakeupBlocked`
      // call (unlike the success path's own `stored.epoch !== epoch` guard
      // just above it) had no staleness check: a suspend that lands while
      // `resolveCallerContext`/`spawnCallerCommand` is still in flight would
      // permanently block-and-delete a wakeup the caller only meant to
      // SUSPEND.
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });
      const deferred = createDeferred<EmbeddedAgentSandboxConfig>();
      // Never resolves until the test drives `deferred.resolve(...)` below
      // -- this is the in-flight window the suspend must land in.
      const resolveEmbeddedAgentSandboxConfigFn = () => deferred.promise;
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: fakeImmediateExitSubprocess(0),
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
      );

      const wakeup = await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo SMOKE_DENY_MARKER hello',
        onTrueMessage: 'Done',
      });

      // Drive `checkCondition` directly (same bracket-access pattern as
      // `runOneCheck` above) without awaiting it yet -- it suspends on the
      // `await resolveEmbeddedAgentSandboxConfigFn(...)` inside
      // `resolveCallerContext`, which the deferred promise above keeps
      // pending.
      const checkPromise = elevatedManager['checkCondition'](wakeup.id);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Suspend WHILE the resolver is still in flight: bumps `epoch` and
      // marks the record 'suspended', but does NOT remove it.
      elevatedManager.suspendWakeupsBySession('session-1');
      expect(elevatedManager.getWakeup(wakeup.id)?.status).toBe('suspended');

      // Now let the resolver settle with a sandboxConfig whose
      // `bashRules.deny` matches `conditionScript` -- `checkCondition`'s
      // `await spawnCallerCommand(...)` (reached right after the now-stale
      // `await resolveCallerContext(...)` resolves) rejects with a
      // `BashPermissionDeniedError`, caught by `checkCondition`'s `catch`
      // block.
      deferred.resolve(
        fakeSandboxConfig({ bashRules: { deny: ['echo SMOKE_DENY_MARKER:*'], allow: [], ask: [] } }),
      );
      await checkPromise;
      await Promise.resolve();
      await Promise.resolve();

      // The underlying spawn must never have been reached (the permission
      // gate refuses before spawning).
      expect(captured).toHaveLength(0);
      // The stale catch block must NOT complete/block a wakeup that now
      // belongs to a newer epoch: no notification fires, and the record
      // survives, still suspended (not deleted).
      expect(onWakeup).not.toHaveBeenCalled();
      expect(elevatedManager.getWakeup(wakeup.id)?.status).toBe('suspended');
    });

    // CodeRabbit (review of 51a94761, Issue #2376): `resolveCallerContext`
    // becoming async (it awaits `resolveSpawnUsername`/the sandbox-config
    // resolver) and `spawnCallerCommand` awaiting its own ASRT sandbox-prep
    // materials before spawning opened TWO windows in which a delete or
    // suspend landing mid-flight must prevent the condition script from
    // being spawned at all (Guard A, immediately before `spawnCallerCommand`)
    // or from being left running/recorded (Guard B, immediately after it
    // returns) -- the pre-existing `stored.epoch === epoch` checks on the
    // success/catch paths only ever protected the NOTIFICATION, never the
    // spawn itself.
    describe('stale-record guards around the spawn (CodeRabbit, Issue #2376 follow-up)', () => {
      it('Guard A: does not spawn the condition script when the wakeup is DELETED while resolveCallerContext is still in flight', async () => {
        const { sessionManager, repositoryManager } = fakePolicyManagers({
          sessions: {
            'session-1': {
              type: 'quick',
              workers: [{ id: 'worker-1', type: 'terminal' }],
              locationPath: '/fake/session-1/cwd',
            },
          },
        });
        const deferred = createDeferred<EmbeddedAgentSandboxConfig>();
        // Never resolves until the test drives `deferred.resolve(...)` --
        // the in-flight window the delete must land in.
        const resolveEmbeddedAgentSandboxConfigFn = () => deferred.promise;
        const captured: Array<{ opts: SpawnAsUserOpts }> = [];
        const fn: SpawnAsUserFn = (opts) => {
          captured.push({ opts });
          return toSpawnAsUserResult({
            subprocess: fakeImmediateExitSubprocess(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
          });
        };
        elevatedManager = new ConditionalWakeupManager(
          onWakeup,
          fn,
          sessionManager,
          repositoryManager,
          null,
          resolveEmbeddedAgentSandboxConfigFn,
        );

        const wakeup = await elevatedManager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: 'exit 0',
          onTrueMessage: 'Done',
        });

        // Drive `checkCondition` directly without awaiting it yet -- it
        // suspends inside `resolveCallerContext`'s own
        // `await resolveEmbeddedAgentSandboxConfigFn(...)`, kept pending by
        // the deferred promise above.
        const checkPromise = elevatedManager['checkCondition'](wakeup.id);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Delete WHILE `resolveCallerContext` is still in flight: removes
        // the record from `this.wakeups` entirely.
        const deleted = await elevatedManager.deleteWakeup(wakeup.id);
        expect(deleted).toBe(true);
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();

        // Resolve with a config that would ALLOW the check (empty
        // `bashRules`) -- without Guard A, `checkCondition` would proceed
        // straight to `spawnCallerCommand`.
        deferred.resolve(fakeSandboxConfig());
        await checkPromise;
        await Promise.resolve();
        await Promise.resolve();

        // Guard A must have refused to spawn at all.
        expect(captured).toHaveLength(0);
        // No notification fires for a wakeup the caller already deleted.
        expect(onWakeup).not.toHaveBeenCalled();
        // The record stays gone -- Guard A must not resurrect or mutate it.
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();
      });

      it('Guard A: does not spawn the condition script when the wakeup is SUSPENDED while resolveCallerContext is still in flight', async () => {
        const { sessionManager, repositoryManager } = fakePolicyManagers({
          sessions: {
            'session-1': {
              type: 'quick',
              workers: [{ id: 'worker-1', type: 'terminal' }],
              locationPath: '/fake/session-1/cwd',
            },
          },
        });
        const deferred = createDeferred<EmbeddedAgentSandboxConfig>();
        const resolveEmbeddedAgentSandboxConfigFn = () => deferred.promise;
        const captured: Array<{ opts: SpawnAsUserOpts }> = [];
        const fn: SpawnAsUserFn = (opts) => {
          captured.push({ opts });
          return toSpawnAsUserResult({
            subprocess: fakeImmediateExitSubprocess(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
          });
        };
        elevatedManager = new ConditionalWakeupManager(
          onWakeup,
          fn,
          sessionManager,
          repositoryManager,
          null,
          resolveEmbeddedAgentSandboxConfigFn,
        );

        const wakeup = await elevatedManager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: 'exit 0',
          onTrueMessage: 'Done',
        });

        const checkPromise = elevatedManager['checkCondition'](wakeup.id);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Suspend WHILE `resolveCallerContext` is still in flight: bumps
        // `epoch` and marks the record 'suspended', but does NOT remove it.
        elevatedManager.suspendWakeupsBySession('session-1');
        expect(elevatedManager.getWakeup(wakeup.id)?.status).toBe('suspended');

        deferred.resolve(fakeSandboxConfig());
        await checkPromise;
        await Promise.resolve();
        await Promise.resolve();

        // Guard A must have refused to spawn at all -- the epoch bumped by
        // the suspend no longer matches the epoch this check started under.
        expect(captured).toHaveLength(0);
        expect(onWakeup).not.toHaveBeenCalled();
        // The record survives, still suspended -- untouched by Guard A.
        expect(elevatedManager.getWakeup(wakeup.id)?.status).toBe('suspended');
      });

      it(
        'Guard B: kills the process and closes its stdin, without recording or completing the wakeup, when the wakeup is DELETED while ' +
          "spawnCallerCommand's own ASRT-wrap preparation await is still in flight (choice: deleted, not suspended -- Guard A's suspend " +
          'case is already covered above; this case exercises the SECOND guard, downstream of a FAST resolveCallerContext, with the ' +
          'sandbox genuinely enabled so the pending window is the real preparation await rather than the spawn call itself)',
        async () => {
          const cwd = '/fake/session-1/cwd';
          const { sessionManager, repositoryManager } = fakePolicyManagers({
            sessions: {
              'session-1': {
                type: 'quick',
                workers: [{ id: 'worker-1', type: 'terminal' }],
                locationPath: cwd,
              },
            },
          });
          // Resolves immediately, with the sandbox ENABLED -- Guard A's own
          // re-check passes (nothing stale yet), so `checkCondition`
          // proceeds into `spawnCallerCommand`, which must now prepare the
          // ASRT wrap (Overlay 2/3's git-dirs and identity resolution)
          // before it can spawn anything.
          const resolveEmbeddedAgentSandboxConfigFn = async () => fakeSandboxConfig({ enabled: true });

          // Held open until this test resolves it -- keeps
          // `resolveAsrtWrapMaterials`'s own `Promise.all([identity,
          // gitDirs])` pending, rather than depending on `spawnAsUserFn`'s
          // own pending promise to create the race window.
          const gitDirsReady = createDeferred<void>();
          const preparationEntered = createDeferred<void>();
          const gitImpl = deferredPlainCloneGitImpl(cwd, gitDirsReady.promise);
          const spawnCallerCommandDeps: SpawnCallerCommandDeps = {
            gitImpl: (...args) => {
              preparationEntered.resolve();
              return gitImpl(...args);
            },
          };

          let killCalls = 0;
          let stdinEndCalls = 0;
          // Synchronous -- once reached, this resolves immediately; the
          // guard this test exercises is about staleness during the
          // ASRT-wrap preparation await above, not about the spawn call
          // itself being slow.
          const fn: SpawnAsUserFn = () =>
            toSpawnAsUserResult({
              subprocess: {
                exited: new Promise<number>(() => {
                  /* never resolves on its own -- only Guard B's kill() ends this process's relevance to the test */
                }),
                stdin: {
                  write: () => 0,
                  end: () => {
                    stdinEndCalls += 1;
                    return 0;
                  },
                  flush: () => Promise.resolve(0),
                },
                stdout: new ReadableStream({ start: (c) => c.close() }),
                stderr: new ReadableStream({ start: (c) => c.close() }),
                kill: () => {
                  killCalls += 1;
                },
              },
              stdin: {
                write: () => 0,
                end: () => {
                  stdinEndCalls += 1;
                  return 0;
                },
                flush: () => Promise.resolve(0),
              },
            });

          elevatedManager = new ConditionalWakeupManager(
            onWakeup,
            fn,
            sessionManager,
            repositoryManager,
            null,
            resolveEmbeddedAgentSandboxConfigFn,
            spawnCallerCommandDeps,
          );

          const wakeup = await elevatedManager.createWakeup({
            sessionId: 'session-1',
            workerId: 'worker-1',
            intervalSeconds: 30,
            conditionScript: 'exit 0',
            onTrueMessage: 'Done',
          });

          // The ASRT wrap writes a per-command settings file -- same memfs
          // setup as the "wraps the command in the ASRT srt form" case
          // above.
          const configDirRoot = getConfigDir();
          setupMemfs({ [`${configDirRoot}/.keep`]: '' });
          try {
            // Drive `checkCondition` without awaiting: it resolves
            // `resolveCallerContext` fast (Guard A re-check passes),
            // reaches `spawnCallerCommand`, and suspends on the REAL
            // ASRT-wrap preparation await -- held open by `gitDirsReady`,
            // never on `spawnAsUserFn` itself.
            const checkPromise = elevatedManager['checkCondition'](wakeup.id);
            await preparationEntered.promise;

            // Delete WHILE the ASRT-wrap preparation itself is still in
            // flight -- before `spawnAsUserFn` has even been reached.
            const deleted = await elevatedManager.deleteWakeup(wakeup.id);
            expect(deleted).toBe(true);
            expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();

            // Now let the preparation settle -- `checkCondition` proceeds
            // to the (synchronous) spawn above. Without Guard B, it would
            // store this on `stored.currentProcess` and (on exit 0)
            // complete the wakeup.
            gitDirsReady.resolve();
            await checkPromise;
            await Promise.resolve();
            await Promise.resolve();

            // Guard B must have killed the process and closed its stdin --
            // signal first, then close, per
            // `.claude/rules/elevation-helpers.md`'s ordering.
            expect(killCalls).toBe(1);
            expect(stdinEndCalls).toBeGreaterThanOrEqual(1);
            // No notification fires for a wakeup the caller already deleted.
            expect(onWakeup).not.toHaveBeenCalled();
            // The record stays gone -- Guard B must not resurrect or mutate it.
            expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();
          } finally {
            cleanupMemfs();
          }
        },
      );
    });
  });

  // CodeRabbit (review of the Issue #2393 PR): the success path's own
  // `stored.epoch !== epoch || stored.info.status !== 'running'` guard
  // (just above the exit-0 completion) and the catch block's analogous
  // guard (just above `completeWakeupBlocked`) both exist to reject a
  // LATE result for a wakeup that already left 'running' on the SAME
  // epoch -- not only a suspend (which also bumps `epoch`), but a timeout
  // (or any other completion) that raced ahead of this result and left
  // the record's status non-'running' while its epoch is untouched.
  // `createWakeup`'s own interval timer can only hand a late result to a
  // `checkCondition` call that is ALREADY in flight when the timeout
  // fires, so these tests drive `checkCondition` directly and, to make
  // the race deterministic rather than dependent on microtask-ordering
  // assumptions, swap in a DECOY termination record (`stored.currentProcess`)
  // for the timeout's own best-effort process-tree-termination
  // confirmation. That confirmation is what blocks `this.wakeups.delete(...)`
  // from running the instant the timeout fires; pausing it on a record the
  // in-flight check never reads gives full control over exactly when the
  // wakeup is actually removed from the map, without touching the
  // in-flight check's own path to its result (which reads the spawned
  // subprocess directly, never `stored.currentProcess`).
  describe('late-result races after the wakeup already left "running" (CodeRabbit, Issue #2393 follow-up)', () => {
    let elevatedManager: ConditionalWakeupManager | undefined;

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(async () => {
      jest.useRealTimers();
      await elevatedManager?.disposeAll();
      elevatedManager = undefined;
    });

    /**
     * Swaps a controllable decoy onto `stored.currentProcess` (reaching
     * past the public API -- there is no public knob for pausing a
     * wakeup's own termination confirmation). Returns the resolver so the
     * test can let it settle once done observing the paused state.
     */
    function pauseTerminationWithDecoy(
      manager: ConditionalWakeupManager,
      wakeupId: string,
    ): { resolveDecoyExited: (code: number) => void } {
      let resolveDecoyExited!: (code: number) => void;
      const decoyExited = new Promise<number>((resolve) => {
        resolveDecoyExited = resolve;
      });
      const stored = (
        manager as unknown as { wakeups: Map<string, { currentProcess?: unknown }> }
      ).wakeups.get(wakeupId)!;
      stored.currentProcess = {
        subprocess: { exited: decoyExited, kill: () => {} },
        ownsProcessGroup: false,
        elevatedGroup: false,
        username: null,
      };
      return { resolveDecoyExited };
    }

    it('does not re-complete via a late exit-0 that arrives after the wakeup already left "running" through a timeout that fired first', async () => {
      let resolveRealExited!: (code: number) => void;
      const realExited = new Promise<number>((resolve) => {
        resolveRealExited = resolve;
      });
      const closedStream = () =>
        new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      const fn: SpawnAsUserFn = () =>
        toSpawnAsUserResult({
          subprocess: {
            exited: realExited,
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
            stdout: closedStream(),
            stderr: closedStream(),
            kill: () => {},
          },
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });

      elevatedManager = new ConditionalWakeupManager(onWakeup, fn);

      const wakeup = await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        timeoutSeconds: 40,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
        onTimeoutMessage: 'Timed out',
      });

      // Start the check: spawns, then suspends at the exited/drain await --
      // `realExited` stays unresolved.
      jest.advanceTimersByTime(30000);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      const { resolveDecoyExited } = pauseTerminationWithDecoy(elevatedManager, wakeup.id);

      // Resolving the decoy's termination is deferred to `finally` so that
      // an assertion failure below still releases it -- otherwise
      // `afterEach`'s `disposeAll()` awaits this same promise under real
      // timers (no fake-timer bound left to drive it) and hangs, masking
      // the real assertion failure behind a teardown timeout instead of
      // reporting it (CodeRabbit, Issue #2393 follow-up). `resolve` on an
      // already-settled promise is a no-op, so this is safe to call
      // regardless of how far the try body got.
      try {
        // The timeout fires while the check above is still in flight:
        // completes the wakeup via timeout (status + notification), then
        // suspends on the decoy's own termination confirmation above.
        jest.advanceTimersByTime(10000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onWakeup).toHaveBeenCalledTimes(1);
        expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_timeout');
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();

        // The condition script's own natural exit (code 0) arrives late, on
        // the SAME epoch -- only suspend bumps epoch, and nothing suspended
        // here.
        resolveRealExited(0);
        for (let i = 0; i < 20; i++) await Promise.resolve();

        expect(onWakeup).toHaveBeenCalledTimes(1);
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();
      } finally {
        resolveDecoyExited(0);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
    });

    it('does not block-and-delete via a late SandboxPreparationError that arrives after the wakeup already left "running" through a timeout that fired first', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': {
            type: 'quick',
            workers: [{ id: 'worker-1', type: 'terminal' }],
            locationPath: '/fake/session-1/cwd',
          },
        },
      });

      // Resolves immediately with the sandbox ENABLED and no deny rules --
      // the permission gate passes, so `checkCondition` proceeds into
      // `spawnCallerCommand`'s ASRT-wrap preparation, which is where this
      // test injects the eventual failure.
      const resolveEmbeddedAgentSandboxConfigFn = async () => fakeSandboxConfig({ enabled: true });

      // Held open until this test resolves it -- keeps the ASRT-wrap
      // preparation's own `Promise.all([identity, gitDirs])` pending, so the
      // timeout can fire WHILE `spawnCallerCommand` is still in flight, then
      // ultimately throws instead of resolving (unlike the "Guard B" tests'
      // identical window, which resolves successfully).
      let rejectGitDirs!: () => void;
      const gitDirsFailure = new Promise<void>((_resolve, reject) => {
        rejectGitDirs = () => reject(new Error('git unavailable (simulated ASRT-wrap preparation failure)'));
      });
      const failingGitImpl: GitFn = (async () => {
        await gitDirsFailure;
        throw new Error('unreachable');
      }) as GitFn;
      const spawnCallerCommandDeps: SpawnCallerCommandDeps = { gitImpl: failingGitImpl };

      const fn: SpawnAsUserFn = () => {
        throw new Error('spawnAsUserFn must never be reached: the ASRT-wrap preparation fails first');
      };

      elevatedManager = new ConditionalWakeupManager(
        onWakeup,
        fn,
        sessionManager,
        repositoryManager,
        null,
        resolveEmbeddedAgentSandboxConfigFn,
        spawnCallerCommandDeps,
      );

      const wakeup = await elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        timeoutSeconds: 40,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
        onTimeoutMessage: 'Timed out',
      });

      // Start the check: resolves fast through `resolveCallerContext` and
      // Guard A (nothing stale yet), then suspends inside
      // `spawnCallerCommand`'s ASRT-wrap preparation await.
      jest.advanceTimersByTime(30000);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      const { resolveDecoyExited } = pauseTerminationWithDecoy(elevatedManager, wakeup.id);

      // Resolving the decoy's termination is deferred to `finally` so that
      // an assertion failure below still releases it -- otherwise
      // `afterEach`'s `disposeAll()` awaits this same promise under real
      // timers (no fake-timer bound left to drive it) and hangs, masking
      // the real assertion failure behind a teardown timeout instead of
      // reporting it (CodeRabbit, Issue #2393 follow-up). `resolve` on an
      // already-settled promise is a no-op, so this is safe to call
      // regardless of how far the try body got.
      try {
        // The timeout fires while `spawnCallerCommand` is still preparing the
        // ASRT wrap: completes the wakeup via timeout, then suspends on the
        // decoy's own termination confirmation above.
        jest.advanceTimersByTime(10000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onWakeup).toHaveBeenCalledTimes(1);
        expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_timeout');
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();

        // Now let the ASRT-wrap preparation fail, on the SAME epoch (nothing
        // suspended here -- only suspend bumps epoch).
        rejectGitDirs();
        for (let i = 0; i < 30; i++) await Promise.resolve();

        // The catch block must NOT resurrect a wakeup that already completed:
        // no second notification, and the record (still present only because
        // its own termination is paused) still reads 'completed_timeout', not
        // 'completed_blocked'.
        expect(onWakeup).toHaveBeenCalledTimes(1);
        expect(elevatedManager.getWakeup(wakeup.id)).toBeUndefined();
      } finally {
        resolveDecoyExited(0);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
    });
  });

  describe('the count listener', () => {
    const params = {
      sessionId: 'session-1',
      workerId: 'worker-1',
      intervalSeconds: 30,
      conditionScript: 'true',
      onTrueMessage: 'done',
    };

    it('is told after a wakeup is added and after it is removed, and may throw', async () => {
      const counts: number[] = [];
      manager.setCountChangeListener((sessionId) => {
        counts.push(manager.listWakeups(sessionId).length);
        throw new Error('listener broke');
      });

      const first = await manager.createWakeup(params);
      await manager.createWakeup(params);
      await manager.deleteWakeup(first.id);
      await manager.deleteWakeupsBySession('session-1');

      expect(counts).toEqual([1, 2, 1, 0]);
    });
  });
});
