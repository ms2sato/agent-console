/**
 * `createAppContext` call sites that need a real disk: the bootstrap config (a real temp directory and
 * a real scratch git repository, checked with real git) and the restore of persisted conditional
 * wakeups (a database file that a second boot reads). They run in the second (real-fs) `bun test`
 * invocation listed in `package.json`, and call `assertRealFs` first.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAppContext, createTestContext, shutdownAppContext, type AppContext } from '../app-context.js';
import { getConfigDir } from '../lib/config.js';
import { serverConfig } from '../lib/server-config.js';
import { assertRealFs } from './utils/memfs-detection.js';
import { createScratchGitRepo, type ScratchGitRepo } from './utils/scratch-git.js';
import { SqliteConditionalWakeupRepository } from '../repositories/sqlite-conditional-wakeup-repository.js';
import { SqliteUserRepository } from '../repositories/sqlite-user-repository.js';
import { buildPersistedAgentWorker, buildPersistedWorktreeSession } from './utils/build-test-data.js';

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
});
