/**
 * The typed agent command line run by a real login shell through a real PTY: a
 * command that does not exist ends the terminal with 127 and the spawn-failure
 * message.
 *
 * Real-fs placement: the shell needs a working directory it can see, so this
 * file runs in the second (real-fs) `bun test` invocation (`package.json`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { buildInternalQuickSession } from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { bunTerminalProvider } from '../../lib/pty-provider.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { AgentManager } from '../agent-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerManager } from '../worker-manager.js';

const MISSING_COMMAND = 'agent-console-test-missing-agent-command';

/** Keeps the worker's output in memory only; this test writes nothing to disk. */
class NoFileOutput extends WorkerOutputFileManager {
  override bufferOutput(): void {}
  override async forceFlush(): Promise<void> {}
}

describe('typed agent command line in a real shell', () => {
  const originalShell = process.env.SHELL;
  const originalHome = process.env.HOME;

  beforeAll(async () => {
    await assertRealFs('worker-manager-typed-line-real-shell');
    process.env.SHELL = '/bin/sh';
    // A directory without shell start-up files.
    process.env.HOME = import.meta.dir;
    await closeDatabase();
    await initializeDatabase(':memory:');
  });

  afterAll(async () => {
    if (originalShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = originalShell;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await closeDatabase();
  });

  it('ends the terminal with 127 and the spawn-failure message when the agent command is missing', async () => {
    const agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    const agent = await agentManager.registerAgent({ name: 'Missing command', commandTemplate: MISSING_COMMAND });
    const userMode = new SingleUserMode(bunTerminalProvider, {
      id: 'test-user-id',
      username: 'testuser',
      homeDir: import.meta.dir,
    });
    const workerManager = new WorkerManager(userMode, agentManager, new NoFileOutput());

    let reportExit: (exitCode: number) => void = () => {};
    const exited = new Promise<number>((resolve) => { reportExit = resolve; });
    workerManager.setGlobalWorkerExitCallback((_sessionId, _workerId, exitCode) => reportExit(exitCode));

    const worker = workerManager.initializeAgentWorker({
      id: 'agent-missing-command',
      name: 'Agent',
      createdAt: new Date().toISOString(),
      agentId: agent.id,
    });
    await workerManager.activateAgentWorkerPty(worker, {
      session: buildInternalQuickSession(),
      sessionId: 'session-1',
      locationPath: import.meta.dir,
      repositoryEnvVars: {},
      username: 'testuser',
      resolver: new SessionDataPathResolver(`${import.meta.dir}/_quick`, import.meta.dir),
      agentId: agent.id,
      startupIntent: 'fresh',
      revived: false,
    });
    const pty = worker.pty!;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exitCode = await Promise.race([
        exited,
        new Promise<'still running'>((resolve) => { timer = setTimeout(() => resolve('still running'), 30_000); }),
      ]);

      expect(exitCode).toBe(127);
      expect(worker.pty).toBeNull();
      expect(worker.outputBuffer).toContain('[internal:agent-spawn-failed]');
      expect(worker.outputBuffer).toContain(MISSING_COMMAND);
    } finally {
      clearTimeout(timer);
      // Left running only when the assertion above failed; a shell ignores SIGTERM.
      if (worker.pty !== null) pty.kill('SIGHUP');
    }
  }, 60_000);
});
