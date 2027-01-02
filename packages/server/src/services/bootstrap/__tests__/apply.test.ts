/**
 * Bootstrap apply: real SQLite (bindings, endpoints, repositories rows), a fake repository manager
 * that writes the same `repositories` table, injected file reads and a capturing logger. Spec:
 * docs/design/bootstrap-config.md.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Repository } from '@agent-console/shared';
import type { Database } from '../../../database/schema.js';
import { initializeDatabase } from '../../../database/connection.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import { SqliteInboundWebhookEndpointRepository } from '../../../repositories/sqlite-inbound-webhook-endpoint-repository.js';
import { SqliteRepositoryRepository } from '../../../repositories/sqlite-repository-repository.js';
import { constants } from 'node:fs';
import {
  readRegularTextFile,
  runBootstrap,
  type BootstrapRepositoryPort,
  type RepositoryPathProblem,
} from '../apply.js';
import type { BootstrapLogger } from '../report.js';

const CFG = '/etc/bootstrap.yaml';
const SECRET_A = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const SECRET_B = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const EP1 = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
const EP2 = '8d2f1e2f-3b4c-4d6e-9fa0-112233445566';
const FIXED_NOW = new Date('2026-12-19T10:00:00.000Z');

interface LogLine {
  level: 'info' | 'warn' | 'error';
  obj: Record<string, unknown>;
  msg: string;
}

/** A repository manager stand-in whose registrations land in the real `repositories` table. */
class FakeRepositories implements BootstrapRepositoryPort {
  readonly byId = new Map<string, Repository>();
  registerCalls: string[] = [];
  /** Paths the registrar itself refuses (its own validation); the default refuses nothing. */
  refuse: (repoPath: string) => boolean = () => false;
  private counter = 0;
  constructor(private store: SqliteRepositoryRepository) {}

  getRepository(id: string) {
    return this.byId.get(id);
  }
  getAllRepositories() {
    return [...this.byId.values()];
  }
  async registerRepository(repoPath: string): Promise<Repository> {
    this.registerCalls.push(repoPath);
    if (this.refuse(repoPath)) throw new TypeError('refused with a message that must not be logged');
    const repo: Repository = {
      id: `reg-${++this.counter}`,
      name: repoPath.split('/').pop()!,
      path: repoPath,
      createdAt: FIXED_NOW.toISOString(),
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    };
    await this.store.save(repo);
    this.byId.set(repo.id, repo);
    return repo;
  }
  /** A repository somebody registered by hand. */
  async addByHand(id: string, repoPath: string): Promise<void> {
    const repo: Repository = {
      id,
      name: repoPath.split('/').pop()!,
      path: repoPath,
      createdAt: '2020-01-01T00:00:00.000Z',
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    };
    await this.store.save(repo);
    this.byId.set(id, repo);
  }
  /** The repository row vanishes (unregistered by hand). */
  forget(id: string) {
    this.byId.delete(id);
  }
}

const countRows = async (db: Kysely<Database>, table: 'repositories' | 'inbound_webhook_endpoints' | 'bootstrap_bindings') =>
  (await db.selectFrom(table).selectAll().execute()).length;

function repoYaml(...entries: Array<[string, string]>): string {
  return entries.map(([key, p]) => `  - key: ${key}\n    path: ${p}\n`).join('');
}

function endpointYaml(id: string, repository: string, secretFile: string, over: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    label: 'alerts',
    instruction: JSON.stringify('Do the thing'),
    ...over,
  };
  return (
    `  - id: ${id}\n    repository: ${repository}\n    secretFile: ${secretFile}\n` +
    Object.entries(fields)
      .map(([k, val]) => `    ${k}: ${val}\n`)
      .join('')
  );
}

function config(repos: string, endpoints = ''): string {
  return `version: 1\nrepositories:\n${repos}${endpoints ? `inboundWebhooks:\n${endpoints}` : ''}`;
}

describe('runBootstrap', () => {
  let db: Kysely<Database>;
  let fake: FakeRepositories;
  let bindings: SqliteBootstrapBindingRepository;
  let endpoints: SqliteInboundWebhookEndpointRepository;
  let files: Map<string, string>;
  let reads: string[];
  let pathProblems: Map<string, RepositoryPathProblem>;
  let logs: LogLine[];

  const logger: BootstrapLogger = {
    info: (obj, msg) => void logs.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj, msg) => void logs.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => void logs.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };

  async function run(text: string | null, opts: { dryRun?: boolean; file?: string | undefined } = {}) {
    if (text !== null) files.set(CFG, text);
    logs = [];
    await runBootstrap({
      file: 'file' in opts ? opts.file : CFG,
      dryRun: opts.dryRun ?? false,
      repositories: fake,
      bindings,
      endpoints,
      logger,
      now: () => FIXED_NOW,
      readTextFile: async (p) => {
        reads.push(p);
        const content = files.get(p);
        if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return content;
      },
      inspectRepositoryPath: async (p) => pathProblems.get(p) ?? null,
    });
  }

  const lines = (msg: string) => logs.filter((l) => l.msg === msg);
  const decisionsOf = (): Record<string, string> => {
    const report = lines('Bootstrap: start report')[0]!;
    return Object.fromEntries(
      (report.obj.entries as Array<{ kind: string; key: string; decision: string }>).map((e) => [`${e.kind}:${e.key}`, e.decision]),
    );
  };
  const counts = () => lines('Bootstrap: start report')[0]!.obj.counts as Record<string, number>;

  beforeEach(async () => {
    db = await initializeDatabase(':memory:');
    fake = new FakeRepositories(new SqliteRepositoryRepository(db));
    bindings = new SqliteBootstrapBindingRepository(db);
    endpoints = new SqliteInboundWebhookEndpointRepository(db);
    files = new Map([['/run/secrets/a', `${SECRET_A}\n`]]);
    reads = [];
    pathProblems = new Map();
    // The registrar validates in its own order; the inspector only explains a refusal afterwards.
    fake.refuse = (p) => pathProblems.has(p);
    logs = [];
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe('feature off', () => {
    it('with the env var unset nothing runs: no read, no row, no log line', async () => {
      await run(config(repoYaml(['app', '/srv/app'])), { file: undefined });

      expect(reads).toEqual([]);
      expect(logs).toEqual([]);
      expect(fake.registerCalls).toEqual([]);
      expect(await countRows(db, 'repositories')).toBe(0);
      expect(await countRows(db, 'bootstrap_bindings')).toBe(0);
    });
  });

  describe('B2: a rejected file applies nothing', () => {
    const valid = repoYaml(['app', '/srv/app']);
    const cases: Array<[string, string | null]> = [
      ['file missing', null],
      ['not YAML', 'version: [1\n'],
      ['wrong version', `version: 2\nrepositories:\n${valid}`],
      ['unknown field', `version: 1\nrepositories:\n${valid}bogus: []\n`],
      ['bad key', `version: 1\nrepositories:\n${valid}  - key: Bad\n    path: /srv/b\n`],
      ['duplicate key', `version: 1\nrepositories:\n${valid}${valid}`],
      ['relative path', `version: 1\nrepositories:\n${valid}  - key: rel\n    path: srv/rel\n`],
      [
        'relative secretFile',
        config(valid, endpointYaml(EP1, 'app', 'rel/secret')),
      ],
      ['endpoint naming an unknown repository key', config(valid, endpointYaml(EP1, 'nope', '/run/secrets/a'))],
    ];

    for (const [name, text] of cases) {
      it(`${name}: nothing is applied, one error line, no other line`, async () => {
        files.delete(CFG);
        await run(text);

        expect(await countRows(db, 'repositories')).toBe(0);
        expect(await countRows(db, 'bootstrap_bindings')).toBe(0);
        expect(await countRows(db, 'inbound_webhook_endpoints')).toBe(0);
        expect(fake.registerCalls).toEqual([]);
        expect(logs).toHaveLength(1);
        expect(logs[0]!.level).toBe('error');
        expect(logs[0]!.msg).toBe('Bootstrap: config rejected');
        expect(typeof logs[0]!.obj.reason).toBe('string');
      });
    }

    it('dry run reports a repeated top-level key and applies nothing', async () => {
      await run('version: 1\nrepositories:\n  - key: app\n    path: /srv/app\nrepositories: []\n', { dryRun: true });

      expect(await countRows(db, 'repositories')).toBe(0);
      expect(fake.registerCalls).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]!.level).toBe('error');
      expect(logs[0]!.msg).toBe('Bootstrap: config rejected');
      expect(logs[0]!.obj.reason).toBe('repositories: duplicate key on line 5');
      expect(logs[0]!.obj.dryRun).toBe(true);
    });

    it('a file that only says version 1 is valid and reports zero entries', async () => {
      await run('version: 1\n');

      expect(lines('Bootstrap: config rejected')).toEqual([]);
      const report = lines('Bootstrap: start report')[0]!;
      expect(report.obj.entries).toEqual([]);
      expect(Object.values(report.obj.counts as Record<string, number>).every((n) => n === 0)).toBe(true);
    });
  });

  describe('repositories', () => {
    it('bound and present: untouched (no register call, binding unchanged)', async () => {
      await fake.addByHand('r-hand', '/srv/app');
      await bindings.create({ kind: 'repository', key: 'app', resourceId: 'r-hand', now: '2020-02-02T00:00:00.000Z' });

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'exists' });
      expect(fake.registerCalls).toEqual([]);
      expect(await bindings.find('repository', 'app')).toEqual({
        kind: 'repository', key: 'app', resourceId: 'r-hand', createdAt: '2020-02-02T00:00:00.000Z',
      });
    });

    it('not bound, same canonical path already registered: adopted, bound, the row (updated_at) unchanged', async () => {
      await fake.addByHand('r-hand', '/srv/app');
      await db.updateTable('repositories').set({ updated_at: '2020-03-03T00:00:00.000Z' }).where('id', '=', 'r-hand').execute();
      const before = await db.selectFrom('repositories').selectAll().where('id', '=', 'r-hand').executeTakeFirstOrThrow();

      // A trailing slash and a dot segment: the same directory under another spelling.
      await run(config(repoYaml(['app', '/srv/./app/'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'adopt' });
      expect(fake.registerCalls).toEqual([]);
      expect((await bindings.find('repository', 'app'))?.resourceId).toBe('r-hand');
      const after = await db.selectFrom('repositories').selectAll().where('id', '=', 'r-hand').executeTakeFirstOrThrow();
      expect(after).toEqual(before);
      expect(after.updated_at).toBe('2020-03-03T00:00:00.000Z');
    });

    it('not bound, path exists: registered and bound', async () => {
      await run(config(repoYaml(['app', '/srv/app'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'create' });
      expect(fake.registerCalls).toEqual(['/srv/app']);
      const binding = await bindings.find('repository', 'app');
      expect(binding?.resourceId).toBe('reg-1');
      expect(binding?.createdAt).toBe(FIXED_NOW.toISOString());
      expect(lines('Bootstrap: created')).toHaveLength(1);
    });

    it('a missing path and a path that is not a git repository fail their entries; the other repository proceeds', async () => {
      pathProblems.set('/srv/missing', 'missing');
      pathProblems.set('/srv/plain', 'not-a-git-repository');

      await run(config(repoYaml(['gone', '/srv/missing'], ['plain', '/srv/plain'], ['ok', '/srv/ok'])));

      expect(decisionsOf()).toEqual({
        'repository:gone': 'failed',
        'repository:plain': 'failed',
        'repository:ok': 'create',
      });
      expect(fake.registerCalls).toEqual(['/srv/missing', '/srv/plain', '/srv/ok']);
      expect(await bindings.find('repository', 'gone')).toBeNull();
      const reasons = lines('Bootstrap: entry failed').map((l) => l.obj.reason);
      expect(reasons).toEqual(['path does not exist', 'path is not a git repository']);
    });

    it('a real run does not inspect before registering: a repository the registrar accepts is created even if the inspector would fail it', async () => {
      pathProblems.set('/srv/app', 'not-a-git-repository');
      fake.refuse = () => false;
      files.set('/run/secrets/a', `${SECRET_A}\n`);

      await run(config(repoYaml(['app', '/srv/app']), endpointYaml(EP1, 'app', '/run/secrets/a')));

      expect(decisionsOf()).toEqual({ 'repository:app': 'create', [`inboundWebhook:${EP1}`]: 'create' });
      expect(fake.registerCalls).toEqual(['/srv/app']);
      expect(await endpoints.findWithSecretById(EP1)).not.toBeNull();
    });

    it('a real run whose registration is refused explains it with the inspector reason and skips the endpoints; the error message is not logged', async () => {
      pathProblems.set('/srv/missing', 'missing');

      await run(config(repoYaml(['gone', '/srv/missing']), endpointYaml(EP1, 'gone', '/run/secrets/a')));

      expect(decisionsOf()).toEqual({ 'repository:gone': 'failed', [`inboundWebhook:${EP1}`]: 'skipped' });
      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('path does not exist');
      expect(JSON.stringify(logs)).not.toContain('must not be logged');
    });

    it('a refused registration the inspector finds nothing wrong with keeps the generic reason', async () => {
      fake.refuse = () => true;

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('registration refused (TypeError)');
    });

    it('endpoints of a failed repository are skipped, endpoints of another repository are created', async () => {
      pathProblems.set('/srv/missing', 'missing');
      files.set('/run/secrets/b', SECRET_B);

      await run(
        config(
          repoYaml(['gone', '/srv/missing'], ['ok', '/srv/ok']),
          endpointYaml(EP1, 'gone', '/run/secrets/a') + endpointYaml(EP2, 'ok', '/run/secrets/b'),
        ),
      );

      expect(decisionsOf()).toMatchObject({
        'repository:gone': 'failed',
        [`inboundWebhook:${EP1}`]: 'skipped',
        [`inboundWebhook:${EP2}`]: 'create',
      });
      expect(await endpoints.findWithSecretById(EP1)).toBeNull();
      expect(await endpoints.findWithSecretById(EP2)).not.toBeNull();
      expect(reads).not.toContain('/run/secrets/a');
    });

    it('R4: bound but the row is gone: created again, binding repointed, exactly one warn line', async () => {
      await bindings.create({ kind: 'repository', key: 'app', resourceId: 'vanished', now: '2020-02-02T00:00:00.000Z' });

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'recreate' });
      expect(logs.filter((l) => l.level === 'warn')).toHaveLength(1);
      expect(lines('Bootstrap: recreated')).toHaveLength(1);
      expect(await countRows(db, 'bootstrap_bindings')).toBe(1);
      const binding = await bindings.find('repository', 'app');
      expect(binding?.resourceId).toBe('reg-1');
      expect(binding?.createdAt).toBe('2020-02-02T00:00:00.000Z');
    });

    it('R4 in a dry run: reports would recreate and leaves the stale binding alone', async () => {
      await bindings.create({ kind: 'repository', key: 'app', resourceId: 'vanished', now: '2020-02-02T00:00:00.000Z' });

      await run(config(repoYaml(['app', '/srv/app'])), { dryRun: true });

      expect(lines('Bootstrap: would recreate')).toHaveLength(1);
      expect(fake.registerCalls).toEqual([]);
      expect((await bindings.find('repository', 'app'))?.resourceId).toBe('vanished');
    });

    it('two entries naming the same directory: the second fails instead of double-binding', async () => {
      await run(config(repoYaml(['one', '/srv/app'], ['two', '/srv/app/'])));

      expect(decisionsOf()).toEqual({ 'repository:one': 'create', 'repository:two': 'failed' });
      expect(fake.registerCalls).toEqual(['/srv/app']);
      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('same path as repository "one"');
    });

    it('a registered repository already bound to another key is not taken over', async () => {
      await fake.addByHand('r-hand', '/srv/app');
      await bindings.create({ kind: 'repository', key: 'other', resourceId: 'r-hand', now: '2020-02-02T00:00:00.000Z' });

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'failed' });
      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('already bound to repository "other"');
      expect(await bindings.find('repository', 'app')).toBeNull();
      expect((await bindings.find('repository', 'other'))?.resourceId).toBe('r-hand');
    });

    it('R4 by adoption: the bound row is gone but the same path is registered again by hand: recreate, binding repointed, row unchanged', async () => {
      await bindings.create({ kind: 'repository', key: 'app', resourceId: 'vanished', now: '2020-02-02T00:00:00.000Z' });
      await fake.addByHand('r-new', '/srv/app');
      const before = await db.selectFrom('repositories').selectAll().where('id', '=', 'r-new').executeTakeFirstOrThrow();

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(decisionsOf()).toEqual({ 'repository:app': 'recreate' });
      expect(logs.filter((l) => l.level === 'warn')).toHaveLength(1);
      expect(fake.registerCalls).toEqual([]);
      expect((await bindings.find('repository', 'app'))?.resourceId).toBe('r-new');
      expect(await db.selectFrom('repositories').selectAll().where('id', '=', 'r-new').executeTakeFirstOrThrow()).toEqual(before);
    });

    it('rollback: registered but the binding write fails: entry failed, endpoints skipped; the next start adopts it', async () => {
      const original = bindings.create.bind(bindings);
      bindings.create = async () => {
        throw new Error('disk full');
      };

      await run(config(repoYaml(['app', '/srv/app']), endpointYaml(EP1, 'app', '/run/secrets/a')));
      expect(decisionsOf()).toMatchObject({ 'repository:app': 'failed', [`inboundWebhook:${EP1}`]: 'skipped' });
      expect(fake.registerCalls).toEqual(['/srv/app']);

      bindings.create = original;
      await run(null);
      expect(decisionsOf()).toMatchObject({ 'repository:app': 'adopt', [`inboundWebhook:${EP1}`]: 'create' });
      expect(fake.registerCalls).toEqual(['/srv/app']);
      expect(await countRows(db, 'repositories')).toBe(1);
    });
  });

  describe('inbound webhook endpoints', () => {
    const withEndpoint = (over: Record<string, string> = {}, secretFile = '/run/secrets/a') =>
      config(repoYaml(['app', '/srv/app']), endpointYaml(EP1, 'app', secretFile, over));

    it('created through the repository with the given id; the secret is the file content minus ONE trailing newline', async () => {
      await run(withEndpoint({ replyUrl: 'https://example.invalid/reply' }));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('create');
      const row = await endpoints.findWithSecretById(EP1);
      expect(row?.secret).toBe(SECRET_A);
      expect(row?.label).toBe('alerts');
      expect(row?.instructionText).toBe('Do the thing');
      expect(row?.replyUrl).toBe('https://example.invalid/reply');
      expect(row?.repositoryId).toBe('reg-1');
      expect(row?.createdAt).toBe(FIXED_NOW.toISOString());
    });

    it('a secret file without a trailing newline and one with CRLF are both accepted', async () => {
      files.set('/run/secrets/a', SECRET_A);
      await run(withEndpoint());
      expect((await endpoints.findWithSecretById(EP1))?.secret).toBe(SECRET_A);

      await db.deleteFrom('inbound_webhook_endpoints').execute();
      files.set('/run/secrets/a', `${SECRET_A}\r\n`);
      await run(null);
      expect((await endpoints.findWithSecretById(EP1))?.secret).toBe(SECRET_A);
    });

    it('two trailing newlines leave one behind: the secret is invalid and the entry fails', async () => {
      files.set('/run/secrets/a', `${SECRET_A}\n\n`);

      await run(withEndpoint());

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('failed');
      expect(await endpoints.findWithSecretById(EP1)).toBeNull();
    });

    it('an endpoint that exists is untouched and its secret file is NOT read', async () => {
      await fake.addByHand('r-hand', '/srv/app');
      await endpoints.create({
        id: EP1, label: 'by hand', repositoryId: 'r-hand', instructionText: 'hand text', secret: SECRET_B, now: '2020-01-01T00:00:00.000Z',
      });
      const before = await db.selectFrom('inbound_webhook_endpoints').selectAll().execute();

      await run(withEndpoint({ label: 'changed' }));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('exists');
      expect(reads).not.toContain('/run/secrets/a');
      expect(await db.selectFrom('inbound_webhook_endpoints').selectAll().execute()).toEqual(before);
    });

    it('an invalid secret fails the entry and the log names the path only', async () => {
      files.set('/run/secrets/a', 'MARKER-not-a-secret\n');

      await run(withEndpoint());

      const failed = lines('Bootstrap: entry failed');
      expect(failed).toHaveLength(1);
      expect(String(failed[0]!.obj.reason)).toContain('/run/secrets/a');
      expect(JSON.stringify(logs)).not.toContain('MARKER-not-a-secret');
      expect(await endpoints.findWithSecretById(EP1)).toBeNull();
    });

    it('an unreadable secret file fails the entry', async () => {
      await run(withEndpoint({}, '/run/secrets/absent'));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('failed');
      expect(String(lines('Bootstrap: entry failed')[0]!.obj.reason)).toContain('/run/secrets/absent');
    });

    it('an instruction over 4000 characters fails the entry, and the secret file is not read', async () => {
      await run(withEndpoint({ instruction: JSON.stringify('x'.repeat(4001)) }));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('failed');
      expect(reads).not.toContain('/run/secrets/a');
    });

    it('an instruction of exactly 4000 characters is accepted', async () => {
      await run(withEndpoint({ instruction: JSON.stringify('x'.repeat(4000)) }));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('create');
    });

    it('a Reply URL the settings route refuses fails the entry', async () => {
      await run(withEndpoint({ replyUrl: 'http://example.invalid/reply' }));

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('failed');
      expect(await endpoints.findWithSecretById(EP1)).toBeNull();
    });

    it('one failing endpoint does not stop the next one (R7)', async () => {
      files.set('/run/secrets/b', SECRET_B);
      await run(
        config(
          repoYaml(['app', '/srv/app']),
          endpointYaml(EP1, 'app', '/run/secrets/absent') + endpointYaml(EP2, 'app', '/run/secrets/b'),
        ),
      );

      expect(decisionsOf()).toMatchObject({ [`inboundWebhook:${EP1}`]: 'failed', [`inboundWebhook:${EP2}`]: 'create' });
    });
  });

  describe('R5 and R6', () => {
    it('R5: a binding whose key left the config gets one info line; binding and resource stay', async () => {
      await run(config(repoYaml(['old', '/srv/old'])));
      expect(await countRows(db, 'bootstrap_bindings')).toBe(1);

      await run(config(repoYaml(['new', '/srv/new'])));

      const notice = lines('Bootstrap: bound but no longer in the config, left as is');
      expect(notice).toHaveLength(1);
      expect(notice[0]!.level).toBe('info');
      expect(notice[0]!.obj).toEqual({ kind: 'repository', key: 'old', resourceId: 'reg-1' });
      expect((await bindings.find('repository', 'old'))?.resourceId).toBe('reg-1');
      expect(fake.getRepository('reg-1')).toBeDefined();
      expect(await countRows(db, 'repositories')).toBe(2);
    });

    it('R6: a repository and an endpoint made by hand and absent from the config are untouched', async () => {
      await fake.addByHand('r-hand', '/srv/hand');
      await endpoints.create({
        id: 'hand-ep', label: 'h', repositoryId: 'r-hand', instructionText: 't', secret: SECRET_B, now: '2020-01-01T00:00:00.000Z',
      });
      const reposBefore = await db.selectFrom('repositories').selectAll().execute();
      const endpointsBefore = await db.selectFrom('inbound_webhook_endpoints').selectAll().execute();

      await run(config(repoYaml(['app', '/srv/app']), endpointYaml(EP1, 'app', '/run/secrets/a')));

      expect(await bindings.list('repository')).toHaveLength(1);
      const reposAfter = await db.selectFrom('repositories').selectAll().execute();
      expect(reposAfter.filter((r) => r.id === 'r-hand')).toEqual(reposBefore);
      const endpointsAfter = await db.selectFrom('inbound_webhook_endpoints').selectAll().execute();
      expect(endpointsAfter.filter((e) => e.id === 'hand-ep')).toEqual(endpointsBefore);
      expect(lines('Bootstrap: bound but no longer in the config, left as is')).toEqual([]);
    });
  });

  describe('dry run and idempotence', () => {
    const full = () => config(repoYaml(['app', '/srv/app']), endpointYaml(EP1, 'app', '/run/secrets/a'));

    it('a dry run writes nothing: row counts of repositories, endpoints and bindings are unchanged; the report says would create', async () => {
      await run(full(), { dryRun: true });

      expect(await countRows(db, 'repositories')).toBe(0);
      expect(await countRows(db, 'inbound_webhook_endpoints')).toBe(0);
      expect(await countRows(db, 'bootstrap_bindings')).toBe(0);
      expect(fake.registerCalls).toEqual([]);
      expect(lines('Bootstrap: would create')).toHaveLength(2);
      expect(lines('Bootstrap: created')).toEqual([]);
      expect(lines('Bootstrap: start report')[0]!.obj.dryRun).toBe(true);
    });

    it('a dry run still reports a failed entry (it reads the secret file the real run would read)', async () => {
      files.set('/run/secrets/a', 'garbage');

      await run(full(), { dryRun: true });

      expect(decisionsOf()[`inboundWebhook:${EP1}`]).toBe('failed');
      expect(reads).toContain('/run/secrets/a');
    });

    it('a dry run reports a repository the real run would refuse (bare repository without a fetch refspec) as failed and skips its endpoints', async () => {
      pathProblems.set('/srv/bare', 'bare-missing-refspec');

      await run(config(repoYaml(['bare', '/srv/bare']), endpointYaml(EP1, 'bare', '/run/secrets/a')), { dryRun: true });

      expect(decisionsOf()).toEqual({ 'repository:bare': 'failed', [`inboundWebhook:${EP1}`]: 'skipped' });
      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('bare repository has no remote.origin.fetch refspec');
      expect(fake.registerCalls).toEqual([]);
    });

    it('a dry run of an adoption writes no binding', async () => {
      await fake.addByHand('r-hand', '/srv/app');

      await run(config(repoYaml(['app', '/srv/app'])), { dryRun: true });

      expect(lines('Bootstrap: would adopt')).toHaveLength(1);
      expect(await countRows(db, 'bootstrap_bindings')).toBe(0);
    });

    it('a second real run creates nothing and reports exists; counts are stable', async () => {
      await run(full());
      expect(counts()).toMatchObject({ create: 2, exists: 0 });
      const snapshot = [
        await db.selectFrom('repositories').selectAll().execute(),
        await db.selectFrom('inbound_webhook_endpoints').selectAll().execute(),
        await db.selectFrom('bootstrap_bindings').selectAll().execute(),
      ];

      await run(null);

      expect(decisionsOf()).toEqual({ 'repository:app': 'exists', [`inboundWebhook:${EP1}`]: 'exists' });
      expect(counts()).toMatchObject({ create: 0, exists: 2, failed: 0 });
      expect(fake.registerCalls).toEqual(['/srv/app']);
      expect([
        await db.selectFrom('repositories').selectAll().execute(),
        await db.selectFrom('inbound_webhook_endpoints').selectAll().execute(),
        await db.selectFrom('bootstrap_bindings').selectAll().execute(),
      ]).toEqual(snapshot);
    });
  });

  describe('R9: logs carry no secret, instruction or file content', () => {
    it('a full run, a dry run and a rejection log keys but none of the sensitive strings', async () => {
      const INSTRUCTION_MARK = 'INSTRUCTION-MARKER-q7';
      const FILE_MARK = 'FILE-MARKER-z3';
      files.set('/run/secrets/b', `${SECRET_B}\n`);
      const text =
        `# ${FILE_MARK}\n` +
        config(
          repoYaml(['app', '/srv/app']),
          endpointYaml(EP1, 'app', '/run/secrets/a', { instruction: JSON.stringify(`${INSTRUCTION_MARK} please`) }) +
            endpointYaml(EP2, 'app', '/run/secrets/b', {
              instruction: JSON.stringify(`${INSTRUCTION_MARK} 2`),
              replyUrl: `http://${FILE_MARK}.invalid/refused`,
            }),
        );
      const all: LogLine[] = [];

      // The dry run goes first, on fresh state, so it reads the secret file and reports `would create`
      // instead of `exists`; the absence check below is then not vacuous for it.
      await run(text, { dryRun: true });
      expect(decisionsOf()).toEqual({
        'repository:app': 'create',
        [`inboundWebhook:${EP1}`]: 'create',
        [`inboundWebhook:${EP2}`]: 'failed',
      });
      expect(reads).toContain('/run/secrets/a');
      all.push(...logs);
      await run(text);
      all.push(...logs);
      await run(`${text}\nunknownField: ${FILE_MARK}\n`);
      all.push(...logs);

      const dump = JSON.stringify(all);
      // Positive control: the instrument sees keys, ids and a failed entry.
      expect(dump).toContain('"app"');
      expect(dump).toContain(EP1);
      expect(all.some((l) => l.msg === 'Bootstrap: entry failed')).toBe(true);
      expect(all.some((l) => l.msg === 'Bootstrap: config rejected')).toBe(true);
      // Negative: none of the sensitive strings.
      for (const secret of [SECRET_A, SECRET_B, SECRET_A.slice(6), INSTRUCTION_MARK, FILE_MARK, 'Do the thing']) {
        expect(dump).not.toContain(secret);
      }
    });
  });

  describe('never throws', () => {
    it('a binding store that throws on every call is logged, not raised', async () => {
      bindings.find = async () => {
        throw new Error('db gone');
      };

      await run(config(repoYaml(['app', '/srv/app'])));

      expect(lines('Bootstrap: entry failed')).toHaveLength(1);
      expect(lines('Bootstrap: entry failed')[0]!.obj.reason).toBe('unexpected error (Error)');
    });

    it('a failure listing bindings for the removed-key notices is one warn line, and the entry results and start report are still logged', async () => {
      bindings.list = async () => {
        throw new Error('db gone with a message that must not be logged');
      };

      await run(config(repoYaml(['app', '/srv/app'])));

      const warned = lines('Bootstrap: removed-key notices unavailable');
      expect(warned).toHaveLength(1);
      expect(warned[0]!.level).toBe('warn');
      expect(warned[0]!.obj).toEqual({ errorName: 'Error' });
      expect(logs.filter((l) => l.level === 'error')).toEqual([]);
      expect(lines('Bootstrap: failed unexpectedly')).toHaveLength(0);
      expect(decisionsOf()).toEqual({ 'repository:app': 'create' });
      expect(lines('Bootstrap: start report')[0]!.obj.notInConfig).toBe(0);
      expect(JSON.stringify(logs)).not.toContain('must not be logged');
    });
  });
});

describe('readRegularTextFile (one open, one handle)', () => {
  function fakeHandle(over: { isFile: boolean; text?: string; readFails?: boolean }) {
    const calls: string[] = [];
    return {
      calls,
      handle: {
        stat: async () => {
          calls.push('stat');
          return { isFile: () => over.isFile } as never;
        },
        readFile: async () => {
          calls.push('read');
          if (over.readFails) throw new Error('read failed');
          return (over.text ?? '') as never;
        },
        close: async () => {
          calls.push('close');
        },
      },
    };
  }

  it('opens once with the non-blocking flag, reads through the same handle and closes it', async () => {
    const { calls, handle } = fakeHandle({ isFile: true, text: 'hello' });
    const opened: Array<[string, number]> = [];

    const text = await readRegularTextFile('/some/file', async (p, flags) => {
      opened.push([p, flags]);
      return handle;
    });

    expect(text).toBe('hello');
    expect(opened).toEqual([['/some/file', constants.O_RDONLY | constants.O_NONBLOCK]]);
    expect(calls).toEqual(['stat', 'read', 'close']);
  });

  it('refuses a handle that is not a regular file without reading it, and still closes it', async () => {
    const { calls, handle } = fakeHandle({ isFile: false });

    const error = await readRegularTextFile('/some/file', async () => handle).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('NOT_A_REGULAR_FILE');
    expect(calls).toEqual(['stat', 'close']);
  });

  it('a close that rejects does not replace a successful read, and does not replace the read error either', async () => {
    const ok = fakeHandle({ isFile: true, text: 'hello' });
    ok.handle.close = async () => {
      throw new Error('close failed');
    };
    expect(await readRegularTextFile('/some/file', async () => ok.handle)).toBe('hello');

    const bad = fakeHandle({ isFile: true, readFails: true });
    bad.handle.close = async () => {
      throw new Error('close failed');
    };
    const error = await readRegularTextFile('/some/file', async () => bad.handle).catch((e: unknown) => e);
    expect((error as Error).message).toBe('read failed');
  });

  it('closes the handle when the read fails', async () => {
    const { calls, handle } = fakeHandle({ isFile: true, readFails: true });

    await expect(readRegularTextFile('/some/file', async () => handle)).rejects.toThrow('read failed');

    expect(calls).toEqual(['stat', 'read', 'close']);
  });
});
