import { describe, it, expect } from 'bun:test';
import { loadBootstrapConfig } from '../config.js';

const UUID = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
const VALID = `
version: 1
repositories:
  - key: app
    path: /srv/repos/app
inboundWebhooks:
  - id: ${UUID}
    repository: app
    label: alerts
    instruction: |
      Do the thing.
    secretFile: /run/secrets/alerts
    replyUrl: https://example.invalid/reply
`;

const load = (text: string) => loadBootstrapConfig('/cfg.yaml', async () => text);

async function rejection(text: string): Promise<string> {
  const result = await load(text);
  if (result.ok) throw new Error('expected a rejection');
  return result.reason;
}

describe('loadBootstrapConfig', () => {
  it('accepts a full valid file and returns its entries', async () => {
    const result = await load(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.repositories).toEqual([{ key: 'app', path: '/srv/repos/app' }]);
    expect(result.config.inboundWebhooks).toHaveLength(1);
    expect(result.config.inboundWebhooks[0]).toMatchObject({ id: UUID, repository: 'app', secretFile: '/run/secrets/alerts' });
  });

  it('accepts a file that only says version 1 (empty sections)', async () => {
    const result = await load('version: 1\n');
    expect(result).toEqual({ ok: true, config: { repositories: [], inboundWebhooks: [] } });
  });

  it('accepts empty lists', async () => {
    const result = await load('version: 1\nrepositories: []\ninboundWebhooks: []\n');
    expect(result.ok).toBe(true);
  });

  it('rejects a file that cannot be read, naming the errno code only', async () => {
    const result = await loadBootstrapConfig('/cfg.yaml', async () => {
      throw Object.assign(new Error('ENOENT: no such file /cfg.yaml SECRETMARK'), { code: 'ENOENT' });
    });
    expect(result).toEqual({ ok: false, reason: 'config file cannot be read (ENOENT)' });
  });

  it('rejects text that is not YAML without echoing it', async () => {
    const reason = await rejection('version: [1\nSECRETMARK: "x');
    expect(reason).toBe('config file is not valid YAML');
  });

  it('rejects an empty file (no version)', async () => {
    expect((await rejection('')).startsWith('(root)')).toBe(true);
  });

  it('rejects a wrong version and a missing version', async () => {
    expect(await rejection('version: 2\n')).toBe('version: unsupported value');
    expect(await rejection('repositories: []\n')).toContain('version');
  });

  it('rejects an unknown top-level field, including sessions (a later section)', async () => {
    expect(await rejection('version: 1\nsessions: []\n')).toBe('sessions: unknown field');
  });

  it('rejects an unknown field inside an entry', async () => {
    expect(await rejection('version: 1\nrepositories:\n  - key: a\n    path: /x\n    extra: 1\n')).toBe(
      'repositories[0].extra: unknown field',
    );
  });

  it('treats a key as known only when it is a declared field: inherited object names are unknown fields at every level', async () => {
    const UUID_ID = '7c1f0d1e-2a3b-4c5d-8e9f-001122334455';
    for (const name of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
      // Positive control per level: an ordinary unknown key is rejected the same way.
      for (const key of ['extra', name]) {
        expect(await rejection(`version: 1\n${key}: 1\n`)).toBe(`${key}: unknown field`);
        expect(await rejection(`version: 1\nrepositories:\n  - key: a\n    path: /x\n    ${key}: 1\n`)).toBe(
          `repositories[0].${key}: unknown field`,
        );
        expect(
          await rejection(
            `version: 1\nrepositories:\n  - key: a\n    path: /x\ninboundWebhooks:\n  - id: ${UUID_ID}\n    repository: a\n    label: l\n    instruction: i\n    secretFile: /s\n    ${key}: 1\n`,
          ),
        ).toBe(`inboundWebhooks[0].${key}: unknown field`);
      }
    }
  });

  it('rejects a bad key', async () => {
    for (const key of ['App', '-a', 'a b', 'x'.repeat(65), '""']) {
      const text = `version: 1\nrepositories:\n  - key: ${key.startsWith('"') ? key : JSON.stringify(key)}\n    path: /x\n`;
      expect(await rejection(text)).toBe('repositories[0].key: invalid key format');
    }
  });

  it('accepts a key of exactly 64 characters', async () => {
    const result = await load(`version: 1\nrepositories:\n  - key: ${'a'.repeat(64)}\n    path: /x\n`);
    expect(result.ok).toBe(true);
  });

  it('rejects a duplicate repository key and a duplicate endpoint id', async () => {
    expect(
      await rejection('version: 1\nrepositories:\n  - key: a\n    path: /x\n  - key: a\n    path: /y\n'),
    ).toBe('repositories[1].key: duplicate key');
    const endpoint = (id: string) =>
      `  - id: ${id}\n    repository: a\n    label: l\n    instruction: i\n    secretFile: /s\n`;
    expect(
      await rejection(`version: 1\nrepositories:\n  - key: a\n    path: /x\ninboundWebhooks:\n${endpoint('e1')}${endpoint('e1')}`),
    ).toBe('inboundWebhooks[1].id: duplicate key');
  });

  it('rejects a relative repository path and a relative secretFile', async () => {
    expect(await rejection('version: 1\nrepositories:\n  - key: a\n    path: rel/x\n')).toBe(
      'repositories[0].path: path must be absolute',
    );
    expect(
      await rejection(
        'version: 1\nrepositories:\n  - key: a\n    path: /x\ninboundWebhooks:\n  - id: e1\n    repository: a\n    label: l\n    instruction: i\n    secretFile: rel/s\n',
      ),
    ).toBe('inboundWebhooks[0].secretFile: path must be absolute');
  });

  it('rejects an endpoint that names a repository key not in the file', async () => {
    expect(
      await rejection(
        'version: 1\nrepositories:\n  - key: a\n    path: /x\ninboundWebhooks:\n  - id: e1\n    repository: nope\n    label: l\n    instruction: i\n    secretFile: /s\n',
      ),
    ).toBe('inboundWebhooks[0].repository: names a repository key that is not in repositories');
  });

  it('rejects an endpoint when there is no repositories section at all', async () => {
    const reason = await rejection(
      'version: 1\ninboundWebhooks:\n  - id: e1\n    repository: a\n    label: l\n    instruction: i\n    secretFile: /s\n',
    );
    expect(reason).toContain('inboundWebhooks[0].repository');
  });

  it('never puts a value of the file into the reason', async () => {
    const text = 'version: 1\nrepositories:\n  - key: MARKERVALUE\n    path: /MARKERPATH\n    other: MARKEROTHER\n';
    const reason = await rejection(text);
    expect(reason).not.toContain('MARKER');
  });

  it('reports how many more problems there were after the first', async () => {
    const reason = await rejection('version: 1\nrepositories:\n  - key: A\n    path: rel\n');
    expect(reason).toContain('(+1 more)');
  });
});
