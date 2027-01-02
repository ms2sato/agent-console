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
    expect(result).toEqual({ ok: true, config: { repositories: [], inboundWebhooks: [], sessions: [] } });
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

  it('rejects an unknown top-level field, including timers (they live inside a session)', async () => {
    expect(await rejection('version: 1\ntimers: []\n')).toBe('timers: unknown field');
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

  it('rejects a repeated top-level key and names the key and the line', async () => {
    const text = 'version: 1\nrepositories:\n  - key: app\n    path: /srv/app\nrepositories: []\n';
    expect(await rejection(text)).toBe('repositories: duplicate key on line 5');
  });

  it('rejects a repeated top-level key even when the later one is empty', async () => {
    const text = 'version: 1\ninboundWebhooks: []\nrepositories:\n  - key: app\n    path: /srv/app\ninboundWebhooks: []\n';
    expect(await rejection(text)).toBe('inboundWebhooks: duplicate key on line 6');
  });

  it('accepts a block scalar that contains text looking like a top-level key', async () => {
    const text = VALID.replace('      Do the thing.\n', '      repositories: not a key\n      version: 99\n');
    const result = await load(text);
    expect(result.ok).toBe(true);
  });

  it('reports how many more problems there were after the first', async () => {
    const reason = await rejection('version: 1\nrepositories:\n  - key: A\n    path: rel\n');
    expect(reason).toContain('(+1 more)');
  });
});

describe('loadBootstrapConfig: sessions', () => {
  const HEAD = 'version: 1\nrepositories:\n  - key: app\n    path: /srv/app\n  - key: lib\n    path: /srv/lib\n';

  it('accepts a session with children, timers and a first prompt', async () => {
    const result = await load(
      HEAD +
        [
          'sessions:',
          '  - key: orch',
          '    repository: app',
          '    branch: ops/orch',
          '    baseBranch: main',
          '    title: Orchestrator',
          '    agent: claude-code',
          '    model: opus',
          '    orchestrator: true',
          '    prompts:',
          '      onCreate: Start here',
          '    timers:',
          '      - key: hourly',
          '        intervalSeconds: 3600',
          '        action: Check',
          '    children:',
          '      - key: helper',
          '        branch: ops/helper',
          '        timers:',
          '          - key: hourly',
          '            intervalSeconds: 60',
          '            action: Tick',
          '',
        ].join('\n'),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.sessions).toHaveLength(1);
    expect(result.config.sessions[0]!.children?.[0]?.key).toBe('helper');
  });

  it('accepts prompts.onRestart on a parent and on a child', async () => {
    const result = await load(
      HEAD +
        'sessions:\n  - key: s\n    repository: app\n    branch: a\n    prompts:\n      onRestart: again\n' +
        '    children:\n      - key: c\n        branch: b\n        prompts:\n          onRestart: child again\n',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.sessions[0]!.prompts?.onRestart).toBe('again');
    expect(result.config.sessions[0]!.children?.[0]?.prompts?.onRestart).toBe('child again');
  });

  it('rejects an unknown field under prompts', async () => {
    expect(
      await rejection(HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: b\n    prompts:\n      onResume: x\n'),
    ).toBe('sessions[0].prompts.onResume: unknown field');
  });

  const restartYaml = (text: string): string =>
    HEAD + `sessions:\n  - key: s\n    repository: app\n    branch: b\n    prompts:\n      onRestart: ${JSON.stringify(text)}\n`;

  it.each([
    ['empty', ''],
    ['whitespace only', ' \n '],
    ['4000 characters', 'a'.repeat(4000)],
  ])('accepts a prompts.onRestart that is %s', async (_name, text) => {
    const result = await load(restartYaml(text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.sessions[0]!.prompts?.onRestart).toBe(text);
  });

  it('rejects a prompts.onRestart of 4001 characters, naming the field and not echoing the text', async () => {
    expect(await rejection(restartYaml('a'.repeat(4001)))).toBe('sessions[0].prompts.onRestart: invalid (max_length)');
  });

  it('rejects a prompts.onRestart that is not a string', async () => {
    expect(
      await rejection(HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: b\n    prompts:\n      onRestart: 5\n'),
    ).toBe('sessions[0].prompts.onRestart: must be a string');
  });

  it('rejects a session key repeated across the tree, parent and child alike', async () => {
    const reason = await rejection(
      HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: a\n    children:\n      - key: s\n        branch: b\n',
    );
    expect(reason).toContain('duplicate');
  });

  it('rejects a session key repeated in two top-level sessions', async () => {
    const reason = await rejection(
      HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: a\n  - key: s\n    repository: app\n    branch: b\n',
    );
    expect(reason).toContain('duplicate');
  });

  it('allows the same timer key under two different sessions but not twice in one', async () => {
    const t = (sessionKey: string, timerKeys: string[]) =>
      `  - key: ${sessionKey}\n    repository: app\n    branch: ${sessionKey}\n    timers:\n` +
      timerKeys.map((k) => `      - key: ${k}\n        intervalSeconds: 60\n        action: x\n`).join('');
    expect((await load(HEAD + 'sessions:\n' + t('a', ['tick']) + t('b', ['tick']))).ok).toBe(true);
    expect(await rejection(HEAD + 'sessions:\n' + t('a', ['tick', 'tick']))).toContain('duplicate');
  });

  it('rejects a session or a child naming a repository that is not in the file', async () => {
    expect(await rejection(HEAD + 'sessions:\n  - key: s\n    repository: nope\n    branch: b\n')).toBe(
      'sessions[0].repository: names a repository key that is not in repositories',
    );
    expect(
      await rejection(
        HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: b\n    children:\n      - key: c\n        repository: nope\n        branch: c\n',
      ),
    ).toBe('sessions[0].children[0].repository: names a repository key that is not in repositories');
  });

  it('rejects orchestrator and children on a child, and a session without a repository', async () => {
    const child = (extra: string) =>
      HEAD + `sessions:\n  - key: s\n    repository: app\n    branch: b\n    children:\n      - key: c\n        branch: c\n${extra}`;
    expect(await rejection(child('        orchestrator: true\n'))).toBe('sessions[0].children[0].orchestrator: unknown field');
    expect(await rejection(child('        children: []\n'))).toBe('sessions[0].children[0].children: unknown field');
    expect(await rejection(HEAD + 'sessions:\n  - key: s\n    branch: b\n')).toContain('sessions[0].repository');
  });

  it('rejects a branch or a base branch that starts with a dash (git would read it as an option)', async () => {
    const withBranch = (fields: string) => HEAD + `sessions:\n  - key: s\n    repository: app\n${fields}`;
    expect(await rejection(withBranch('    branch: --upload-pack=x\n'))).toBe('sessions[0].branch: must not start with "-"');
    expect(await rejection(withBranch('    branch: ok\n    baseBranch: -b\n'))).toBe('sessions[0].baseBranch: must not start with "-"');
    expect(
      await rejection(withBranch('    branch: ok\n    children:\n      - key: c\n        branch: -x\n')),
    ).toBe('sessions[0].children[0].branch: must not start with "-"');
    expect((await load(withBranch('    branch: feat/-dash-inside\n'))).ok).toBe(true);
  });

  it('rejects an interval that is not a whole number, and empty required strings', async () => {
    const timer = (interval: string) =>
      HEAD + `sessions:\n  - key: s\n    repository: app\n    branch: b\n    timers:\n      - key: t\n        intervalSeconds: ${interval}\n        action: x\n`;
    expect(await rejection(timer('1.5'))).toContain('timers[0].intervalSeconds');
    expect(await rejection(timer('soon'))).toContain('timers[0].intervalSeconds');
    expect(await rejection(HEAD + 'sessions:\n  - key: s\n    repository: app\n    branch: ""\n')).toContain('sessions[0].branch');
  });
});
