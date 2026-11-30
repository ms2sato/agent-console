import { describe, it, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import {
  ConditionalWakeupManager,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  MAX_WAKEUPS_PER_SESSION,
} from '../conditional-wakeup-manager.js';
import type {
  SpawnAsUserFn,
  SpawnAsUserOpts,
} from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type {
  EmbeddedToolPolicySessionManager,
  EmbeddedToolPolicyRepositoryManager,
  EmbeddedToolPolicySession,
  EmbeddedToolPolicyRepository,
} from '../../mcp/mcp-tool-policy.js';

function fakePolicyManagers(opts: {
  sessions?: Record<string, EmbeddedToolPolicySession>;
  repositories?: Record<string, EmbeddedToolPolicyRepository>;
}): { sessionManager: EmbeddedToolPolicySessionManager; repositoryManager: EmbeddedToolPolicyRepositoryManager } {
  const sessions = opts.sessions ?? {};
  const repositories = opts.repositories ?? {};
  return {
    sessionManager: { getSession: (id) => sessions[id] },
    repositoryManager: { getRepository: (id) => repositories[id] },
  };
}

describe('ConditionalWakeupManager', () => {
  let manager: ConditionalWakeupManager;
  let onWakeup: ReturnType<typeof mock>;

  beforeEach(() => {
    onWakeup = mock(() => {});
    manager = new ConditionalWakeupManager(onWakeup);
  });

  afterEach(() => {
    manager.disposeAll();
  });

  describe('createWakeup', () => {
    it('should return ConditionalWakeupInfo with correct fields', () => {
      const wakeup = manager.createWakeup({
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

    it('should accept optional timeout parameters', () => {
      const wakeup = manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test condition met!',
      });

      expect(wakeup.timeoutSeconds).toBeUndefined();
      expect(wakeup.onTimeoutMessage).toBeUndefined();
    });

    it('should throw when interval is below minimum', () => {
      expect(() =>
        manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MIN_INTERVAL_SECONDS - 1,
          conditionScript: 'echo "test"',
          onTrueMessage: 'Too fast!',
        }),
      ).toThrow();
    });

    it('should throw when interval exceeds maximum', () => {
      expect(() =>
        manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MAX_INTERVAL_SECONDS + 1,
          conditionScript: 'echo "test"',
          onTrueMessage: 'Too slow!',
        }),
      ).toThrow();
    });

    it('should accept the exact minimum interval', () => {
      const wakeup = manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: MIN_INTERVAL_SECONDS,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Min interval test',
      });
      expect(wakeup.intervalSeconds).toBe(MIN_INTERVAL_SECONDS);
    });

    it('should throw when session reaches the per-session wakeup limit', () => {
      for (let i = 0; i < MAX_WAKEUPS_PER_SESSION; i++) {
        manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: `echo "test-${i}"`,
          onTrueMessage: `Message ${i}`,
        });
      }

      expect(() =>
        manager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: 'echo "overflow"',
          onTrueMessage: 'One too many',
        }),
      ).toThrow();
    });
  });

  describe('deleteWakeup', () => {
    it('should return true and remove an existing wakeup', () => {
      const wakeup = manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test message',
      });

      const result = manager.deleteWakeup(wakeup.id);
      expect(result).toBe(true);
      expect(manager.getWakeup(wakeup.id)).toBeUndefined();
    });

    it('should return false for a non-existent wakeup', () => {
      const result = manager.deleteWakeup('non-existent-id');
      expect(result).toBe(false);
    });

    it('should cancel running wakeup', () => {
      const wakeup = manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "test"',
        onTrueMessage: 'Test message',
      });

      manager.deleteWakeup(wakeup.id);
      const retrieved = manager.getWakeup(wakeup.id);
      expect(retrieved).toBeUndefined();
    });
  });

  describe('getWakeup', () => {
    it('should return ConditionalWakeupInfo for an existing wakeup', () => {
      const created = manager.createWakeup({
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
    it('should list all wakeups when no sessionId filter is provided', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      const all = manager.listWakeups();
      expect(all).toHaveLength(2);
    });

    it('should filter by sessionId when provided', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      manager.createWakeup({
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
    it('should delete all wakeups for a session and return the count', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });
      manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "c"',
        onTrueMessage: 'Message C',
      });

      const deleted = manager.deleteWakeupsBySession('session-1');
      expect(deleted).toBe(2);
      expect(manager.listWakeups('session-1')).toEqual([]);
    });

    it('should not affect other sessions', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      manager.deleteWakeupsBySession('session-1');

      const remaining = manager.listWakeups();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sessionId).toBe('session-2');
    });
  });

  describe('disposeAll', () => {
    it('should clear all wakeups', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'echo "a"',
        onTrueMessage: 'Message A',
      });
      manager.createWakeup({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 30,
        conditionScript: 'echo "b"',
        onTrueMessage: 'Message B',
      });

      manager.disposeAll();

      expect(manager.listWakeups()).toEqual([]);
    });
  });

  describe('condition checking behavior', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    it('should not immediately call onWakeup when created', () => {
      manager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Condition met!',
      });

      expect(onWakeup).not.toHaveBeenCalled();
    });

    it('should call onWakeup when condition becomes true (exit 0)', async () => {
      manager.createWakeup({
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
        pid: 123,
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
      manager.createWakeup({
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
        pid: 123,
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
      manager.createWakeup({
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
        pid: 123,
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
      manager.createWakeup({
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
        pid: 123,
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
      const wakeup = manager.createWakeup({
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
        pid: 123,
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
      const wakeup = manager.createWakeup({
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
        pid: 123,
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
      const wakeup = manager.createWakeup({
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
          pid: 123 + spawnCalls.length,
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

    afterEach(() => {
      suspendManager.disposeAll();
      jest.useRealTimers();
    });

    const create = (overrides: Partial<Parameters<ConditionalWakeupManager['createWakeup']>[0]> = {}) =>
      suspendManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'check',
        onTrueMessage: 'true!',
        ...overrides,
      });

    it('stops spawning checks while suspended', async () => {
      create();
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

    it('reports status suspended with suspendedAt, and clears both on resume', () => {
      const wakeup = create();

      suspendManager.suspendWakeupsBySession('session-1');
      expect(suspendManager.getWakeup(wakeup.id)?.status).toBe('suspended');
      expect(suspendManager.getWakeup(wakeup.id)?.suspendedAt).toBe(new Date().toISOString());

      suspendManager.resumeWakeupsBySession('session-1');
      expect(suspendManager.getWakeup(wakeup.id)?.status).toBe('running');
      expect(suspendManager.getWakeup(wakeup.id)).not.toHaveProperty('suspendedAt');
    });

    it('kills an in-flight check and ignores its result even when it exits 0', async () => {
      const racing = makeControllableSpawn(0);
      suspendManager.disposeAll();
      suspendManager = new ConditionalWakeupManager(onWakeup, racing.fn);
      create();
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
      suspendManager.disposeAll();
      suspendManager = new ConditionalWakeupManager(onWakeup, stuckFn);
      create();
      jest.advanceTimersByTime(30000);
      await settle();
      expect(hanging.spawns).toHaveLength(1);

      suspendManager.suspendWakeupsBySession('session-1');
      suspendManager.resumeWakeupsBySession('session-1');
      await settle();

      expect(hanging.spawns).toHaveLength(2);
    });

    it('freezes the timeout: 100 s timeout, suspend at 30 s, resume at 1000 s -> times out at resume + 70 s', async () => {
      create({ timeoutSeconds: 100, intervalSeconds: 3600, onTimeoutMessage: 'timed out' });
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

    it('times out on the next tick when no timeout wait remained', () => {
      create({ timeoutSeconds: 100, intervalSeconds: 3600 });
      jest.setSystemTime(Date.now() + 200000);
      suspendManager.suspendWakeupsBySession('session-1');

      suspendManager.resumeWakeupsBySession('session-1');
      expect(onWakeup).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_timeout');
    });

    it('runs one check immediately on resume, then at the interval', async () => {
      create();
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
      create();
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
      create();
      suspendManager.suspendWakeupsBySession('session-1');

      suspendManager.resumeWakeupsBySession('session-1');
      await settle();
      fake.spawns[0]?.exit(1);
      await settle();

      expect(onWakeup).not.toHaveBeenCalled();
      expect(suspendManager.listWakeups('session-1')[0]?.status).toBe('running');
    });

    it('counts suspended wakeups toward the per-session cap', () => {
      for (let i = 0; i < MAX_WAKEUPS_PER_SESSION; i++) {
        create({ conditionScript: `check-${i}` });
      }
      suspendManager.suspendWakeupsBySession('session-1');

      expect(() => create({ conditionScript: 'overflow' })).toThrow();
    });

    it('is idempotent: suspending twice keeps the first timeout measurement; resuming a running wakeup is a no-op', async () => {
      create({ timeoutSeconds: 100, intervalSeconds: 3600 });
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
      create({ sessionId: 'session-2' });
      create();

      suspendManager.suspendWakeupsBySession('session-1');
      jest.advanceTimersByTime(30000);
      await settle();

      expect(suspendManager.listWakeups('session-2')[0]?.status).toBe('running');
      expect(fake.spawns).toHaveLength(1);
    });

    it('deleteWakeupsBySession removes suspended wakeups', () => {
      create();
      suspendManager.suspendWakeupsBySession('session-1');

      expect(suspendManager.deleteWakeupsBySession('session-1')).toBe(1);
      expect(suspendManager.listWakeups()).toEqual([]);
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

    afterEach(() => {
      elevatedManager?.disposeAll();
      elevatedManager = undefined;
      manager.disposeAll();
      jest.useRealTimers();
    });

    it('passes requestUsername=undefined as null username to spawnAsUserFn (no elevation)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 1);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      elevatedManager.createWakeup({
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

      elevatedManager.createWakeup({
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

      elevatedManager.createWakeup({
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

      elevatedManager.createWakeup({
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
        // Three microtask flushes per tick: spawn -> drain stdout/stderr ->
        // exit. With all promises already resolved a single flush would
        // suffice, but more is harmless and keeps the test robust against
        // future internal changes.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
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

      elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'read -t 5 line; exit 1',
        onTrueMessage: 'Done',
      });

      // First tick: spawn -> stdin.end() must fire before exit await.
      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(fake.stdinEndCalls.count).toBe(1);

      // Second tick: a fresh spawn -> another stdin.end() must fire.
      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(2);
      expect(fake.stdinEndCalls.count).toBe(2);
    });

    it('triggers onWakeup with the resolved message when the elevated condition exits 0', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured, 0);
      elevatedManager = new ConditionalWakeupManager(onWakeup, fake.fn);

      elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'gh pr view 1 --jq .mergeStateStatus | grep -q CLEAN',
        onTrueMessage: 'PR ready',
        requestUsername: 'alice',
      });

      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBe('alice');
      expect(onWakeup).toHaveBeenCalledTimes(1);
      const call = onWakeup.mock.calls[0][0];
      expect(call.onTrueMessage).toBe('PR ready');
      expect(call.status).toBe('completed_true');
    });
  });

  // Issue #2333: the caller-command gateway's `context` is logged only, but
  // the manager's own `resolveCallerContext` (re-run on every check, not
  // cached from createWakeup time) must integrate without breaking the
  // existing spawn call -- in either shape (deps present vs. absent).
  describe('caller-context resolution (Issue #2333)', () => {
    let elevatedManager: ConditionalWakeupManager | undefined;

    /**
     * `resolveCallerContext` is private, in-memory only, with no other
     * public surface -- same reach pattern as
     * `embedded-agent-worker-service.test.ts`'s `getRuntimesForTest`
     * (TS `private`, not `#private`, so bracket access is typed).
     */
    function resolveContextForTest(
      manager: ConditionalWakeupManager,
      sessionId: string,
      workerId: string,
    ): import('../caller-command-execution.js').CallerCommandContext {
      return manager['resolveCallerContext'](sessionId, workerId);
    }

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      elevatedManager?.disposeAll();
      elevatedManager = undefined;
      jest.useRealTimers();
    });

    async function runOneCheck(m: ConditionalWakeupManager, sessionId: string, workerId: string): Promise<void> {
      m.createWakeup({
        sessionId,
        workerId,
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
      });
      jest.advanceTimersByTime(30000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    it('still spawns and completes when sessionManager/repositoryManager are omitted (fallback placeholder)', async () => {
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: {
            exited: Promise.resolve(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
            stdout: new ReadableStream({ start: (c) => c.close() }),
            stderr: new ReadableStream({ start: (c) => c.close() }),
            kill: () => {},
          },
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(onWakeup, fn);

      await runOneCheck(elevatedManager, 'session-1', 'worker-1');

      expect(captured).toHaveLength(1);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
      // The periodic recheck never resolves a sandbox config or Bash
      // permission rules of its own -- only run_process's MCP handler
      // threads either (Issue #2348 defers this call site to #2334,
      // same as sandboxConfig).
      const context = resolveContextForTest(elevatedManager, 'session-1', 'worker-1');
      expect(context.sandboxConfig).toBeNull();
      expect(context.bashRules).toBeNull();
    });

    it('still spawns and completes when sessionManager/repositoryManager ARE provided (embedded + designated orchestrator)', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({
        sessions: {
          'session-1': { type: 'worktree', repositoryId: 'repo-1', workers: [{ id: 'worker-1', type: 'embedded-agent' }] },
        },
        repositories: { 'repo-1': { orchestratorSessionIds: ['session-1'] } },
      });
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: {
            exited: Promise.resolve(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
            stdout: new ReadableStream({ start: (c) => c.close() }),
            stderr: new ReadableStream({ start: (c) => c.close() }),
            kill: () => {},
          },
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(onWakeup, fn, sessionManager, repositoryManager);

      await runOneCheck(elevatedManager, 'session-1', 'worker-1');

      expect(captured).toHaveLength(1);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      expect(onWakeup.mock.calls[0]?.[0].status).toBe('completed_true');
      const context = resolveContextForTest(elevatedManager, 'session-1', 'worker-1');
      expect(context.callerKind).toBe('embedded-agent');
      expect(context.isDesignatedOrchestrator).toBe(true);
      // The periodic recheck never resolves a sandbox config or Bash
      // permission rules of its own -- only run_process's MCP handler
      // threads either (Issue #2348 defers this call site to #2334).
      expect(context.sandboxConfig).toBeNull();
      expect(context.bashRules).toBeNull();
    });

    it('still spawns and completes when sessionManager/repositoryManager are provided but resolve to nothing (unknown session)', async () => {
      const { sessionManager, repositoryManager } = fakePolicyManagers({});
      const captured: Array<{ opts: SpawnAsUserOpts }> = [];
      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess: {
            exited: Promise.resolve(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
            stdout: new ReadableStream({ start: (c) => c.close() }),
            stderr: new ReadableStream({ start: (c) => c.close() }),
            kill: () => {},
          },
          stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
        });
      };
      elevatedManager = new ConditionalWakeupManager(onWakeup, fn, sessionManager, repositoryManager);

      await runOneCheck(elevatedManager, 'unknown-session', 'unknown-worker');

      expect(captured).toHaveLength(1);
      expect(onWakeup).toHaveBeenCalledTimes(1);
      const context = resolveContextForTest(elevatedManager, 'unknown-session', 'unknown-worker');
      expect(context.sandboxConfig).toBeNull();
      expect(context.bashRules).toBeNull();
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

      const trackingOnWakeup = mock(() => {
        order.push('wakeup-called');
      });
      const elevatedManager = new ConditionalWakeupManager(trackingOnWakeup, slowSpawnAsUserFn);

      elevatedManager.createWakeup({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
      });

      // Fire the interval tick: `checkCondition` runs synchronously up to
      // its `await spawnCallerCommand(...)`, which invokes the fake
      // (`spawn-invoked`) and then suspends on the fake's own nested
      // `setTimeout`, not yet resolved.
      jest.advanceTimersByTime(30000);
      expect(order).toEqual(['spawn-invoked']);

      // Fire the fake's nested delay, then drain the microtasks that carry
      // `checkCondition`'s remaining `await`s (the resolved spawn result,
      // `subprocess.exited`, and `completeWakeup`'s call to `onWakeup`).
      jest.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(captured).toHaveLength(1);
      // `wakeup-called` only appears AFTER `spawn-resolved` -- proving
      // `checkCondition` actually waited on the async result rather than
      // reading a pending Promise's (undefined) `stdin` and silently
      // failing inside its own `catch` block.
      expect(order).toEqual(['spawn-invoked', 'spawn-resolved', 'wakeup-called']);
      expect(trackingOnWakeup).toHaveBeenCalledTimes(1);

      elevatedManager.disposeAll();
    });
  });
});