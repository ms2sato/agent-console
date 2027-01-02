/**
 * `createAppContext` call sites that need a real disk: the bootstrap config (a real temp directory and
 * a real scratch git repository, checked with real git) and the restore of persisted conditional
 * wakeups (a database file that a second boot reads). They run in the second (real-fs) `bun test`
 * invocation listed in `package.json`, and call `assertRealFs` first.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAppContext, createTestContext, shutdownAppContext, type AppContext } from '../app-context.js';
import { getConfigDir } from '../lib/config.js';
import { serverConfig } from '../lib/server-config.js';
import { rootLogger } from '../lib/logger.js';
import * as applySessions from '../services/bootstrap/apply-sessions.js';
import { assertRealFs } from './utils/memfs-detection.js';
import { createScratchGitRepo, type ScratchGitRepo } from './utils/scratch-git.js';
import { SqliteConditionalWakeupRepository } from '../repositories/sqlite-conditional-wakeup-repository.js';
import { SqliteUserRepository } from '../repositories/sqlite-user-repository.js';
import {
  buildPersistedAgentWorker,
  buildPersistedQuickSession,
  buildPersistedTerminalWorker,
  buildPersistedWorktreeSession,
} from './utils/build-test-data.js';

// Above the 5 s default: full boots on a real disk plus child processes (one case measured 1.4 to 3.3 s under ordinary load).
const BOOT_TIMEOUT_MS = 30_000;

describe('bootstrap config call site (createAppContext only)', () => {
  let appContext: AppContext | null = null;
  let workDir: string;
  let scratch: ScratchGitRepo;
  let configPath: string;
  const secret = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  const endpointId = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
  const originalFile = serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE;
  const originalDryRun = serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN;
  let originalHome: string | undefined;

  beforeEach(async () => {
    await assertRealFs('app-context-bootstrap-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'app-context-bootstrap-')));
    // createAppContext touches the config dir (legacy message-file rename): keep it off the operator's.
    originalHome = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = path.join(workDir, 'agent-console-home');
    scratch = await createScratchGitRepo({ parentDir: workDir, initialCommit: false });
    const secretPath = path.join(workDir, 'secret');
    configPath = path.join(workDir, 'bootstrap.yaml');
    await writeFile(secretPath, `${secret}\n`);
    await writeFile(
      configPath,
      [
        'version: 1',
        'repositories:',
        '  - key: app',
        `    path: ${scratch.dir}`,
        'inboundWebhooks:',
        `  - id: ${endpointId}`,
        '    repository: app',
        '    label: alerts',
        '    instruction: Handle it',
        `    secretFile: ${secretPath}`,
        '',
      ].join('\n'),
    );
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    Object.assign(serverConfig, {
      AGENT_CONSOLE_BOOTSTRAP_FILE: originalFile,
      AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: originalDryRun,
    });
    if (appContext) {
      await shutdownAppContext(appContext);
      appContext = null;
    }
    await scratch.cleanup();
    await rm(workDir, { recursive: true, force: true });
  });

  it('makes a session keeper once the session pass has run, and stops it first at shutdown', async () => {
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });
    const context = await createAppContext({ dbPath: ':memory:' });
    appContext = context;
    expect(context.managedSessions?.getKeeper()).toBeNull();
    const pauseParticipant = spyOn(context.sessionManager, 'registerPauseParticipant');
    const deletedListener = spyOn(context.sessionManager, 'addSessionDeletedListener');

    await context.startBootstrapSessions?.();

    // A pause and a deletion reach the keeper.
    expect(pauseParticipant.mock.calls.map((call) => call[0])).toEqual(['managed-session-keeper']);
    expect(deletedListener).toHaveBeenCalledTimes(1);

    expect(context.managedSessions?.getKeeper()).not.toBeNull();
    const order: string[] = [];
    const stop = spyOn(context.managedSessions!, 'stop').mockImplementation(() => void order.push('keeper'));
    const dispose = context.sessionManager.dispose.bind(context.sessionManager);
    spyOn(context.sessionManager, 'dispose').mockImplementation(() => {
      order.push('sessions');
      dispose();
    });
    try {
      await shutdownAppContext(context);
      appContext = null;
    } finally {
      stop.mockRestore();
    }
    expect(order.slice(0, 2)).toEqual(['keeper', 'sessions']);
  }, BOOT_TIMEOUT_MS);

  it('counts a session of the config as managed once the pass has run, and sends it to the clients again', async () => {
    await writeFile(configPath, ['sessions:', '  - key: watch', '    repository: app', '    branch: ops/watch', ''].join('\n'), { flag: 'a' });
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });
    const context = await createAppContext({ dbPath: ':memory:' });
    appContext = context;
    // A paused session already bound to the entry: the pass finds it and starts nothing.
    const { id: repositoryId } = await context.db.selectFrom('repositories').select('id').executeTakeFirstOrThrow();
    await context.sessionRepository.save(
      buildPersistedWorktreeSession({
        id: 'declared-session',
        repositoryId,
        worktreeId: 'ops/watch',
        locationPath: scratch.dir,
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1' })],
      }),
    );
    await context.db
      .insertInto('bootstrap_bindings')
      .values({ kind: 'session', key: 'watch', resource_id: 'declared-session', created_at: '2026-01-01T00:00:00.000Z' })
      .execute();
    const sent: Array<{ id: string; managedByConfig?: boolean }> = [];
    context.sessionManager.setSessionLifecycleCallbacks({
      onSessionPaused: ({ id, managedByConfig }) => void sent.push({ id, managedByConfig }),
    });
    expect(context.isManagedSession('declared-session')).toBe(false);

    await context.startBootstrapSessions?.();

    expect(context.isManagedSession('declared-session')).toBe(true);
    expect(sent).toEqual([{ id: 'declared-session', managedByConfig: true }]);

    await context.sessionManager.forceDeleteSession('declared-session');

    expect(context.isManagedSession('declared-session')).toBe(false);
  }, BOOT_TIMEOUT_MS);

  it('starts without a session keeper when what its check needs cannot be built', async () => {
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });
    const context = await createAppContext({ dbPath: ':memory:' });
    appContext = context;
    const pauseParticipant = spyOn(context.sessionManager, 'registerPauseParticipant');
    const deletedListener = spyOn(context.sessionManager, 'addSessionDeletedListener');
    const build = spyOn(applySessions, 'bootstrapEntryPlans').mockImplementation(() => {
      throw new TypeError('cannot build');
    });
    const errorSpy = spyOn(rootLogger, 'error');
    try {
      await context.startBootstrapSessions?.();

      expect(build).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls.map((call) => call[0] as unknown)).toEqual([{ errorName: 'TypeError' }]);
    } finally {
      build.mockRestore();
      errorSpy.mockRestore();
    }
    expect(context.managedSessions?.getKeeper()).toBeNull();
    expect(pauseParticipant).not.toHaveBeenCalled();
    expect(deletedListener).not.toHaveBeenCalled();
    // The relay is closed: a later exit is not held for a keeper that will never be.
    context.managedSessions!.relay.push({
      sessionId: 's1',
      workerId: 'w1',
      exit: { typedInitialPrompt: false, exitCode: 1, signal: null, exitedAt: 0, uptimeMs: 0, lastHumanInputAt: null },
    });
    expect(context.managedSessions!.relay.heldCount()).toBe(0);
  }, BOOT_TIMEOUT_MS);

  it.each([
    ['without a config file', { AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false }, undefined],
    ['on a dry run', { AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: true }, 'file'],
    ['with a rejected file', { AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false }, 'broken'],
  ] as const)('makes no session keeper %s', async (_name, settings, file) => {
    if (file === 'broken') await writeFile(configPath, 'version: [1\n');
    Object.assign(serverConfig, { ...settings, AGENT_CONSOLE_BOOTSTRAP_FILE: file === undefined ? undefined : configPath });

    appContext = await createAppContext({ dbPath: ':memory:' });
    await appContext.startBootstrapSessions?.();

    expect(appContext.managedSessions?.getKeeper() ?? null).toBeNull();
  }, BOOT_TIMEOUT_MS);

  it('createAppContext applies the configured file before it returns', async () => {
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });

    appContext = await createAppContext({ dbPath: ':memory:' });

    expect(getConfigDir().startsWith(workDir)).toBe(true);
    expect((await appContext.db.selectFrom('repositories').select('path').execute()).map((r) => r.path)).toEqual([scratch.dir]);
    expect(await appContext.inboundWebhookEndpointRepository.findWithSecretById(endpointId)).not.toBeNull();
    expect(await appContext.db.selectFrom('bootstrap_bindings').select('key').execute()).toEqual([{ key: 'app' }]);
  }, BOOT_TIMEOUT_MS);

  it('with the dry-run switch on, createAppContext writes nothing', async () => {
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: true });

    appContext = await createAppContext({ dbPath: ':memory:' });

    expect(await appContext.db.selectFrom('repositories').selectAll().execute()).toEqual([]);
    expect(await appContext.db.selectFrom('inbound_webhook_endpoints').selectAll().execute()).toEqual([]);
    expect(await appContext.db.selectFrom('bootstrap_bindings').selectAll().execute()).toEqual([]);
  }, BOOT_TIMEOUT_MS);

  it('a broken file does not stop createAppContext and applies nothing', async () => {
    await writeFile(configPath, 'version: [1\n');
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });

    appContext = await createAppContext({ dbPath: ':memory:' });

    expect(await appContext.db.selectFrom('repositories').selectAll().execute()).toEqual([]);
  }, BOOT_TIMEOUT_MS);

  it('createTestContext never applies the bootstrap config', async () => {
    Object.assign(serverConfig, { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath, AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: false });

    appContext = await createTestContext();

    expect(await appContext.db.selectFrom('repositories').selectAll().execute()).toEqual([]);
  }, BOOT_TIMEOUT_MS);
});

describe('conditional wakeup restore (createAppContext)', () => {
  let appContext: AppContext | null = null;
  let workDir: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    await assertRealFs('app-context-bootstrap-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'app-context-wakeup-restore-')));
    originalHome = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = path.join(workDir, 'agent-console-home');
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    if (appContext) {
      await shutdownAppContext(appContext);
      appContext = null;
    }
    await rm(workDir, { recursive: true, force: true });
  });

  it('createAppContext restores persisted conditional wakeups of a paused session and drops those of a missing worker', async () => {
    // A real file: the second boot has to read what the first one wrote.
    const dbPath = path.join(workDir, 'restore.db');
    const first = await createAppContext({ dbPath });
    appContext = first;
    await first.sessionRepository.save(
      buildPersistedWorktreeSession({
        id: 'paused-session',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1' })],
      }),
    );
    const record = {
      sessionId: 'paused-session',
      intervalSeconds: 30,
      conditionScript: 'exit 1',
      onTrueMessage: 'done',
      timeoutSeconds: null,
      onTimeoutMessage: null,
      timeoutDeadlineAt: null,
      timeoutRemainingMs: null,
      requestUsername: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const written = new SqliteConditionalWakeupRepository(first.db);
    await written.insert({ ...record, id: 'kept', workerId: 'w1' });
    await written.insert({ ...record, id: 'orphan', workerId: 'gone' });
    await shutdownAppContext(first);
    appContext = null;

    appContext = await createAppContext({ dbPath });

    expect(appContext.conditionalWakeupManager.listWakeups('paused-session').map((w) => [w.id, w.status])).toEqual([
      ['kept', 'suspended'],
    ]);
    const rows = await new SqliteConditionalWakeupRepository(appContext.db).findAll();
    expect(rows.map((row) => row.id)).toEqual(['kept']);
  }, BOOT_TIMEOUT_MS);

  it('createAppContext restores only the rows that match the current owner of their session', async () => {
    const dbPath = path.join(workDir, 'owner.db');
    const first = await createAppContext({ dbPath });
    appContext = first;
    const owner = await first.userRepository.upsertByOsUid(9601, 'restore-owner', '/home/restore-owner');
    // `sessions.created_by` is a foreign key, so an owner the second boot cannot find is made by the lookup.
    const lost = await first.userRepository.upsertByOsUid(9602, 'restore-lost', '/home/restore-lost');
    for (const [id, createdBy] of [
      ['owned-session', owner.id],
      ['orphaned-session', lost.id],
    ] as const) {
      await first.sessionRepository.save(
        buildPersistedWorktreeSession({
          id,
          createdBy,
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          workers: [buildPersistedAgentWorker({ id: `${id}-worker` })],
        }),
      );
    }
    const written = new SqliteConditionalWakeupRepository(first.db);
    const insert = (id: string, sessionId: string, requestUsername: string | null) =>
      written.insert({
        id,
        sessionId,
        workerId: `${sessionId}-worker`,
        intervalSeconds: 30,
        conditionScript: 'exit 1',
        onTrueMessage: 'done',
        timeoutSeconds: null,
        onTimeoutMessage: null,
        timeoutDeadlineAt: null,
        timeoutRemainingMs: null,
        requestUsername,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    await insert('current', 'owned-session', 'restore-owner');
    await insert('previous', 'owned-session', 'somebody-else');
    await insert('unresolved', 'orphaned-session', null);
    await shutdownAppContext(first);
    appContext = null;

    const realFindById = SqliteUserRepository.prototype.findById;
    const findSpy = spyOn(SqliteUserRepository.prototype, 'findById').mockImplementation(function (
      this: SqliteUserRepository,
      id: string,
    ) {
      return id === lost.id ? Promise.resolve(null) : realFindById.call(this, id);
    });
    try {
      appContext = await createAppContext({ dbPath });
    } finally {
      findSpy.mockRestore();
    }

    expect(appContext.conditionalWakeupManager.listWakeups('owned-session').map((w) => w.id)).toEqual(['current']);
    expect(appContext.conditionalWakeupManager.listWakeups('orphaned-session')).toEqual([]);
  }, BOOT_TIMEOUT_MS);

  it('a restored wakeup naming a plain terminal is refused at completion: nothing typed, row gone', async () => {
    // Resuming writes the worker's output under the config dir, which must exist.
    await mkdir(path.join(workDir, 'agent-console-home'), { recursive: true });
    const dbPath = path.join(workDir, 'terminal.db');
    const first = await createAppContext({ dbPath });
    appContext = first;
    await first.sessionRepository.save(
      buildPersistedQuickSession({
        id: 'terminal-session',
        locationPath: workDir,
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedTerminalWorker({ id: 't1' })],
      }),
    );
    // Written straight to the table: creation now refuses a terminal target.
    await new SqliteConditionalWakeupRepository(first.db).insert({
      id: 'terminal-wakeup',
      sessionId: 'terminal-session',
      workerId: 't1',
      intervalSeconds: 30,
      conditionScript: 'exit 0',
      onTrueMessage: 'done',
      timeoutSeconds: null,
      onTimeoutMessage: null,
      timeoutDeadlineAt: null,
      timeoutRemainingMs: null,
      requestUsername: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await shutdownAppContext(first);
    appContext = null;

    appContext = await createAppContext({ dbPath });
    const { sessionManager, db } = appContext;
    const delivery = spyOn(sessionManager, 'deliverWorkerNotification');
    try {
      expect(await sessionManager.resumeSession('terminal-session')).not.toBeNull();
      const worker = sessionManager.getWorker('terminal-session', 't1');
      if (worker?.type !== 'terminal' || !worker.pty) throw new Error('the terminal worker has no PTY');
      const write = spyOn(worker.pty, 'write');

      const rows = () => new SqliteConditionalWakeupRepository(db).findAll();
      const deadline = Date.now() + BOOT_TIMEOUT_MS / 2;
      while ((await rows()).length > 0 && Date.now() < deadline) await Bun.sleep(20);

      expect(await rows()).toEqual([]);
      expect(delivery).toHaveBeenCalledTimes(1);
      // The completion, not the notice for a row that could not be restored, which is refused the same way.
      expect(delivery.mock.calls[0]![2].fields).toMatchObject({ wakeupId: 'terminal-wakeup', status: 'completed_true' });
      const result = await delivery.mock.results[0]!.value;
      expect(write).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: false, reason: 'unsupported-worker' });
      // The spy does see what reaches this terminal.
      sessionManager.writeWorkerInput('terminal-session', 't1', '\n');
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      delivery.mockRestore();
      // shutdownAppContext does not end PTY workers.
      await sessionManager.deleteSession('terminal-session');
    }
  }, BOOT_TIMEOUT_MS);
});
