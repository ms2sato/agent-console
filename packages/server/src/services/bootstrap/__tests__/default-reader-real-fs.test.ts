/**
 * The default file reader of `runBootstrap` against real special files. A path to a FIFO would block a
 * plain read forever and stop the start-up, so the reader must refuse anything that is not a regular
 * file before reading. It needs a real FIFO and a real directory, so it runs in the second (real-fs)
 * `bun test` invocation listed in `package.json`.
 *
 * The FIFO is never opened for writing here: a reader that does open it blocks until the race timer
 * below wins, which fails the test instead of hanging the run.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Repository } from '@agent-console/shared';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertRealFs } from '../../../__tests__/utils/memfs-detection.js';
import type { Database } from '../../../database/schema.js';
import { initializeDatabase } from '../../../database/connection.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import { SqliteInboundWebhookEndpointRepository } from '../../../repositories/sqlite-inbound-webhook-endpoint-repository.js';
import { SqliteRepositoryRepository } from '../../../repositories/sqlite-repository-repository.js';
import { runBootstrap, type BootstrapRepositoryPort } from '../apply.js';
import type { BootstrapLogger } from '../report.js';

const EP1 = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const WAIT_MS = 3000;

interface LogLine {
  level: string;
  obj: Record<string, unknown>;
  msg: string;
}

describe('runBootstrap default reader (real files)', () => {
  let workDir: string;
  let fifo: string;
  let db: Kysely<Database>;
  let logs: LogLine[];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const logger: BootstrapLogger = {
    info: (obj, msg) => void logs.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj, msg) => void logs.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => void logs.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };

  async function repositoriesPort(): Promise<BootstrapRepositoryPort> {
    const store = new SqliteRepositoryRepository(db);
    const byId = new Map<string, Repository>();
    return {
      getRepository: (id) => byId.get(id),
      getAllRepositories: () => [...byId.values()],
      registerRepository: async (repoPath) => {
        const repo: Repository = {
          id: 'reg-1',
          name: 'app',
          path: repoPath,
          createdAt: '2026-12-19T10:00:00.000Z',
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        };
        await store.save(repo);
        byId.set(repo.id, repo);
        return repo;
      },
    };
  }

  /** Runs the start-up with the DEFAULT reader; a start-up that does not finish in time fails the test. */
  async function startUp(configPath: string): Promise<void> {
    logs = [];
    const finished = runBootstrap({
      file: configPath,
      dryRun: false,
      repositories: await repositoriesPort(),
      bindings: new SqliteBootstrapBindingRepository(db),
      endpoints: new SqliteInboundWebhookEndpointRepository(db),
      logger,
      inspectRepositoryPath: async () => null,
    }).then(() => 'finished' as const);
    const timedOut = new Promise<'timed out'>((resolve) => {
      timer = setTimeout(() => resolve('timed out'), WAIT_MS);
    });
    expect(await Promise.race([finished, timedOut])).toBe('finished');
    clearTimeout(timer);
  }

  const configWith = (secretFile: string) =>
    `version: 1\nrepositories:\n  - key: app\n    path: ${workDir}\ninboundWebhooks:\n` +
    `  - id: ${EP1}\n    repository: app\n    label: l\n    instruction: i\n    secretFile: ${secretFile}\n`;

  beforeEach(async () => {
    await assertRealFs('default-reader-real-fs');
    workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bootstrap-default-reader-')));
    fifo = path.join(workDir, 'pipe');
    const made = Bun.spawnSync(['mkfifo', fifo]);
    if (made.exitCode !== 0) throw new Error('mkfifo failed');
    db = await initializeDatabase(':memory:');
  });

  afterEach(async () => {
    clearTimeout(timer);
    await db.destroy();
    await rm(workDir, { recursive: true, force: true });
  });

  it('a config path that is a FIFO is rejected as a whole, without blocking', async () => {
    await startUp(fifo);

    const rejected = logs.filter((l) => l.msg === 'Bootstrap: config rejected');
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.obj.reason)).toStartWith('config file cannot be read');
  });

  it('a config path that is a directory is rejected as a whole', async () => {
    await startUp(workDir);

    const rejected = logs.filter((l) => l.msg === 'Bootstrap: config rejected');
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.obj.reason)).toStartWith('config file cannot be read');
  });

  it('a secretFile that is a FIFO fails that entry only and names the secret file path', async () => {
    const cfg = path.join(workDir, 'bootstrap.yaml');
    await writeFile(cfg, configWith(fifo));

    await startUp(cfg);

    const failed = logs.filter((l) => l.msg === 'Bootstrap: entry failed');
    expect(failed).toHaveLength(1);
    expect(String(failed[0]!.obj.reason)).toContain(fifo);
    expect(await new SqliteInboundWebhookEndpointRepository(db).findWithSecretById(EP1)).toBeNull();
  });

  it('a secretFile that is a directory fails that entry', async () => {
    const cfg = path.join(workDir, 'bootstrap.yaml');
    await writeFile(cfg, configWith(workDir));

    await startUp(cfg);

    const failed = logs.filter((l) => l.msg === 'Bootstrap: entry failed');
    expect(failed).toHaveLength(1);
    expect(String(failed[0]!.obj.reason)).toContain(workDir);
  });

  it('positive control: regular config and secret files are read and the endpoint is created', async () => {
    const cfg = path.join(workDir, 'bootstrap.yaml');
    const secret = path.join(workDir, 'secret');
    await writeFile(cfg, configWith(secret));
    await writeFile(secret, `${SECRET}\n`);

    await startUp(cfg);

    expect(logs.filter((l) => l.msg === 'Bootstrap: entry failed')).toEqual([]);
    expect(await new SqliteInboundWebhookEndpointRepository(db).findWithSecretById(EP1)).not.toBeNull();
  });
});
