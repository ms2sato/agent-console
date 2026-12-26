/**
 * Client-Server Boundary Test: the bootstrap's restart prompt (kind `internal-restart-prompt`) reaching an
 * embedded-agent worker.
 *
 * The real session port (`createBootstrapSessionDeps(...).notices.deliverRestartNotice`) -> real
 * `SessionManager` -> `EmbeddedAgentWorkerService` -> the command written to the loop's stdin, parsed with
 * the command schema the child uses, and the persisted `user-message` row. A fake subprocess stands in for
 * the loop (same setup as embedded-agent-worker-interrupted-notification-boundary.test.ts).
 *
 * Without the kind in `PTY_NOTIFICATION_KINDS` the server event schema rejects the row.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as v from 'valibot';
import { EmbeddedAgentCommandSchema, EmbeddedAgentServerEventSchema } from '@agent-console/shared';

import { setupMemfs, cleanupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyFactory } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { resetGitMocks } from '@agent-console/server/src/__tests__/utils/mock-git-helper';
import { initializeDatabase, closeDatabase, getDatabase } from '@agent-console/server/src/database/connection';
import { JobQueue } from '@agent-console/server/src/jobs/job-queue';
import { registerJobHandlers } from '@agent-console/server/src/jobs/handlers';
import { WorkerOutputFileManager } from '@agent-console/server/src/lib/worker-output-file';
import { SessionManager } from '@agent-console/server/src/services/session-manager';
import { createBootstrapSessionDeps, type BootstrapSessionPortsSource } from '@agent-console/server/src/services/bootstrap/session-ports';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { AgentManager } from '@agent-console/server/src/services/agent-manager';
import { SqliteAgentRepository } from '@agent-console/server/src/repositories/sqlite-agent-repository';
import { EmbeddedAgentManager } from '@agent-console/server/src/services/embedded-agent-manager';
import { SqliteEmbeddedAgentRepository } from '@agent-console/server/src/repositories/sqlite-embedded-agent-repository';
import { SqliteUserRepository } from '@agent-console/server/src/repositories/sqlite-user-repository';
import { JsonSessionRepository } from '@agent-console/server/src/repositories/index';
import { AnnotationService } from '@agent-console/server/src/services/annotation-service';
import { McpTokenRegistry } from '@agent-console/server/src/mcp/mcp-auth';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup } from '@agent-console/server/src/__tests__/utils/repository-lookup-mock';
import type { SpawnAsUserFn, SpawnAsUserOpts } from '@agent-console/server/src/services/privilege-elevation';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '@agent-console/server/src/__tests__/utils/fake-spawn-as-user';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory();

function makeFakeSpawn(): {
  fn: SpawnAsUserFn;
  captured: SpawnAsUserOpts[];
  stdinWrites: string[];
} {
  const captured: SpawnAsUserOpts[] = [];
  const stdinWrites: string[] = [];
  const stdout = new ReadableStream<Uint8Array>({ start() {} });
  const stderr = new ReadableStream<Uint8Array>({ start() {} });
  const exited = new Promise<number>(() => {
    // Never resolves — this test never deactivates the worker.
  });
  const stdin: FakeFileSink = {
    write: (chunk: string | Uint8Array) => {
      stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      return 0;
    },
    end: () => {
      return 0;
    },
    flush: () => 0,
  };
  const subprocess: FakeSubprocess = { pid: 8889, exited, stdin, stdout, stderr, kill: () => {} };
  const fn: SpawnAsUserFn = (opts) => {
    captured.push(opts);
    return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  };
  return { fn, captured, stdinWrites };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('Client-Server Boundary: deliverWorkerNotification, embedded-agent target for a bootstrap restart prompt', () => {
  let sessionManager: SessionManager;
  let embeddedAgentManager: EmbeddedAgentManager;
  let jobQueue: JobQueue;
  let fake: ReturnType<typeof makeFakeSpawn>;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');

    jobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(jobQueue, new WorkerOutputFileManager());

    ptyFactory.reset();
    resetGitMocks();
    fake = makeFakeSpawn();

    const db = getDatabase();
    const agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    embeddedAgentManager = await EmbeddedAgentManager.create(new SqliteEmbeddedAgentRepository(db));
    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue,
      agentManager,
      embeddedAgentManager,
      annotationService: new AnnotationService(),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      spawnAsUserFn: fake.fn,
    });
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
  });

  // Mutation (M1): sending `internal-message` with a path instead of the new kind (session-ports.ts) fails
  // this test, "a restart prompt sent through the bootstrap port reaches the worker as a user message holding
  // the text".
  it('a restart prompt sent through the bootstrap port reaches the worker as a user message holding the text', async () => {
    const userRepository = new SqliteUserRepository(getDatabase());
    const owner = await userRepository.upsertByOsUid(97534, 'restart-owner', '/home/restart-owner');
    const definition = await embeddedAgentManager.createEmbeddedAgent(
      { engine: 'openai-api', name: 'Local model', provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' } },
      owner.id,
    );
    const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path' }, { createdBy: owner.id });
    const worker = await sessionManager.createWorker(session.id, { type: 'embedded-agent', embeddedAgentId: definition.id });
    expect(worker).not.toBeNull();
    // Only the delivery port is exercised; it uses the session manager and nothing else.
    const { notices } = createBootstrapSessionDeps({ sessionManager } as unknown as BootstrapSessionPortsSource);

    const result = await notices.deliverRestartNotice(session.id, worker!.id, 'watch', 'RESTART-MARKER step one\nstep two');
    expect(result).toEqual({ ok: true });

    await waitFor(() => fake.stdinWrites.join('').includes('RESTART-MARKER'));
    const commands = fake.stdinWrites
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => v.parse(EmbeddedAgentCommandSchema, JSON.parse(line)));
    const command = commands.find((c) => c.type === 'user-message');
    if (command?.type !== 'user-message') throw new Error('expected a user-message command');
    expect(command.text).toContain('[internal:restart-prompt]');
    // Newlines travel as spaces: the whole prompt is on the notification's one line.
    expect(command.text).toContain("prompt='RESTART-MARKER step one step two'");

    await waitFor(async () => {
      const hist = await sessionManager.getWorkerOutputHistory(session.id, worker!.id, 0);
      return !!hist && hist.data.includes('user-message');
    });
    const history = await sessionManager.getWorkerOutputHistory(session.id, worker!.id, 0);
    const row = (history!.data as string)
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as unknown)
      .find((parsed) => (parsed as { type?: string }).type === 'user-message');
    const parsed = v.parse(EmbeddedAgentServerEventSchema, row);
    if (parsed.type !== 'user-message') throw new Error('expected a user-message event');
    expect(parsed.notification?.kind).toBe('internal-restart-prompt');
  });
});
