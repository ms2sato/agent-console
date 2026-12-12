import { describe, it, expect, mock, spyOn, beforeEach, afterEach, type Mock } from 'bun:test';
import {
  InteractiveProcessManager,
  MAX_PROCESSES_PER_SESSION,
  DEFAULT_PROCESS_TIMEOUT_SECONDS,
  type ProcessOutputCallback,
  type ProcessExitCallback,
  type ProcessResponseCallback,
} from '../interactive-process-manager.js';
import type { RunAsUserOpts, RunAsUserResult, runAsUser } from '../privilege-elevation.js';
import type {
  SpawnAsUserFn,
  SpawnAsUserOpts,
} from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { CallerCommandContext } from '../caller-command-execution.js';

/**
 * Shared caller-command context for `runProcess` tests (Issue #2333). The
 * gateway only logs `context`; it has no bearing on the elevated/
 * non-elevated branching or any assertion in this file, so a single fixed
 * value is spread into every call site's params.
 */
const TEST_CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: 'session-1',
  isDesignatedOrchestrator: false,
  sandboxConfig: null,
  bashRules: null,
};

// The suite below pins the routing contract (output and exit arrive through the
// callbacks), so its processes opt out of the inline window; the inline window
// has its own describe at the end of the file.
const NO_INLINE = { inlineWindowMs: 0, context: TEST_CONTEXT } as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await sleep(20);
  }
  expect(condition()).toBe(true);
}

describe('InteractiveProcessManager', () => {
  let manager: InteractiveProcessManager;
  let onOutput: Mock<ProcessOutputCallback>;
  let onExit: ReturnType<typeof mock>;
  let onResponse: Mock<ProcessResponseCallback>;
  let mockInjectPtyMessage: ReturnType<typeof mock>;
  let mockWritePtyData: ReturnType<typeof mock>;

  beforeEach(() => {
    onOutput = mock<ProcessOutputCallback>(() => {});
    onExit = mock(() => {});
    onResponse = mock<ProcessResponseCallback>(() => {});
    mockInjectPtyMessage = mock(() => true);
    mockWritePtyData = mock(() => true);
    manager = new InteractiveProcessManager(
      onOutput,
      onExit,
      {
        injectPtyMessage: mockInjectPtyMessage,
        writePtyData: mockWritePtyData,
      },
      onResponse,
    );
  });

  afterEach(() => {
    manager.disposeAll();
  });

  describe('runProcess', () => {
    it('should return InteractiveProcessInfo with correct fields', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hello',
      });

      expect(process.id).toBeString();
      expect(process.id.length).toBeGreaterThan(0);
      expect(process.sessionId).toBe('session-1');
      expect(process.workerId).toBe('worker-1');
      expect(process.command).toBe('echo hello');
      expect(process.status).toBe('running');
      expect(process.startedAt).toBeString();
    });

    it('should default outputMode to "pty" when omitted', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hello',
      });

      expect(process.outputMode).toBe('pty');
    });

    it('should propagate explicit outputMode "pty"', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hello',
        outputMode: 'pty',
      });

      expect(process.outputMode).toBe('pty');
    });

    it('should propagate explicit outputMode "message"', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hello',
        outputMode: 'message',
      });

      expect(process.outputMode).toBe('message');
    });

    it('should expose outputMode on subsequent getProcess and listProcesses queries', async () => {
      const created = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
        outputMode: 'message',
      });

      expect(manager.getProcess(created.id)?.outputMode).toBe('message');
      const listed = manager.listProcesses('session-1');
      expect(listed[0]?.outputMode).toBe('message');
    });

    it('should throw when session reaches the per-session process limit', async () => {
      for (let i = 0; i < MAX_PROCESSES_PER_SESSION; i++) {
        await manager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: `sleep 60`,
        });
      }

      expect(
        manager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        }),
      ).rejects.toThrow();
    });

    it('should allow processes in different sessions independently', async () => {
      for (let i = 0; i < MAX_PROCESSES_PER_SESSION; i++) {
        await manager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });
      }

      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });
      expect(process.sessionId).toBe('session-2');
    });

    it('rejects the second of two OVERLAPPING runProcess calls that would together exceed the per-session limit (Issue #2353 CodeRabbit review: TOCTOU)', async () => {
      // One slot below the limit, filled sequentially (each fully inserted
      // before the next starts).
      for (let i = 0; i < MAX_PROCESSES_PER_SESSION - 1; i++) {
        await manager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });
      }

      // Two more calls fired WITHOUT awaiting between them: `runProcess` is
      // an `async function`, so each call's synchronous prefix (the limit
      // check) runs to completion before either call's first `await`
      // (`spawnCallerCommand`) actually suspends it -- calling both inside
      // the same `Promise.allSettled([...])` array literal reproduces
      // exactly the overlap this reservation exists to close, regardless
      // of how fast spawnCallerCommand itself resolves. Without the
      // reservation, BOTH calls read the same pre-insertion
      // `sessionProcessCount` and both pass the check, letting the session
      // exceed MAX_PROCESSES_PER_SESSION.
      const results = await Promise.allSettled([
        manager.runProcess({ ...NO_INLINE, sessionId: 'session-1', workerId: 'worker-1', command: 'sleep 60' }),
        manager.runProcess({ ...NO_INLINE, sessionId: 'session-1', workerId: 'worker-1', command: 'sleep 60' }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0]!.reason)).toContain(`max ${MAX_PROCESSES_PER_SESSION}`);

      // The session never exceeds the limit -- not just "one call was
      // rejected", but the actual running count stays exactly at the cap.
      expect(manager.listProcesses('session-1').filter((p) => p.status === 'running')).toHaveLength(
        MAX_PROCESSES_PER_SESSION,
      );
    });

    it('should run process in specified cwd when provided', async () => {
      // Use the real current directory as cwd to avoid memfs/symlink issues in CI
      const cwd = process.cwd();

      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'pwd',
        cwd,
      });

      // Poll until output is received (CI can be slower than 500ms)
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (onOutput.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(onOutput).toHaveBeenCalled();
      const [, output] = onOutput.mock.calls[0];
      expect(output.trim()).toBe(cwd);
    });

    it('should call onOutput when process writes to stdout', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo "test output"',
      });

      // Wait for the process to produce output
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(onOutput).toHaveBeenCalled();
      const [, output] = onOutput.mock.calls[0];
      expect(output).toContain('test output');
    });

    it('should call onExit when process terminates', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo done',
      });

      // Wait for the process to exit
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(onExit).toHaveBeenCalled();
      const [exitInfo] = onExit.mock.calls[0];
      expect(exitInfo.status).toBe('exited');
      expect(exitInfo.exitCode).toBe(0);
    });

    it('should detect exit when a stdin-reading script calls process.exit(0)', async () => {
      // Simulates the fix for #546: a script that reads from stdin via async iterator
      // must call process.exit(0) after completing work, otherwise stdin keeps it alive.
      const script = `
        const iter = process.stdin[Symbol.asyncIterator]();
        const { value } = await iter.next();
        const input = Buffer.from(value).toString().replace('\\0', '').trim();
        console.log('received: ' + input);
        process.exit(0);
      `;
      const processInfo = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: `bun -e "${script.replace(/"/g, '\\"')}"`,
      });

      // Send input to unblock the script
      await new Promise((resolve) => setTimeout(resolve, 200));
      await manager.writeResponse(processInfo.id, 'test-input');

      // Wait for exit
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (onExit.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(onExit).toHaveBeenCalled();
      const [exitInfo] = onExit.mock.calls[0];
      expect(exitInfo.status).toBe('exited');
      expect(exitInfo.exitCode).toBe(0);
    });

  });

  // -------------------------------------------------------------------------
  // Issue #879: spawn elevation through `spawnAsUser` for run_process
  // -------------------------------------------------------------------------
  //
  // `runProcess` must route the underlying spawn through the injected
  // `spawnAsUserFn` and pass `requestUser` through. This tests the contract
  // at the helper boundary (the elevation argv shape itself is covered by
  // privilege-elevation.test.ts).
  describe('runProcess (Issue #879: requestUser plumbing via spawnAsUser)', () => {
    interface CapturedSpawn {
      opts: SpawnAsUserOpts;
    }

    /**
     * Issue #1230: fake `spawnAsUserFn` options controlling the returned
     * stdin sink's `end()` behavior, so teardown tests can assert
     * `endStdinSafely` is invoked (via an `endCalls` counter) and that a
     * throwing `end()` (simulating an already-exited child / broken pipe)
     * does not propagate out of the teardown path.
     */
    interface FakeSpawnAsUserOpts {
      endThrows?: boolean;
    }

    /**
     * Build a fake `spawnAsUserFn` that records the spawn opts and returns
     * a controllable FakeSubprocess. The FakeSubprocess exposes
     * `.simulateExit(code)` so tests can drive the lifecycle.
     */
    function makeFakeSpawnAsUser(
      captured: CapturedSpawn[],
      opts?: FakeSpawnAsUserOpts,
    ): {
      fn: SpawnAsUserFn;
      lastStdinWrites: Array<string | Uint8Array>;
      flushCalls: { count: number };
      killSignals: number[];
      endCalls: { count: number };
      simulateExit: (code: number) => void;
    } {
      const lastStdinWrites: Array<string | Uint8Array> = [];
      const flushCalls = { count: 0 };
      const killSignals: number[] = [];
      const endCalls = { count: 0 };
      let resolveExited: ((code: number) => void) | null = null;
      const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });

      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          lastStdinWrites.push(chunk);
          return 0;
        },
        end: () => {
          endCalls.count++;
          if (opts?.endThrows) {
            throw new Error('EPIPE: stdin already closed');
          }
          return 0;
        },
        flush: () => {
          flushCalls.count++;
          return Promise.resolve(0);
        },
      };

      const subprocess: FakeSubprocess = {
        exited,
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
        kill: (signal?: number) => {
          killSignals.push(signal ?? 15);
        },
      };

      const fn: SpawnAsUserFn = (opts) => {
        captured.push({ opts });
        return toSpawnAsUserResult({
          subprocess,
          stdin,
          elevated:
            opts.username !== null &&
            opts.username !== undefined &&
            opts.username !== '',
        });
      };

      return {
        fn,
        lastStdinWrites,
        flushCalls,
        killSignals,
        endCalls,
        simulateExit: (code: number) => resolveExited?.(code),
      };
    }

    it('passes requestUser=undefined as null username to spawnAsUserFn (no elevation)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hi',
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBeNull();
      expect(captured[0].opts.command).toBe('echo hi');

      fake.simulateExit(0);
      elevatedManager.disposeAll();
    });

    it('hands a multi-line quoted command and its cwd to spawnAsUserFn byte-identical', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const multiLineManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );
      const command = "MAIN_DIR=$(git worktree list | head -1 | awk '{print $1}')\necho \"$MAIN_DIR\"";

      await multiLineManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command,
        cwd: '/some/session/dir',
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.command).toBe(command);
      expect(captured[0].opts.cwd).toBe('/some/session/dir');

      fake.simulateExit(0);
      multiLineManager.disposeAll();
    });

    it('passes requestUser=null as null username to spawnAsUserFn (no elevation)', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hi',
        requestUser: null,
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBeNull();

      fake.simulateExit(0);
      elevatedManager.disposeAll();
    });

    it('forwards requestUser="alice" to spawnAsUserFn as username and propagates the returned subprocess', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      const info = await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'whoami',
        cwd: '/work/here',
        requestUser: 'alice',
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.username).toBe('alice');
      expect(captured[0].opts.command).toBe('whoami');
      expect(captured[0].opts.cwd).toBe('/work/here');
      // The returned info must be a valid InteractiveProcessInfo and the
      // process should be tracked.
      expect(info.status).toBe('running');
      expect(elevatedManager.getProcess(info.id)).toBeDefined();

      fake.simulateExit(0);
      elevatedManager.disposeAll();
    });

    it('writeResponse writes to the elevated subprocess stdin with content + null byte', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      const info = await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat',
        requestUser: 'alice',
      });

      const written = await elevatedManager.writeResponse(info.id, 'hello');
      expect(written).toBe(true);
      expect(fake.lastStdinWrites).toContain('hello\0');
      expect(fake.flushCalls.count).toBeGreaterThan(0);

      fake.simulateExit(0);
      elevatedManager.disposeAll();
    });

    it('killProcess sends SIGTERM (15) to the elevated subprocess', async () => {
      const captured: CapturedSpawn[] = [];
      const fake = makeFakeSpawnAsUser(captured);
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      const info = await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
        requestUser: 'alice',
      });

      const killed = elevatedManager.killProcess(info.id);
      expect(killed).toBe(true);
      expect(fake.killSignals).toContain(15);

      // Resolve to avoid hanging promises in afterEach
      fake.simulateExit(143);
      elevatedManager.disposeAll();
    });

    // -----------------------------------------------------------------------
    // Issue #1230: close the stdin sink at each of the 3 teardown sites so the
    // OS pipe fd is released deterministically (not left for incidental GC,
    // same unsound pattern Issue #1196 flagged for PTY master fds). Nested
    // inside this describe block so the tests can reuse `makeFakeSpawnAsUser`.
    // -----------------------------------------------------------------------
    describe('stdin sink teardown (Issue #1230)', () => {
      it('killProcess closes the stdin sink exactly once', async () => {
        const captured: CapturedSpawn[] = [];
        const fake = makeFakeSpawnAsUser(captured);
        const elevatedManager = new InteractiveProcessManager(
          onOutput,
          onExit,
          { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
          onResponse,
          fake.fn,
        );

        const info = await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });

        elevatedManager.killProcess(info.id);
        expect(fake.endCalls.count).toBe(1);

        fake.simulateExit(143);
      });

      it('deleteProcessesBySession closes the stdin sink exactly once per deleted process', async () => {
        const captured: CapturedSpawn[] = [];
        const fake = makeFakeSpawnAsUser(captured);
        const elevatedManager = new InteractiveProcessManager(
          onOutput,
          onExit,
          { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
          onResponse,
          fake.fn,
        );

        await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });

        const deleted = elevatedManager.deleteProcessesBySession('session-1');
        expect(deleted).toBe(1);
        expect(fake.endCalls.count).toBe(1);

        fake.simulateExit(143);
      });

      it('disposeAll closes the stdin sink exactly once per disposed process', async () => {
        const captured: CapturedSpawn[] = [];
        const fake = makeFakeSpawnAsUser(captured);
        const elevatedManager = new InteractiveProcessManager(
          onOutput,
          onExit,
          { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
          onResponse,
          fake.fn,
        );

        await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });

        elevatedManager.disposeAll();
        expect(fake.endCalls.count).toBe(1);

        fake.simulateExit(143);
      });

      it('killProcess still returns true and removes the process when the stdin sink throws on end() (broken pipe)', async () => {
        const captured: CapturedSpawn[] = [];
        const fake = makeFakeSpawnAsUser(captured, { endThrows: true });
        const elevatedManager = new InteractiveProcessManager(
          onOutput,
          onExit,
          { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
          onResponse,
          fake.fn,
        );

        const info = await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });

        const killed = elevatedManager.killProcess(info.id);
        expect(killed).toBe(true);
        expect(elevatedManager.getProcess(info.id)).toBeUndefined();
        expect(fake.endCalls.count).toBe(1);

        fake.simulateExit(143);
      });

      it('tolerates end() being invoked more than once on the same stdin sink without throwing', async () => {
        // Two processes spawned through the SAME fake spawnAsUserFn share the
        // identical underlying fake stdin sink object (the fake's `stdin`
        // closure variable is created once and reused across calls). Killing
        // both exercises `endStdinSafely` twice against the same sink through
        // two separate, real teardown-path invocations (killProcess x2),
        // demonstrating the double-teardown tolerance without fabricating an
        // artificial call sequence.
        const captured: CapturedSpawn[] = [];
        const fake = makeFakeSpawnAsUser(captured);
        const elevatedManager = new InteractiveProcessManager(
          onOutput,
          onExit,
          { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
          onResponse,
          fake.fn,
        );

        const infoA = await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 60',
        });
        const infoB = await elevatedManager.runProcess({ ...NO_INLINE,
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'sleep 61',
        });

        expect(() => {
          elevatedManager.killProcess(infoA.id);
          elevatedManager.killProcess(infoB.id);
        }).not.toThrow();
        expect(fake.endCalls.count).toBe(2);

        fake.simulateExit(143);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Issue #2353: `spawnCallerCommand` became `async`, and its two in-package
  // call sites (here and in `conditional-wakeup-manager.ts`) gained an
  // `await`. `spawnCallerCommand` is declared `async`, so calling it ALWAYS
  // returns a pending `Promise` -- regardless of whether the injected
  // `spawnAsUserFn` resolves synchronously or genuinely asynchronously. If a
  // future edit dropped `runProcess`'s `await`, `{ subprocess, stdin, ... }`
  // would be destructured from that `Promise` object instead of its resolved
  // value -- all `undefined` -- and crash a few lines later on
  // `subprocess.stdout`. Confirmed manually (not merely asserted): removing
  // the `await` in `interactive-process-manager.ts` and re-running this
  // file's full suite fails 77 of 84 tests with exactly that
  // `TypeError: undefined is not an object (evaluating 'subprocess.stdout')`,
  // restored afterward with no net diff. The case below adds a SPECIFIC,
  // intentionally-async fake on top of that broad, incidental coverage: it
  // forces `spawnAsUserFn` to resolve after a real `setTimeout` tick (a
  // deliberate violation of `SpawnAsUserFn`'s declared synchronous return
  // type, via the cast below, solely to prove the timing claim) and asserts
  // the resolution is observed to happen BEFORE `runProcess`'s own `await`
  // returns, not merely that the final value is correct.
  describe('runProcess (Issue #2353: awaits an async spawnCallerCommand)', () => {
    it('awaits a spawnAsUserFn that resolves after a real asynchronous delay', async () => {
      const order: string[] = [];
      const captured: SpawnAsUserOpts[] = [];

      const slowSpawnAsUserFn = ((opts: SpawnAsUserOpts) => {
        captured.push(opts);
        order.push('spawn-invoked');
        return new Promise<ReturnType<SpawnAsUserFn>>((resolve) => {
          setTimeout(() => {
            order.push('spawn-resolved');
            resolve(
              toSpawnAsUserResult({
                subprocess: {
                  exited: new Promise(() => {}), // never resolves; runProcess does not await it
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
        // (synchronous). This fake deliberately returns a `Promise` instead,
        // to prove `spawnCallerCommand`'s `return spawnAsUserImpl(opts);`
        // line correctly flattens and awaits whatever it is given -- real
        // production `spawnAsUser` never does this, so the cast below is a
        // test-only violation, not a production shape.
      }) as unknown as SpawnAsUserFn;

      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        slowSpawnAsUserFn,
      );

      order.push('before-runProcess-await');
      const info = await elevatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hi',
      });
      order.push('after-runProcess-await');

      expect(captured).toHaveLength(1);
      expect(info.status).toBe('running');
      expect(elevatedManager.getProcess(info.id)).toBeDefined();
      // The fake's resolution happened strictly before `runProcess`'s own
      // `await spawnCallerCommand(...)` returned -- proving the caller
      // actually waited on the async result rather than reading a pending
      // Promise's (undefined) properties.
      expect(order).toEqual([
        'before-runProcess-await',
        'spawn-invoked',
        'spawn-resolved',
        'after-runProcess-await',
      ]);

      elevatedManager.disposeAll();
    });
  });

  // CodeRabbit review on Issue #2353 (PR #2354): the inline window and its
  // timer used to be created BEFORE `await spawnCallerCommand(...)`, timed
  // from call start rather than from registration. If that awaited setup
  // (the ASRT Overlay 2/3 work this PR added -- home-directory lookup,
  // git-dir resolution, the sandbox config-file write; here simulated by a
  // slow `spawnAsUserFn`) outlasted `inlineWindowMs`, the timer fired while
  // `this.processes.get(id)` still returned `undefined` (the entry had not
  // been inserted yet), so its callback was a no-op and the window was never
  // released at its intended boundary -- held output stayed held until the
  // process exited or the output cap was reached, rather than at the window
  // boundary.
  describe('runProcess (CodeRabbit review on #2353: inline window armed after registration)', () => {
    it('arms the inline window only once the process is registered, so a slow spawn setup still gets its own full window', async () => {
      const order: string[] = [];
      let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const encoder = new TextEncoder();
      const SPAWN_SETUP_DELAY_MS = 150;
      const INLINE_WINDOW_MS = 20;

      // Longer than INLINE_WINDOW_MS: by the time `runProcess`'s `await`
      // resolves and the process is inserted into `this.processes`, a
      // pre-fix timer created at call start would already have fired (and
      // no-op'd, since the entry did not exist yet).
      const slowSpawnAsUserFn = (() => {
        order.push('spawn-invoked');
        return new Promise<ReturnType<SpawnAsUserFn>>((resolve) => {
          setTimeout(() => {
            order.push('spawn-resolved');
            resolve(
              toSpawnAsUserResult({
                subprocess: {
                  exited: new Promise(() => {}), // never resolves in this test
                  stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
                  stdout: new ReadableStream<Uint8Array>({
                    start: (controller) => {
                      stdoutController = controller;
                    },
                  }),
                  stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
                  kill: () => {},
                },
                stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
              }),
            );
          }, SPAWN_SETUP_DELAY_MS);
        });
      }) as unknown as SpawnAsUserFn;

      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        slowSpawnAsUserFn,
      );

      order.push('before-runProcess-await');
      const info = await elevatedManager.runProcess({
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hi',
        inlineWindowMs: INLINE_WINDOW_MS,
        context: TEST_CONTEXT,
      });
      order.push('after-runProcess-await');

      expect(order).toEqual([
        'before-runProcess-await',
        'spawn-invoked',
        'spawn-resolved',
        'after-runProcess-await',
      ]);
      // The entry must already be findable -- this is what the timer's own
      // `this.processes.get(id)` lookup needs in order to not no-op.
      expect(elevatedManager.getProcess(info.id)).toBeDefined();

      // Output arrives only now, strictly after registration -- a pre-fix
      // timer (armed at call start, already fired by this point since
      // SPAWN_SETUP_DELAY_MS > INLINE_WINDOW_MS) would leave this held
      // forever, never reaching `onOutput` and never settling `awaitInline`.
      stdoutController?.enqueue(encoder.encode('held output\n'));

      // Comfortably past INLINE_WINDOW_MS from registration, but still well
      // before this test's own timeout.
      await sleep(SPAWN_SETUP_DELAY_MS);

      expect(await elevatedManager.awaitInline(info.id)).toBeNull();
      expect(onOutput).toHaveBeenCalled();
      expect(onOutput.mock.calls.map((c) => c[1]).join('')).toContain('held output');

      elevatedManager.disposeAll();
    });
  });

  // CodeRabbit review on Issue #2353 (PR #2354): a session deletion or
  // manager disposal that lands WHILE `await spawnCallerCommand` is still
  // pending used to go unnoticed -- `deleteProcessesBySession` and
  // `disposeAll` only ever iterate `this.processes`, and the newly spawned
  // process is not inserted there until after the await resolves. Without
  // the fix, the process below would be registered for a session that no
  // longer exists (or into a disposed manager) and left running until its
  // own `timeoutSeconds` timer, rather than being stopped immediately.
  describe('runProcess (CodeRabbit review on #2353: session deleted / manager disposed during pending spawn)', () => {
    function makeControllableSpawn(): {
      fn: SpawnAsUserFn;
      killSignals: number[];
      endCalls: { count: number };
    } {
      const killSignals: number[] = [];
      const endCalls = { count: 0 };
      const stdin: FakeFileSink = {
        write: () => 0,
        end: () => {
          endCalls.count++;
          return 0;
        },
        flush: () => Promise.resolve(0),
      };
      const subprocess: FakeSubprocess = {
        exited: new Promise(() => {}), // never resolves in these tests
        stdin,
        stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        kill: (signal?: number) => {
          killSignals.push(signal ?? 15);
        },
      };
      const fn: SpawnAsUserFn = () => toSpawnAsUserResult({ subprocess, stdin });
      return { fn, killSignals, endCalls };
    }

    it('stops the process, closes its stdin, releases the reservation, and rejects runProcess when the session is deleted while the spawn is still pending', async () => {
      const fake = makeControllableSpawn();
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      const runPromise = elevatedManager.runProcess({
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
        inlineWindowMs: 0,
        context: TEST_CONTEXT,
      });

      // The reservation step in `runProcess` runs synchronously before its
      // first `await`, so by this point the slot is already reserved and
      // the spawn is still pending -- its own promise microtask has not
      // settled yet, even though `fake.fn` itself resolves synchronously.
      expect(elevatedManager.getPendingSpawnCountForSession('session-1')).toBe(1);

      // Nothing is registered yet, so there is nothing for
      // `deleteProcessesBySession` to find in `this.processes` -- this is
      // exactly the gap the fix closes.
      const deletedCount = elevatedManager.deleteProcessesBySession('session-1');
      expect(deletedCount).toBe(0);

      await expect(runPromise).rejects.toThrow(/session-1/);

      // The process was stopped through the same signalling path
      // `deleteProcessesBySession` uses for an already-tracked process.
      expect(fake.killSignals).toContain(15);
      // Its stdin was closed at teardown.
      expect(fake.endCalls.count).toBeGreaterThan(0);
      // The reservation no longer counts toward the per-session limit.
      expect(elevatedManager.getPendingSpawnCountForSession('session-1')).toBe(0);
      // And it was never registered as a tracked process.
      expect(elevatedManager.listProcesses('session-1')).toEqual([]);

      elevatedManager.disposeAll();
    });

    it('stops the process, closes its stdin, and rejects runProcess when the manager is disposed while the spawn is still pending', async () => {
      const fake = makeControllableSpawn();
      const elevatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        onResponse,
        fake.fn,
      );

      const runPromise = elevatedManager.runProcess({
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
        inlineWindowMs: 0,
        context: TEST_CONTEXT,
      });

      expect(elevatedManager.getPendingSpawnCountForSession('session-1')).toBe(1);

      // Dispose the whole manager (e.g. server shutdown) while the spawn
      // is still pending -- `disposeAll`'s loop over `this.processes` sees
      // nothing either.
      elevatedManager.disposeAll();

      await expect(runPromise).rejects.toThrow(/session-1/);

      expect(fake.killSignals).toContain(15);
      expect(fake.endCalls.count).toBeGreaterThan(0);
      expect(elevatedManager.listProcesses('session-1')).toEqual([]);
    });
  });

  describe('timeoutSeconds', () => {
    async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !cond()) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    it('kills a process running past its timeout and reports it once through onExit with timedOut', async () => {
      const started = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 30',
        timeoutSeconds: 0.3,
      });

      await waitFor(() => onExit.mock.calls.length > 0);
      // Leave room for a (wrong) second delivery to show up.
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(onExit).toHaveBeenCalledTimes(1);
      const info = onExit.mock.calls[0][0] as { id: string; timedOut?: boolean; timeoutSeconds?: number; status: string };
      expect(info.id).toBe(started.id);
      expect(info.timedOut).toBe(true);
      expect(info.timeoutSeconds).toBe(0.3);
      expect(info.status).toBe('exited');
      expect(manager.listProcesses('session-1')).toEqual([]);
    });

    it('does not mark a process that exits before its timeout, and never fires onExit twice', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'exit 0',
        timeoutSeconds: 0.5,
      });

      await waitFor(() => onExit.mock.calls.length > 0);
      // Wait past the original timeout so a leaked timer would have fired.
      await new Promise((resolve) => setTimeout(resolve, 700));

      expect(onExit).toHaveBeenCalledTimes(1);
      const info = onExit.mock.calls[0][0] as { timedOut?: boolean; exitCode?: number };
      expect(info.timedOut).toBeUndefined();
      expect(info.exitCode).toBe(0);
    });

    it('applies the 600 s default when timeoutSeconds is omitted', async () => {
      const started = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 30',
      });
      expect(started.timeoutSeconds).toBe(DEFAULT_PROCESS_TIMEOUT_SECONDS);
      expect(DEFAULT_PROCESS_TIMEOUT_SECONDS).toBe(600);
      expect(manager.getProcess(started.id)?.timeoutSeconds).toBe(600);
    });

    it('does not report a timeout for a process killed explicitly before it expires', async () => {
      const started = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 30',
        timeoutSeconds: 0.3,
      });
      manager.killProcess(started.id);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(onExit).not.toHaveBeenCalled();
    });
  });

  describe('killProcess', () => {
    it('should return true and remove an existing process', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });

      const result = manager.killProcess(process.id);
      expect(result).toBe(true);
      expect(manager.getProcess(process.id)).toBeUndefined();
    });

    it('should return false for a non-existent process', () => {
      const result = manager.killProcess('non-existent-id');
      expect(result).toBe(false);
    });
  });

  // A shell that backgrounds a grandchild and waits: signalling only the shell
  // leaves the grandchild running. These use the real spawn (direct branch).
  describe('descendant cleanup via process group (direct branch)', () => {
    const GRANDCHILD_CMD = (pidFile: string) => `sleep 30 & echo $! > ${pidFile}; wait`;

    async function readGrandchildPid(pidFile: string): Promise<number> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const text = (await Bun.file(pidFile).exists()) ? (await Bun.file(pidFile).text()).trim() : '';
        if (text) return Number(text);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('grandchild pid file never appeared');
    }

    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      // Without /proc a zombie cannot be told from a live process: fail loudly
      // rather than reporting the grandchild as gone.
      const fs = require('node:fs') as typeof import('node:fs');
      if (!fs.existsSync('/proc/self/stat')) {
        throw new Error('/proc is unavailable; cannot decide whether the grandchild is alive');
      }
      // A killed grandchild may linger as a zombie until reaped; treat as gone.
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return !stat.includes(') Z ');
      } catch (err) {
        // Vanished between the liveness probe and the read: gone. Anything
        // else (e.g. EACCES) is inconclusive and must not pass the test.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    }

    async function waitGone(pid: number, ms: number): Promise<boolean> {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return !isAlive(pid);
    }

    function pidFilePath(): string {
      return `${require('node:os').tmpdir()}/ipm-grandchild-${crypto.randomUUID()}.pid`;
    }

    it('killProcess takes the grandchild down with the shell', async () => {
      const pidFile = pidFilePath();
      const started = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: GRANDCHILD_CMD(pidFile),
      });
      const grandchild = await readGrandchildPid(pidFile);
      expect(isAlive(grandchild)).toBe(true);
      try {
        manager.killProcess(started.id);
        expect(await waitGone(grandchild, 1000)).toBe(true);
      } finally {
        if (isAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
      }
    });

    it('never signals the group of an entry whose shell has already exited', async () => {
      const m = new InteractiveProcessManager(() => {}, () => {});
      const started = await m.runProcess({ ...NO_INLINE,
        sessionId: 'session-gone',
        workerId: 'worker-1',
        command: 'exit 0',
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && m.getProcess(started.id)?.status !== 'exited') {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(m.getProcess(started.id)?.status).toBe('exited');

      const killSpy = spyOn(process, 'kill');
      try {
        m.deleteProcessesBySession('session-gone');
        const negative = killSpy.mock.calls.filter(([pid]) => typeof pid === 'number' && pid < 0);
        expect(negative).toEqual([]);
      } finally {
        killSpy.mockRestore();
        m.disposeAll();
      }
    });

    it('the timeout path takes the grandchild down with the shell', async () => {
      const pidFile = pidFilePath();
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: GRANDCHILD_CMD(pidFile),
        timeoutSeconds: 0.5,
      });
      const grandchild = await readGrandchildPid(pidFile);
      try {
        expect(await waitGone(grandchild, 2500)).toBe(true);
      } finally {
        if (isAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
      }
    });
  });

  describe('identity records on the spawn call', () => {
    it('passes exactly the three AGENT_CONSOLE_* identity records and leaves baseEnv unset', async () => {
      const calls: SpawnAsUserOpts[] = [];
      const real = (await import('../privilege-elevation.js')).spawnAsUser;
      const spy: SpawnAsUserFn = (opts) => {
        calls.push(opts);
        return real({ ...opts, username: null, command: 'exit 0' });
      };
      const m = new InteractiveProcessManager(() => {}, () => {}, undefined, undefined, spy, () => 'http://localhost:4321');
      await m.runProcess({ ...NO_INLINE,
        sessionId: 'sess-id',
        workerId: 'work-id',
        command: 'echo hi',
        requestUser: 'alice',
      });
      m.disposeAll();

      expect(calls).toHaveLength(1);
      expect(calls[0].username).toBe('alice');
      expect(calls[0].env).toEqual({
        AGENT_CONSOLE_BASE_URL: 'http://localhost:4321',
        AGENT_CONSOLE_SESSION_ID: 'sess-id',
        AGENT_CONSOLE_WORKER_ID: 'work-id',
      });
      expect(calls[0].baseEnv).toBeUndefined();
    });
  });

  // Elevated branch: the leader owns a process group the server cannot signal
  // itself, so the group is signalled through an elevated `kill` in the
  // background. All elevation is faked at the spawn and runAsUser seams.
  describe('elevated process group', () => {
    const WRAPPER_PID = 4242;

    function setup(opts: { discoverStdout?: string; discoverExit?: number; discoverFailuresFirst?: number } = {}) {
      const runCalls: RunAsUserOpts[] = [];
      const killSignals: number[] = [];
      // Interleaved record of wrapper kills and elevated runs, for ordering assertions.
      const events: string[] = [];
      let discoveryCalls = 0;
      let resolveExited: ((code: number) => void) | null = null;
      const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
      const subprocess: FakeSubprocess = {
        pid: WRAPPER_PID,
        exited,
        stdin,
        stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        kill: (signal?: number) => {
          killSignals.push(signal ?? 15);
          events.push('wrapper-kill');
        },
      };
      const spawnFn: SpawnAsUserFn = () =>
        toSpawnAsUserResult({ subprocess, stdin, elevated: true, elevatedGroup: true });
      const runFn: typeof runAsUser = async (o): Promise<RunAsUserResult> => {
        runCalls.push(o);
        if (String(o.stdin ?? '').includes('pgrep -P')) {
          discoveryCalls++;
          events.push('discover');
          const notYet = discoveryCalls <= (opts.discoverFailuresFirst ?? 0);
          return {
            stdout: notYet ? '' : (opts.discoverStdout ?? 'PGID=555\n'),
            stderr: '',
            exitCode: notYet ? 1 : (opts.discoverExit ?? 0),
            timedOut: false, cwdFailed: false,
          };
        }
        events.push(`run:${o.command}`);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      const m = new InteractiveProcessManager(
        () => {},
        () => {},
        undefined,
        undefined,
        spawnFn,
        () => 'http://localhost:1',
        runFn,
      );
      return {
        m,
        runCalls,
        killSignals,
        events,
        simulateExit: (code: number) => resolveExited?.(code),
        groupKills: () => runCalls.filter((c) => c.command.startsWith('kill -s')),
      };
    }

    async function until(cond: () => boolean, ms = 3000): Promise<void> {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !cond()) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    it('killProcess signals the wrapper pid, returns synchronously, and kills the discovered group as the user', async () => {
      const t = setup();
      const started = await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'sleep 30 & wait',
        requestUser: 'alice',
      });

      const result = t.m.killProcess(started.id);

      expect(result).toBe(true);
      await until(() => t.groupKills().length > 0 && t.killSignals.length > 0);
      expect(t.killSignals).toEqual([15]);
      expect(t.groupKills().map((c) => [c.command, c.username])).toEqual([['kill -s TERM -- -555', 'alice']]);
      // Discovery ran against the held wrapper pid, as the target user.
      const discovery = t.runCalls.find((c) => String(c.stdin ?? '').includes('pgrep -P'));
      expect(String(discovery?.stdin)).toContain(`pgrep -P ${WRAPPER_PID}`);
      expect(discovery?.username).toBe('alice');
      t.m.disposeAll();
    });

    it('the timeout path kills the discovered group with SIGKILL', async () => {
      const t = setup();
      await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'sleep 30 & wait',
        requestUser: 'alice',
        timeoutSeconds: 0.3,
      });

      await until(() => t.groupKills().length > 0 && t.killSignals.length > 0);
      expect(t.killSignals).toEqual([9]);
      expect(t.groupKills().map((c) => c.command)).toEqual(['kill -s KILL -- -555']);
      t.m.disposeAll();
    });

    it('falls back to the wrapper-pid signal alone when no qualifying group id is found', async () => {
      const t = setup({ discoverStdout: '', discoverExit: 1 });
      const started = await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'sleep 30 & wait',
        requestUser: 'alice',
      });

      t.m.killProcess(started.id);
      // The wrapper is signalled once the bounded discovery retries run out.
      await until(() => t.killSignals.length > 0, 5000);

      expect(t.killSignals).toEqual([15]);
      expect(t.groupKills()).toEqual([]);
      t.m.disposeAll();
    });

    it('a kill that arrives before discovery settles signals the group first and the wrapper after it', async () => {
      // Two empty discoveries (the leader does not exist yet), then success.
      const t = setup({ discoverFailuresFirst: 2 });
      const started = await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'sleep 30 & wait',
        requestUser: 'alice',
      });

      // killProcess flips the entry to exited immediately; discovery must
      // survive that and still find the group.
      t.m.killProcess(started.id);
      expect(t.killSignals).toEqual([]);
      await until(() => t.killSignals.length > 0, 5000);

      expect(t.killSignals).toEqual([15]);
      expect(t.groupKills().map((c) => c.command)).toEqual(['kill -s TERM -- -555']);
      expect(t.events.indexOf('run:kill -s TERM -- -555')).toBeGreaterThan(-1);
      expect(t.events.indexOf('run:kill -s TERM -- -555')).toBeLessThan(t.events.indexOf('wrapper-kill'));
      t.m.disposeAll();
    });

    it('stops retrying discovery once the wrapper has exited', async () => {
      const t = setup({ discoverStdout: '', discoverExit: 1 });
      await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'exit 0',
        requestUser: 'alice',
      });
      await until(() => t.runCalls.length > 0);
      t.simulateExit(0);
      await new Promise((resolve) => setTimeout(resolve, 350));
      const callsAtStop = t.runCalls.length;
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(t.runCalls.length).toBe(callsAtStop);
      expect(callsAtStop).toBeLessThan(InteractiveProcessManager.ELEVATED_PGID_ATTEMPTS);
      t.m.disposeAll();
    });

    it('never sends a group signal for an entry whose shell has already exited', async () => {
      const t = setup();
      const started = await t.m.runProcess({ ...NO_INLINE,
        sessionId: 's',
        workerId: 'w',
        command: 'exit 0',
        requestUser: 'alice',
      });
      await until(() => t.runCalls.length > 0);
      t.simulateExit(0);
      await until(() => t.m.getProcess(started.id)?.status === 'exited');
      expect(t.m.getProcess(started.id)?.status).toBe('exited');

      t.m.deleteProcessesBySession('s');
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(t.groupKills()).toEqual([]);
      expect(t.killSignals).toEqual([15]);
    });

    it('a non-elevated spawn never touches runAsUser', async () => {
      const runCalls: RunAsUserOpts[] = [];
      const m = new InteractiveProcessManager(() => {}, () => {}, undefined, undefined, undefined, () => 'http://localhost:1', async (o) => {
        runCalls.push(o);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      });
      const started = await m.runProcess({ ...NO_INLINE, sessionId: 's', workerId: 'w', command: 'sleep 30' });
      m.killProcess(started.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(runCalls).toEqual([]);
      m.disposeAll();
    });
  });

  describe('getProcess', () => {
    it('should return InteractiveProcessInfo for an existing process', async () => {
      const created = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });

      const retrieved = manager.getProcess(created.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.command).toBe('sleep 60');
    });

    it('should return undefined for a non-existent process', () => {
      expect(manager.getProcess('does-not-exist')).toBeUndefined();
    });
  });

  describe('listProcesses', () => {
    it('should list all processes when no sessionId filter is provided', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });

      const all = manager.listProcesses();
      expect(all).toHaveLength(2);
    });

    it('should filter by sessionId when provided', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 61',
      });

      const session1Processes = manager.listProcesses('session-1');
      expect(session1Processes).toHaveLength(2);
      expect(session1Processes.every((p) => p.sessionId === 'session-1')).toBe(true);
    });

    it('should return an empty array when no processes exist', () => {
      expect(manager.listProcesses()).toEqual([]);
    });

    it('should return an empty array when filtering by a session with no processes', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });

      expect(manager.listProcesses('session-other')).toEqual([]);
    });
  });

  describe('deleteProcessesBySession', () => {
    it('should delete all processes for a session and return the count', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 61',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });

      const deleted = manager.deleteProcessesBySession('session-1');
      expect(deleted).toBe(2);
      expect(manager.listProcesses('session-1')).toEqual([]);
    });

    it('should return 0 for a session with no processes', () => {
      expect(manager.deleteProcessesBySession('no-such-session')).toBe(0);
    });

    it('should not affect other sessions', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });

      manager.deleteProcessesBySession('session-1');

      const remaining = manager.listProcesses();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sessionId).toBe('session-2');
    });
  });

  describe('disposeAll', () => {
    it('should clear all processes', async () => {
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-2',
        workerId: 'worker-2',
        command: 'sleep 60',
      });

      manager.disposeAll();

      expect(manager.listProcesses()).toEqual([]);
    });
  });

  describe('writeResponse', () => {
    it('should return false for a non-existent process', async () => {
      const result = await manager.writeResponse('non-existent', 'content');
      expect(result).toBe(false);
    });

    it('should return false for a killed process', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });

      manager.killProcess(process.id);

      const result = await manager.writeResponse(process.id, 'content');
      expect(result).toBe(false);
    });

    it('should return true when writing to a running process', async () => {
      // Use a long-running process that stays alive to accept stdin
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      // Poll until writeResponse succeeds (process may need time to start)
      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'hello world');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
    });

    it('should call writePtyData with content echoed to PTY on successful write', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'hello');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(mockWritePtyData).toHaveBeenCalledWith('session-1', 'worker-1', 'hello');
      // injectPtyMessage should NOT be called for writeResponse path
      expect(mockInjectPtyMessage).not.toHaveBeenCalled();
    });

    it('should preserve LF newlines as soft newlines when echoing multi-line response (Issue #660)', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'first\n\n\nsecond');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      // Newlines must be preserved as \n (soft newlines), not converted to \r
      // (submit). Converting would split a single response into multiple
      // submissions echoed to the agent PTY.
      expect(mockWritePtyData).toHaveBeenCalledWith('session-1', 'worker-1', 'first\n\n\nsecond');
    });

    it('should normalize CRLF newlines to LF when echoing response', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'first\r\nsecond');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(mockWritePtyData).toHaveBeenCalledWith('session-1', 'worker-1', 'first\nsecond');
    });

    it('should not call writePtyData when ptyMessageInjector is not provided', async () => {
      const managerNoPty = new InteractiveProcessManager(onOutput, onExit);
      const process = await managerNoPty.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = managerNoPty.getProcess(process.id);
        if (info?.status === 'running') {
          result = await managerNoPty.writeResponse(process.id, 'hello');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(mockWritePtyData).not.toHaveBeenCalled();
      managerNoPty.disposeAll();
    });

    it('should skip PTY echo via writePtyData when outputMode is "message"', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
        outputMode: 'message',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'hello');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      // PTY echo must be skipped in message mode — the brief notification is
      // the consumer's responsibility via onResponse.
      expect(mockWritePtyData).not.toHaveBeenCalled();
    });

    it('should call onResponse with content after stdin write succeeds (pty mode)', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'hello');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(onResponse).toHaveBeenCalledTimes(1);
      const [respInfo, respContent] = onResponse.mock.calls[0];
      expect(respInfo.id).toBe(process.id);
      expect(respInfo.outputMode).toBe('pty');
      expect(respContent).toBe('hello');
    });

    it('should call onResponse with content after stdin write succeeds (message mode)', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
        outputMode: 'message',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = manager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await manager.writeResponse(process.id, 'hello');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(onResponse).toHaveBeenCalledTimes(1);
      const [respInfo, respContent] = onResponse.mock.calls[0];
      expect(respInfo.outputMode).toBe('message');
      expect(respContent).toBe('hello');
    });

    it('should not call onResponse when writeResponse returns false (process missing)', async () => {
      const result = await manager.writeResponse('non-existent', 'hello');
      expect(result).toBe(false);
      expect(onResponse).not.toHaveBeenCalled();
    });

    it('should not call onResponse when writeResponse returns false (process killed)', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });
      manager.killProcess(process.id);

      const result = await manager.writeResponse(process.id, 'hello');
      expect(result).toBe(false);
      expect(onResponse).not.toHaveBeenCalled();
    });

    it('should return false when onResponse callback throws synchronously', async () => {
      // Synchronously-thrown callback failures surface as a `false` result
      // so the MCP caller cannot mistake a routing failure for success.
      const throwingOnResponse = mock(() => {
        throw new Error('onResponse callback error');
      });
      const isolatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        throwingOnResponse,
      );

      const process = await isolatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
      });

      const deadline = Date.now() + 5000;
      let attempted = false;
      let result = true;
      while (Date.now() < deadline) {
        const info = isolatedManager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await isolatedManager.writeResponse(process.id, 'hello');
          attempted = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(attempted).toBe(true);
      expect(result).toBe(false);
      expect(throwingOnResponse).toHaveBeenCalled();

      isolatedManager.disposeAll();
    });

    it('should return false when onResponse callback rejects asynchronously', async () => {
      // Async routing failures (e.g., disk write, resolver miss) must
      // propagate to the caller as a `false` result.
      const rejectingOnResponse = mock(async () => {
        throw new Error('async routing failure');
      });
      const isolatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        rejectingOnResponse,
      );

      const process = await isolatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
        outputMode: 'message',
      });

      const deadline = Date.now() + 5000;
      let attempted = false;
      let result = true;
      while (Date.now() < deadline) {
        const info = isolatedManager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await isolatedManager.writeResponse(process.id, 'hello');
          attempted = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(attempted).toBe(true);
      expect(result).toBe(false);
      expect(rejectingOnResponse).toHaveBeenCalled();

      isolatedManager.disposeAll();
    });

    it('should await async onResponse before returning success', async () => {
      // Verifies the contract: writeResponse only resolves true after the
      // onResponse callback (which may write a message file) completes.
      const order: string[] = [];
      const slowOnResponse = mock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        order.push('onResponse-completed');
      });
      const isolatedManager = new InteractiveProcessManager(
        onOutput,
        onExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
        slowOnResponse,
      );

      const process = await isolatedManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'cat > /dev/null',
        outputMode: 'message',
      });

      const deadline = Date.now() + 5000;
      let result = false;
      while (Date.now() < deadline) {
        const info = isolatedManager.getProcess(process.id);
        if (info?.status === 'running') {
          result = await isolatedManager.writeResponse(process.id, 'hello');
          if (result) order.push('writeResponse-resolved');
          if (result) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(result).toBe(true);
      expect(order).toEqual(['onResponse-completed', 'writeResponse-resolved']);

      isolatedManager.disposeAll();
    });
  });

  describe('error handling for fire-and-forget async patterns', () => {
    it('should catch errors thrown by onExit callback without unhandled rejection', async () => {
      const throwingOnExit = mock(() => {
        throw new Error('onExit callback error');
      });
      const errorManager = new InteractiveProcessManager(onOutput, throwingOnExit);

      await errorManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo done',
      });

      // Wait for the process to exit and the .catch() to handle the error
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (throwingOnExit.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // onExit was called (and threw), but no unhandled rejection occurred
      expect(throwingOnExit).toHaveBeenCalled();

      errorManager.disposeAll();
    });

    it('should handle readStream errors gracefully with .catch()', async () => {
      // readStream internally catches stream read errors, so the outer .catch()
      // acts as a safety net. Verify that a process with stdout/stderr
      // completes without unhandled rejections even when the process exits abruptly.
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo hello && exit 1',
      });

      // Wait for exit
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (onExit.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(onExit).toHaveBeenCalled();
      const [exitInfo] = onExit.mock.calls[0];
      expect(exitInfo.status).toBe('exited');
      expect(exitInfo.exitCode).toBe(1);

      // stdout output was still captured before the error exit
      const allOutput = onOutput.mock.calls.map((c) => c[1]).join('');
      expect(allOutput).toContain('hello');
    });
  });

  describe('output flush before exit', () => {
    it('should call onOutput before onExit when process exits with error after producing output', async () => {
      // This tests the race condition fix for #611: subprocess.exited could resolve
      // before readStream finished flushing output, causing onExit to fire before onOutput.
      const callOrder: string[] = [];
      const orderTrackingOnOutput = mock((..._args: unknown[]) => {
        callOrder.push('onOutput');
      });
      const orderTrackingOnExit = mock((..._args: unknown[]) => {
        callOrder.push('onExit');
      });
      const orderManager = new InteractiveProcessManager(
        orderTrackingOnOutput,
        orderTrackingOnExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
      );

      await orderManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'echo "error-output" && exit 1',
      });

      // Wait for exit
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (orderTrackingOnExit.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(orderTrackingOnOutput).toHaveBeenCalled();
      expect(orderTrackingOnExit).toHaveBeenCalled();

      // Verify output was delivered before exit notification
      const outputIndex = callOrder.indexOf('onOutput');
      const exitIndex = callOrder.indexOf('onExit');
      expect(outputIndex).toBeLessThan(exitIndex);

      orderManager.disposeAll();
    });

    it('should call onOutput before onExit when process exits after writeResponse', async () => {
      // Simulates the #611 scenario: writeResponse sends content, process errors and exits.
      // The output from the process must be flushed (onOutput) before onExit.
      const callOrder: string[] = [];
      const orderTrackingOnOutput = mock((..._args: unknown[]) => {
        callOrder.push('onOutput');
      });
      const orderTrackingOnExit = mock<ProcessExitCallback>((..._args: unknown[]) => {
        callOrder.push('onExit');
      });
      const orderManager = new InteractiveProcessManager(
        orderTrackingOnOutput,
        orderTrackingOnExit,
        { injectPtyMessage: mockInjectPtyMessage, writePtyData: mockWritePtyData },
      );

      const script = `
        const iter = process.stdin[Symbol.asyncIterator]();
        const { value } = await iter.next();
        const input = Buffer.from(value).toString().replace('\\0', '').trim();
        console.log('received: ' + input);
        process.exit(1);
      `;
      const processInfo = await orderManager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: `bun -e "${script.replace(/"/g, '\\"')}"`,
      });

      // Wait for process to start, then send response
      await new Promise((resolve) => setTimeout(resolve, 300));
      await orderManager.writeResponse(processInfo.id, 'test-input');

      // Wait for exit
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (orderTrackingOnExit.mock.calls.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(orderTrackingOnOutput).toHaveBeenCalled();
      expect(orderTrackingOnExit).toHaveBeenCalled();

      // Verify output was delivered before exit notification
      const outputIndex = callOrder.indexOf('onOutput');
      const exitIndex = callOrder.indexOf('onExit');
      expect(outputIndex).toBeLessThan(exitIndex);

      // Verify the exit code
      const [exitInfo] = orderTrackingOnExit.mock.calls[0];
      expect(exitInfo.exitCode).toBe(1);

      orderManager.disposeAll();
    });
  });

  describe('output buffering', () => {
    it('should buffer rapid output and call onOutput once with combined text', async () => {
      // Script outputs 10 lines rapidly with no delay between them.
      // Without buffering, each chunk would trigger a separate onOutput call.
      // With buffering, they are combined into one (or very few) calls.
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'for i in $(seq 1 10); do echo "rapid-line-$i"; done',
      });

      // Wait for output to be buffered and flushed (debounce + margin)
      await new Promise((resolve) => setTimeout(resolve, InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 500));

      // All 10 lines should be present in the combined output
      const allOutput = onOutput.mock.calls.map((c) => c[1]).join('');
      for (let i = 1; i <= 10; i++) {
        expect(allOutput).toContain(`rapid-line-${i}`);
      }

      // Buffering should reduce the number of onOutput calls significantly.
      // Without buffering: up to 10+ calls. With buffering: typically 1-2.
      // Use a generous threshold to avoid flakiness.
      expect(onOutput.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it('should not call onOutput for a killed process with pending buffer', async () => {
      const process = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'sleep 60',
      });

      // Wait for process to start
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (manager.getProcess(process.id)?.status === 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // Kill immediately — any buffered output should be discarded
      manager.killProcess(process.id);

      await new Promise((resolve) => setTimeout(resolve, InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 100));

      // onOutput should not have been called (no output from sleep, and kill clears buffer)
      expect(onOutput).not.toHaveBeenCalled();
    });

    it('should call onOutput exactly once per settled output burst for writeResponse flow', async () => {
      // Simulates the writeResponse flow: script reads stdin, outputs multiple lines,
      // and the output should be buffered into a single onOutput call.
      const script = `
        const iter = process.stdin[Symbol.asyncIterator]();
        const { value } = await iter.next();
        const input = Buffer.from(value).toString().replace('\\0', '').trim();
        console.log('received: ' + input);
        console.log('processing...');
        console.log('done!');
        process.exit(0);
      `;
      const processInfo = await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: `bun -e "${script.replace(/"/g, '\\"')}"`,
      });

      // Wait for process to start
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Send response — this writes content to PTY + STDIN
      await manager.writeResponse(processInfo.id, 'test-input');

      // Wait for output to be buffered and flushed
      await new Promise((resolve) => setTimeout(resolve, InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 500));

      // Content echo should have been written to PTY
      expect(mockWritePtyData).toHaveBeenCalledWith('session-1', 'worker-1', 'test-input');

      // The three console.log outputs should be combined into a single onOutput call
      const allOutput = onOutput.mock.calls.map((c) => c[1]).join('');
      expect(allOutput).toContain('received: test-input');
      expect(allOutput).toContain('processing...');
      expect(allOutput).toContain('done!');

      // Because output is buffered, the 3 lines result in very few onOutput calls
      // (typically 1, at most 2 if stream timing splits them)
      expect(onOutput.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it('should handle large output without losing data', async () => {
      // Generate a script that outputs 100 lines rapidly
      await manager.runProcess({ ...NO_INLINE,
        sessionId: 'session-1',
        workerId: 'worker-1',
        command: 'for i in $(seq 1 100); do echo "bulk-$i"; done',
      });

      // Wait for all output to be buffered and flushed
      await new Promise((resolve) => setTimeout(resolve, InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 1000));

      // All 100 lines should be present
      const allOutput = onOutput.mock.calls.map((c) => c[1]).join('');
      expect(allOutput).toContain('bulk-1');
      expect(allOutput).toContain('bulk-50');
      expect(allOutput).toContain('bulk-100');

      // With buffering, 100 lines should be batched into very few onOutput calls
      expect(onOutput.mock.calls.length).toBeLessThanOrEqual(5);
    });
  });

  describe('inline result window', () => {
    const target = { sessionId: 'session-1', workerId: 'worker-1', context: TEST_CONTEXT } as const;

    it('(a) a process that exits inside the window resolves inline and routes nothing', async () => {
      const info = await manager.runProcess({ ...target, command: 'echo hi' });
      const inline = await manager.awaitInline(info.id);

      expect(inline).toEqual({ output: 'hi\n', exitCode: 0, timedOut: false });
      expect(manager.getProcess(info.id)?.status).toBe('exited');

      await sleep(InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 150);
      expect(onOutput).not.toHaveBeenCalled();
      expect(onExit).not.toHaveBeenCalled();
    });

    it('(b) a process that outlives the window gets its held text flushed once, then routes as before', async () => {
      const info = await manager.runProcess({
        ...target,
        command: 'echo a; sleep 2; echo b',
        inlineWindowMs: 500,
      });

      expect(await manager.awaitInline(info.id)).toBeNull();
      expect(onOutput).toHaveBeenCalledTimes(1);
      expect(onOutput.mock.calls[0][1]).toBe('a\n');

      await waitFor(() => onExit.mock.calls.length > 0);
      expect(onOutput.mock.calls.map((c) => c[1])).toEqual(['a\n', 'b\n']);
      expect(onExit).toHaveBeenCalledTimes(1);
    });

    it('(c) a process that exits before its streams drain still resolves inline with all the output', async () => {
      // The shell exits at once; a background child keeps stdout open for 300 ms.
      const info = await manager.runProcess({
        ...target,
        command: '(sleep 0.3; echo late) & echo early; exit 0',
      });

      expect(await manager.awaitInline(info.id)).toEqual({
        output: 'early\nlate\n',
        exitCode: 0,
        timedOut: false,
      });
      expect(onOutput).not.toHaveBeenCalled();
      expect(onExit).not.toHaveBeenCalled();
    });

    it('(d) output past the hold cap ends the hold early and flushes what was held', async () => {
      const info = await manager.runProcess({
        ...target,
        command: "head -c 70000 /dev/zero | tr '\\0' a; sleep 1",
      });

      expect(await manager.awaitInline(info.id)).toBeNull();
      expect(onOutput).toHaveBeenCalled();
      expect(onOutput.mock.calls[0][1].length).toBeGreaterThan(60 * 1024);

      await waitFor(() => onExit.mock.calls.length > 0);
      const total = onOutput.mock.calls.map((c) => c[1]).join('');
      expect(total).toBe('a'.repeat(70000));
    });

    it('(e) the window is clamped below the timeout, so a process the timeout kills is never an inline result', async () => {
      const info = await manager.runProcess({
        ...target,
        command: 'sleep 30',
        timeoutSeconds: 1,
        inlineWindowMs: 5000,
      });

      expect(await manager.awaitInline(info.id)).toBeNull();

      await waitFor(() => onExit.mock.calls.length > 0);
      const [exitInfo] = onExit.mock.calls[0] as [{ timedOut?: boolean }];
      expect(exitInfo.timedOut).toBe(true);
    });

    it('inlineWindowMs: 0 never holds: awaitInline is null at once and output routes through the debounce', async () => {
      const info = await manager.runProcess({ ...target, command: 'echo hi', inlineWindowMs: 0 });

      expect(await manager.awaitInline(info.id)).toBeNull();
      await waitFor(() => onExit.mock.calls.length > 0);
      expect(onOutput.mock.calls.map((c) => c[1])).toEqual(['hi\n']);
    });

    // The promise is captured BEFORE the process is removed, which is the order the
    // run_process tool uses: it awaits the inline result while another call (a kill,
    // a session deletion, a shutdown) can remove the entry. A path that removes the
    // entry without settling the window would leave that await pending forever.
    // Reach (measured, one mutation per row): deleting the closeInlineWindow call of
    // killProcess fails only the killProcess row; the same call in
    // deleteProcessesBySession fails only that row; in disposeAll only that row. Each
    // failing row hangs until the 5 s test timeout, which is the production hang.
    describe.each([
      ['killProcess', (m: InteractiveProcessManager, id: string) => void m.killProcess(id)],
      ['deleteProcessesBySession', (m: InteractiveProcessManager) => void m.deleteProcessesBySession(target.sessionId)],
      ['disposeAll', (m: InteractiveProcessManager) => void m.disposeAll()],
    ] as const)('removing the process inside its window via %s', (_name, remove) => {
      it('settles an already-captured inline result as removed and routes nothing', async () => {
        const info = await manager.runProcess({ ...target, command: 'echo held; sleep 30' });
        const inline = manager.awaitInline(info.id);
        await sleep(200);

        remove(manager, info.id);

        expect(await inline).toEqual({ removed: true });
        await sleep(InteractiveProcessManager.DEBOUNCE_OUTPUT_MS + 150);
        expect(onOutput).not.toHaveBeenCalled();
        expect(onExit).not.toHaveBeenCalled();
      });
    });

    it('awaitInline is null for an unknown process', async () => {
      expect(await manager.awaitInline('missing')).toBeNull();
    });
  });

  // The same ordering/routing contract with and without a window, for a process
  // that outlives it: the window must not change what the callbacks observe.
  describe.each([0, 200])('output-before-exit ordering with inlineWindowMs %d', (inlineWindowMs) => {
    it('delivers every output before the exit for a process that outlives the window', async () => {
      const calls: string[] = [];
      const m = new InteractiveProcessManager(
        (_info, text) => calls.push(`out:${text}`),
        () => calls.push('exit'),
      );
      try {
        await m.runProcess({
          sessionId: 'session-1',
          workerId: 'worker-1',
          command: 'echo a; sleep 1; echo b',
          context: TEST_CONTEXT,
          inlineWindowMs,
        });
        await waitFor(() => calls.includes('exit'));
        expect(calls).toEqual(['out:a\n', 'out:b\n', 'exit']);
      } finally {
        m.disposeAll();
      }
    });
  });

  describe('the live process count and its listener', () => {
    it('counts a spawn from its start, and tells the listener on start, kill and session cleanup', async () => {
      const seen: number[] = [];
      manager.setCountChangeListener((sessionId) => seen.push(manager.countLiveProcesses(sessionId)));

      const starting = manager.runProcess({ ...NO_INLINE, sessionId: 'session-1', workerId: 'w', command: 'sleep 30' });
      expect(manager.countLiveProcesses('session-1')).toBe(1);
      const started = await starting;
      expect(seen[0]).toBe(1);
      expect(seen.at(-1)).toBe(1);

      manager.killProcess(started.id);
      expect(seen.at(-1)).toBe(0);

      await manager.runProcess({ ...NO_INLINE, sessionId: 'session-1', workerId: 'w', command: 'sleep 30' });
      manager.deleteProcessesBySession('session-1');
      expect(seen.at(-1)).toBe(0);
    });

    it('tells the listener when a process exits by itself, and survives a listener that throws', async () => {
      const counts: number[] = [];
      manager.setCountChangeListener((sessionId) => {
        counts.push(manager.countLiveProcesses(sessionId));
        throw new Error('listener broke');
      });

      await manager.runProcess({ ...NO_INLINE, sessionId: 'session-1', workerId: 'w', command: 'true' });

      await waitFor(() => counts.at(-1) === 0);
    });
  });
});
