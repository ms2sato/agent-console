/**
 * `InteractiveProcessManager` with real processes: what happens to a command's descendants. It reads the real
 * `/proc`, so it runs in the real-fs `bun test` invocation (`packages/server/package.json`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { InteractiveProcessManager } from '../interactive-process-manager.js';
import type { CallerCommandContext } from '../caller-command-execution.js';

const TEST_CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: 'session-1',
  isDesignatedOrchestrator: false,
  sandboxConfig: null,
  bashRules: null,
};

// Output and exit are not what these tests are about, so no process waits in the inline window.
const NO_INLINE = { inlineWindowMs: 0, context: TEST_CONTEXT } as const;

// A shell that backgrounds a grandchild and waits: signalling only the shell
// leaves the grandchild running. These use the real spawn (direct branch).
describe('InteractiveProcessManager: descendant cleanup via process group (direct branch)', () => {
  let manager: InteractiveProcessManager;

  beforeEach(async () => {
    await assertRealFs('interactive-process-manager process group');
    manager = new InteractiveProcessManager(
      () => {},
      () => {},
    );
  });

  afterEach(() => {
    manager.disposeAll();
  });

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

  function isAlive(
    pid: number,
    readStat: (path: string) => string = (path) =>
      readFileSync(path, 'utf8'),
  ): boolean {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    // Without /proc a zombie cannot be told from a live process: fail loudly
    // rather than reporting the grandchild as gone.
    if (!existsSync('/proc/self/stat')) {
      throw new Error('/proc is unavailable; cannot decide whether the grandchild is alive');
    }
    // A killed grandchild may linger as a zombie until reaped; treat as gone.
    try {
      const stat = readStat(`/proc/${pid}/stat`);
      return !stat.includes(') Z ');
    } catch (err) {
      // Vanished between the liveness probe and the read: gone (ENOENT when
      // the open fails, ESRCH when the process is reaped after the open).
      // Anything else (e.g. EACCES) is inconclusive and must not pass the test.
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'ESRCH') return false;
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
    return `${tmpdir()}/ipm-grandchild-${crypto.randomUUID()}.pid`;
  }

  it('counts a process reaped between the open and the read of its stat file as gone', async () => {
    const child = Bun.spawn(['sleep', '30']);
    let fd: number | undefined;
    try {
      const opened = openSync(`/proc/${child.pid}/stat`, 'r');
      fd = opened;
      child.kill();
      await child.exited;
      // Reading the descriptor of the reaped process is the kernel's own ESRCH.
      const readReaped = () => readFileSync(opened, 'utf8');
      expect(readReaped).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      // This process stands in for the one the liveness probe still saw.
      expect(isAlive(process.pid, readReaped)).toBe(false);
    } finally {
      if (fd !== undefined) closeSync(fd);
      child.kill();
    }
  });

  it('does not count a stat file it may not read as gone', () => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    expect(() => isAlive(process.pid, () => { throw denied; })).toThrow(denied);
  });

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
