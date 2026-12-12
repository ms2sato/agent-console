import { describe, expect, test } from 'bun:test';
import {
  mergeClaudeSettingsLayers,
  parseClaudeSettingsLayer,
  classifyRulePathForm,
  isRelativeManagedRuleForm,
  type ParsedSettingsLayer,
  type RulePathAnchors,
  type SettingsLayerKind,
  type SettingsLayerSource,
  SandboxSettingsError,
} from '../embedded-agent-sandbox-settings.js';
import { checkBashPermission } from '../bash-permission-matcher.js';

const SOURCE: SettingsLayerSource = { kind: 'project', filePath: '/home/dev/project/.claude/settings.json' };

function emptyLayer(): ParsedSettingsLayer {
  return {
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

/** A representative project-shaped layer's anchors (e.g. project-shared or project-local): `slashAnchorDir` is the project root, NOT `.claude/` (measured, Issue #2350). */
const PROJECT_ANCHORS: RulePathAnchors = {
  slashAnchorDir: '/home/dev/project',
  homeDir: '/home/dev',
  cwd: '/home/dev/project',
};

/** A representative user-shaped layer's anchors: `slashAnchorDir` IS the directory the settings file itself sits in (measured, Issue #2350). */
const USER_ANCHORS: RulePathAnchors = {
  slashAnchorDir: '/home/dev/.claude',
  homeDir: '/home/dev',
  cwd: '/home/dev/project',
};

describe('parseClaudeSettingsLayer', () => {
  test('null (file absent) returns an all-empty layer', () => {
    expect(parseClaudeSettingsLayer(null, PROJECT_ANCHORS, SOURCE)).toEqual(emptyLayer());
  });

  test.each(['', '  \n\t '])('empty or whitespace-only content %j returns an all-empty layer', (raw) => {
    expect(parseClaudeSettingsLayer(raw, PROJECT_ANCHORS, SOURCE)).toEqual(emptyLayer());
  });

  // Measured reach, mutation "a JSON parse error yields an empty layer":
  // - this describe: 'content that is not a JSON object ({ not json) throws', 'the parse error names the
  //   file and never carries its content'
  // - embedded-agent-sandbox-config.test.ts, "unusable settings content": 'invalid JSON in the <layer>
  //   file fails the resolution, naming the file and not its content' for managed base, managed drop-in,
  //   project-local, project and user
  // - mcp-server.test.ts, "resolution from real settings files": 'an unparseable settings.local.json
  //   refuses the command with the fixed unresolved reason'
  test.each(['{ not json', '42', '[1,2,3]', 'null', '"text"'])('content that is not a JSON object (%s) throws', (raw) => {
    expect(() => parseClaudeSettingsLayer(raw, PROJECT_ANCHORS, SOURCE)).toThrow(SandboxSettingsError);
  });

  test('the parse error names the file and never carries its content', () => {
    let message = '';
    try {
      parseClaudeSettingsLayer('{"env": {"TOKEN": "very-secret-value"}', PROJECT_ANCHORS, SOURCE);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain(SOURCE.filePath);
    expect(message).not.toContain('very-secret-value');
  });

  test('parses sandbox.enabled and sandbox.failIfUnavailable', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true } }),
      PROJECT_ANCHORS, SOURCE);
    expect(layer.sandboxEnabled).toBe(true);
    expect(layer.sandboxFailIfUnavailable).toBe(true);
  });

  test('parses sandbox.filesystem and sandbox.network arrays (literal, not rule-path-resolved)', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({
        sandbox: {
          filesystem: {
            denyRead: ['/etc/shadow'],
            allowRead: ['/tmp/a'],
            allowWrite: ['/tmp/b'],
            denyWrite: ['/tmp/c'],
          },
          network: { allowedDomains: ['example.com'], deniedDomains: ['evil.example'] },
        },
      }),
      PROJECT_ANCHORS, SOURCE);
    expect(layer.filesystem).toEqual({
      denyRead: ['/etc/shadow'],
      allowRead: ['/tmp/a'],
      allowWrite: ['/tmp/b'],
      denyWrite: ['/tmp/c'],
    });
    expect(layer.network).toEqual({
      allowedDomains: ['example.com'],
      deniedDomains: ['evil.example'],
    });
  });

  test('an individual invalid entry inside an otherwise-valid ALLOW array is skipped, not fatal', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({
        sandbox: { filesystem: { allowRead: ['/etc/shadow', 42, null, '/etc/passwd'] } },
      }),
      PROJECT_ANCHORS, SOURCE);
    expect(layer.filesystem.allowRead).toEqual(['/etc/shadow', '/etc/passwd']);
  });

  describe('permission-rule translation table', () => {
    test('permissions.deny Read(<path>) -> filesystem.denyRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Read(//secret/file)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual([]);
    });

    test('permissions.allow Read(<path>) -> filesystem.allowRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(//ok/file)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.allowRead).toEqual(['/ok/file']);
    });

    test('permissions.deny Edit(<path>) -> filesystem.denyRead AND filesystem.denyWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Edit(//secret/file)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual(['/secret/file']);
    });

    test('permissions.allow Edit(<path>) -> filesystem.allowWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Edit(//ok/file)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.allowWrite).toEqual(['/ok/file']);
      expect(layer.filesystem.allowRead).toEqual([]);
    });

    test('permissions.deny WebFetch(domain:<d>) -> network.deniedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['WebFetch(domain:evil.example)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.network.deniedDomains).toEqual(['evil.example']);
    });

    test('permissions.allow WebFetch(domain:<d>) -> network.allowedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['WebFetch(domain:example.com)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.network.allowedDomains).toEqual(['example.com']);
    });

    test('unrecognized ALLOW rule forms (WebFetch(*)) are ignored, not fatal', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({
          permissions: {
            allow: ['WebFetch(*)'],
          },
        }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer).toEqual(emptyLayer());
    });

    test('permissions.deny / permissions.allow Bash(<pattern>) -> bashRules.deny / bashRules.allow', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({
          permissions: {
            allow: ['Bash(ls:*)'],
            deny: ['Bash(rm:*)'],
          },
        }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.bashRules.deny).toEqual(['rm:*']);
      expect(layer.bashRules.allow).toEqual(['ls:*']);
      expect(layer.bashRules.ask).toEqual([]);
    });
  });

  describe('bashRules boundary values', () => {
    test('no layer contains any Bash(...) entry anywhere -> bashRules is all-empty', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(//ok)'], deny: ['Edit(//secret)'] } }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.bashRules).toEqual({ deny: [], allow: [], ask: [] });
    });

    test('Bash(<pattern>) in permissions.deny / permissions.allow / permissions.ask lands in the correspondingly-named array, not cross-contaminated', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({
          permissions: {
            deny: ['Bash(rm:*)'],
            allow: ['Bash(ls:*)'],
            ask: ['Bash(curl:*)'],
          },
        }),
        PROJECT_ANCHORS, SOURCE);
      expect(layer.bashRules).toEqual({ deny: ['rm:*'], allow: ['ls:*'], ask: ['curl:*'] });
    });
  });

  describe('rule-path anchor resolution (Issue #2350, measured against the installed claude binary -- see resolveRulePath\'s doc comment)', () => {
    test('//abs resolves to the literal absolute path, independent of the anchors passed in', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//abs/path)'] } }), PROJECT_ANCHORS, SOURCE);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//abs/path)'] } }), USER_ANCHORS, SOURCE);
      expect(viaProject.filesystem.denyRead).toEqual(['/abs/path']);
      expect(viaUser.filesystem.denyRead).toEqual(['/abs/path']);
    });

    test('/rel resolves against slashAnchorDir -- project anchor is the project root, NOT .claude/', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
    });

    test('/rel resolves against slashAnchorDir -- user anchor is the settings file\'s own directory', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), USER_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/.claude/secrets/file']);
    });

    test('~/x resolves against homeDir, the same for every layer', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(~/secret)'] } }), PROJECT_ANCHORS, SOURCE);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(~/secret)'] } }), USER_ANCHORS, SOURCE);
      expect(viaProject.filesystem.denyRead).toEqual(['/home/dev/secret']);
      expect(viaUser.filesystem.denyRead).toEqual(['/home/dev/secret']);
    });

    test('bare x resolves against cwd, the same for every layer', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(secret)'] } }), PROJECT_ANCHORS, SOURCE);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(secret)'] } }), USER_ANCHORS, SOURCE);
      expect(viaProject.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
      expect(viaUser.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
    });

    test('bare ./x resolves identically to bare x (the leading ./ is stripped)', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(./secret)'] } }), PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
    });

    test('Edit(<path>) resolves through the same anchor logic as Read(<path>)', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Edit(/secrets/file)'] } }), PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
      expect(layer.filesystem.denyWrite).toEqual(['/home/dev/project/secrets/file']);
    });

    test('boundary: an empty pattern (Read()) in deny is an unrecognized form -- throws', () => {
      expect(() =>
        parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read()'] } }), PROJECT_ANCHORS, SOURCE),
      ).toThrow(SandboxSettingsError);
    });

    test('boundary: a lone "//" with no further path denies nothing (measured: the real engine treats it as inert, not as "deny /")', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//)'] } }), PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual([]);
    });

    test('boundary: a glob suffix is carried through unchanged after the anchor is resolved', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/**)'] } }), PROJECT_ANCHORS, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/**']);
    });

    test('a trailing slash on slashAnchorDir does not produce a doubled slash', () => {
      const trailingSlashAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/home/dev/project/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), trailingSlashAnchors, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
    });

    test('a root slashAnchorDir ("/") with an empty suffix (Read(/)) resolves to the root directory itself, not an empty string', () => {
      const rootAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/)'] } }), rootAnchors, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/']);
    });

    test('a root slashAnchorDir ("/") with a nonempty suffix still resolves correctly (no doubled slash)', () => {
      const rootAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/x)'] } }), rootAnchors, SOURCE);
      expect(layer.filesystem.denyRead).toEqual(['/x']);
    });
  });
});

describe('mergeClaudeSettingsLayers (boundary values, Issue #2347 section 2)', () => {
  test('no settings files exist anywhere, protectedPaths empty -> every list empty, enabled false', () => {
    expect(mergeClaudeSettingsLayers([], [])).toEqual({
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    });
  });

  test('exactly one layer sets sandbox.enabled: true, no others define it -> enabled: true', () => {
    const managed = emptyLayer();
    const user = { ...emptyLayer(), sandboxEnabled: true };
    const result = mergeClaudeSettingsLayers([managed, user], []);
    expect(result.enabled).toBe(true);
  });

  test('two layers both define sandbox.enabled with different values -> higher-precedence layer wins', () => {
    const projectLocal = { ...emptyLayer(), sandboxEnabled: false };
    const user = { ...emptyLayer(), sandboxEnabled: true };
    // Highest-precedence first: managed, project-local, shared-project, user.
    const result = mergeClaudeSettingsLayers([projectLocal, user], []);
    expect(result.enabled).toBe(false);
  });

  test('the same path in denyRead (one layer) and allowRead (another) -> both appear in the final union', () => {
    const layerA = { ...emptyLayer(), filesystem: { ...emptyLayer().filesystem, denyRead: ['/same/path'] } };
    const layerB = { ...emptyLayer(), filesystem: { ...emptyLayer().filesystem, allowRead: ['/same/path'] } };
    const result = mergeClaudeSettingsLayers([layerA, layerB], []);
    expect(result.filesystem.denyRead).toEqual(['/same/path']);
    expect(result.filesystem.allowRead).toEqual(['/same/path']);
  });

  test('protectedPaths non-empty, no layer defines denyWrite -> the extra paths still appear in filesystem.denyWrite', () => {
    const result = mergeClaudeSettingsLayers([emptyLayer()], ['/etc/claude-code/managed-settings.json']);
    expect(result.filesystem.denyWrite).toEqual(['/etc/claude-code/managed-settings.json']);
  });

  test('list keys union across ALL layers, never replaced by a single layer', () => {
    const managed = { ...emptyLayer(), filesystem: { ...emptyLayer().filesystem, denyRead: ['/a'] } };
    const user = { ...emptyLayer(), filesystem: { ...emptyLayer().filesystem, denyRead: ['/b'] } };
    const result = mergeClaudeSettingsLayers([managed, user], []);
    expect(new Set(result.filesystem.denyRead)).toEqual(new Set(['/a', '/b']));
  });

  test('bashRules.deny / allow / ask union across all layers', () => {
    const managed = { ...emptyLayer(), bashRules: { deny: ['rm:*'], allow: [], ask: [] } };
    const user = { ...emptyLayer(), bashRules: { deny: [], allow: ['ls:*'], ask: ['curl:*'] } };
    const result = mergeClaudeSettingsLayers([managed, user], []);
    expect(result.bashRules).toEqual({ deny: ['rm:*'], allow: ['ls:*'], ask: ['curl:*'] });
  });
});

describe('classifyRulePathForm / isRelativeManagedRuleForm (Issue #2353)', () => {
  test('a //abs path is literal-abs, and NOT relative', () => {
    expect(classifyRulePathForm('//etc/claude-code/managed-settings.json')).toBe('literal-abs');
    expect(isRelativeManagedRuleForm('//etc/claude-code/managed-settings.json')).toBe(false);
  });

  test('a bare ~ and a ~/path are home-relative, and NOT relative (in this sense)', () => {
    expect(classifyRulePathForm('~')).toBe('home-relative');
    expect(classifyRulePathForm('~/secrets.json')).toBe('home-relative');
    expect(isRelativeManagedRuleForm('~/secrets.json')).toBe(false);
  });

  test('a single-leading-slash /path is slash-relative, and IS relative', () => {
    expect(classifyRulePathForm('/etc/passwd')).toBe('slash-relative');
    expect(isRelativeManagedRuleForm('/etc/passwd')).toBe(true);
  });

  test('a bare path (no leading ~/slash) is cwd-relative, and IS relative, including a ./ form', () => {
    expect(classifyRulePathForm('secrets.json')).toBe('cwd-relative');
    expect(isRelativeManagedRuleForm('secrets.json')).toBe(true);
    expect(classifyRulePathForm('./secrets.json')).toBe('cwd-relative');
    expect(isRelativeManagedRuleForm('./secrets.json')).toBe(true);
  });
});

const DIR = '/home/dev/project';

function parse(settings: unknown, kind: SettingsLayerKind = 'project', anchors: RulePathAnchors = PROJECT_ANCHORS) {
  return parseClaudeSettingsLayer(JSON.stringify(settings), anchors, { kind, filePath: `/settings/${kind}.json` });
}

describe('deny rules that must not be dropped', () => {
  test.each(['ls', 'a && b; c | d', 'echo $(x)', 'time y', 'multi\nline'])(
    'a bare Bash deny blocks %j',
    (command) => {
      const { bashRules } = parse({ permissions: { deny: ['Bash'] } });
      expect(checkBashPermission(command, bashRules).matchedRule?.mode).toBe('deny');
    },
  );

  test('a bare Bash ask blocks as ask', () => {
    const { bashRules } = parse({ permissions: { ask: ['Bash'] } });
    expect(checkBashPermission('ls -la', bashRules).matchedRule?.mode).toBe('ask');
  });

  test('a bare Bash allow is ignored', () => {
    expect(parse({ permissions: { allow: ['Bash'] } })).toEqual(emptyLayer());
  });

  test('a Write(<path>) deny translates exactly like Edit(<path>)', () => {
    const viaWrite = parse({ permissions: { deny: ['Write(//secret/file)'] } });
    expect(viaWrite).toEqual(parse({ permissions: { deny: ['Edit(//secret/file)'] } }));
    expect(viaWrite.filesystem.denyWrite).toEqual(['/secret/file']);
  });

  test.each(['Read', 'Edit', 'Write', 'WebFetch', 'WebFetch(*)', 'WebFetch(evil.example)', 'Bash()'])(
    'a deny of the form %s throws, naming the rule and the file',
    (rule) => {
      const run = () => parse({ permissions: { deny: [rule] } });
      expect(run).toThrow(SandboxSettingsError);
      expect(run).toThrow(rule);
      expect(run).toThrow('/settings/project.json');
    },
  );

  test.each(['mcp__server__tool', 'mcp__server', 'Task', 'Task(agent)'])(
    'a deny for a tool the sandbox does not model (%s) is ignored',
    (rule) => {
      expect(parse({ permissions: { deny: [rule] } })).toEqual(emptyLayer());
    },
  );

  test('unrecognized allow entries are ignored', () => {
    expect(parse({ permissions: { allow: ['Read', 'Edit', 'Write(//x)', 'WebFetch'] } })).toEqual(emptyLayer());
  });
});

// Measured reach, mutation "resolve sandbox.filesystem entries with the permission-rule resolver":
// - this describe: every "/abs/p" cell, and the "./p" and "p/q" cells in user and managed settings
//   (e.g. 'denyRead /abs/p in user settings', 'denyWrite p/q in managed settings');
//   '/tmp/x in a deny stays /tmp/x (user)', '(project)', '(project-local)', '(managed)';
//   '../x is normalized to /home/dev/x' and the other three normalization cases;
//   'the unsupported form "~other/x" ...' and 'the unsupported form "" ...'
// - "write-side deny globs": 'read-side globs are passed through', 'an allowWrite glob is not an error'
// - "parseClaudeSettingsLayer": 'parses sandbox.filesystem and sandbox.network arrays (literal, not
//   rule-path-resolved)', 'an individual invalid entry inside an otherwise-valid ALLOW array is
//   skipped, not fatal'
// - embedded-agent-sandbox-config.test.ts, "unusable settings content": 'a bare relative filesystem
//   deny in managed settings fails the resolution', 'a bare relative filesystem allowWrite in managed
//   settings is ignored'
describe('sandbox.filesystem path prefixes', () => {
  const KEYS = ['denyRead', 'denyWrite', 'allowRead', 'allowWrite'] as const;
  const HOME = PROJECT_ANCHORS.homeDir;
  // `null`: the reference gives no base for this form in this layer.
  const TABLE: Array<[entry: string, expected: Record<SettingsLayerKind, string | null>]> = [
    ['/abs/p', { user: '/abs/p', project: '/abs/p', 'project-local': '/abs/p', managed: '/abs/p' }],
    ['//abs/p', { user: '/abs/p', project: '/abs/p', 'project-local': '/abs/p', managed: '/abs/p' }],
    ['~/p', { user: `${HOME}/p`, project: `${HOME}/p`, 'project-local': `${HOME}/p`, managed: `${HOME}/p` }],
    ['./p', { user: `${HOME}/.claude/p`, project: `${DIR}/p`, 'project-local': `${DIR}/p`, managed: null }],
    ['p/q', { user: `${HOME}/.claude/p/q`, project: `${DIR}/p/q`, 'project-local': `${DIR}/p/q`, managed: null }],
  ];

  for (const [entry, expected] of TABLE) {
    for (const kind of ['user', 'project', 'project-local', 'managed'] as const) {
      for (const key of KEYS) {
        test(`${key} ${entry} in ${kind} settings`, () => {
          const run = () => parse({ sandbox: { filesystem: { [key]: [entry] } } }, kind);
          const resolved = expected[kind];
          if (resolved !== null) expect(run().filesystem[key]).toEqual([resolved]);
          else if (key.startsWith('deny')) expect(run).toThrow(SandboxSettingsError);
          else expect(run().filesystem[key]).toEqual([]);
        });
      }
    }
  }

  test.each(['user', 'project', 'project-local', 'managed'] as const)('/tmp/x in a deny stays /tmp/x (%s)', (kind) => {
    expect(parse({ sandbox: { filesystem: { denyWrite: ['/tmp/x'] } } }, kind).filesystem.denyWrite).toEqual(['/tmp/x']);
  });

  test.each([
    ['../x', '/home/dev/x'],
    ['a/./b/../c/', `${DIR}/a/c`],
    ['.', DIR],
    ['~', HOME],
    ['/a/../b//c/', '/b/c'],
  ])('%s is normalized to %s', (entry, resolved) => {
    expect(parse({ sandbox: { filesystem: { denyWrite: [entry] } } }).filesystem.denyWrite).toEqual([resolved]);
  });

  test.each(['~other/x', ''])('the unsupported form %j fails a deny key and is ignored in an allow key', (entry) => {
    expect(() => parse({ sandbox: { filesystem: { denyRead: [entry] } } })).toThrow(SandboxSettingsError);
    expect(parse({ sandbox: { filesystem: { allowRead: [entry] } } }).filesystem.allowRead).toEqual([]);
  });

  test('empty arrays and absent keys yield no entries and no error', () => {
    const empty = { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] };
    expect(parse({ sandbox: { filesystem: empty } }, 'managed')).toEqual(emptyLayer());
    expect(parse({ sandbox: { filesystem: {}, network: {} }, permissions: {} }, 'managed')).toEqual(emptyLayer());
  });
});

// Measured reach, mutation "no glob rejection": under each of "Edit deny", "Write deny" and
// "filesystem.denyWrite": '**/name throws', '~/dir/*.key throws', '~/dir/* throws', '~/a? throws',
// '~/a[1] throws', '~/**/x/** throws'. No server test fails.
describe('write-side deny globs', () => {
  const WRITE_DENIES: Array<[name: string, settings: (path: string) => unknown]> = [
    ['Edit deny', (p) => ({ permissions: { deny: [`Edit(${p})`] } })],
    ['Write deny', (p) => ({ permissions: { deny: [`Write(${p})`] } })],
    ['filesystem.denyWrite', (p) => ({ sandbox: { filesystem: { denyWrite: [p] } } })],
  ];

  describe.each(WRITE_DENIES)('%s', (_name, settings) => {
    test('a trailing /** denies the directory itself', () => {
      expect(parse(settings('~/dir/**')).filesystem.denyWrite).toEqual(['/home/dev/dir']);
    });

    test.each(['**/name', '~/dir/*.key', '~/dir/*', '~/a?', '~/a[1]', '~/**/x/**'])('%s throws', (entry) => {
      const run = () => parse(settings(entry));
      expect(run).toThrow(SandboxSettingsError);
      expect(run).toThrow(entry);
    });

    test('a glob character in the project path alone does not refuse a plain entry', () => {
      const anchors = { ...PROJECT_ANCHORS, cwd: '/home/dev/app[1]', slashAnchorDir: '/home/dev/app[1]' };
      expect(parse(settings('./secret'), 'project', anchors).filesystem.denyWrite).toEqual(['/home/dev/app[1]/secret']);
    });
  });

  test('read-side globs are passed through', () => {
    expect(parse({ permissions: { deny: ['Read(//d/**/name)'] } }).filesystem.denyRead).toEqual(['/d/**/name']);
    expect(parse({ sandbox: { filesystem: { denyRead: ['/d/*.key'] } } }).filesystem.denyRead).toEqual(['/d/*.key']);
  });

  test('an allowWrite glob is not an error', () => {
    expect(parse({ sandbox: { filesystem: { allowWrite: ['/d/*'] } } }).filesystem.allowWrite).toEqual(['/d/*']);
    expect(parse({ permissions: { allow: ['Edit(//d/*)'] } }).filesystem.allowWrite).toEqual(['/d/*']);
  });
});

describe('wrong shapes', () => {
  const DENY_KEYS: Array<[key: string, settings: (value: unknown) => unknown]> = [
    ['permissions.deny', (v) => ({ permissions: { deny: v } })],
    ['permissions.ask', (v) => ({ permissions: { ask: v } })],
    ['sandbox.filesystem.denyRead', (v) => ({ sandbox: { filesystem: { denyRead: v } } })],
    ['sandbox.filesystem.denyWrite', (v) => ({ sandbox: { filesystem: { denyWrite: v } } })],
    ['sandbox.network.deniedDomains', (v) => ({ sandbox: { network: { deniedDomains: v } } })],
  ];

  describe.each(DENY_KEYS)('%s', (key, settings) => {
    test.each([
      ['a single string instead of an array', '/secret-value'],
      ['an array with a number', ['/secret-value', 1]],
    ])('%s throws, naming the key but not the value', (_name, value) => {
      let message = '';
      try {
        parse(settings(value));
      } catch (error) {
        expect(error).toBeInstanceOf(SandboxSettingsError);
        message = error instanceof Error ? error.message : '';
      }
      expect(message).toContain(key);
      expect(message).toContain('/settings/project.json');
      expect(message).not.toContain('secret-value');
    });
  });

  test.each([
    ['permissions.allow', (v: unknown) => ({ permissions: { allow: v } })],
    ['sandbox.filesystem.allowRead', (v: unknown) => ({ sandbox: { filesystem: { allowRead: v } } })],
    ['sandbox.filesystem.allowWrite', (v: unknown) => ({ sandbox: { filesystem: { allowWrite: v } } })],
    ['sandbox.network.allowedDomains', (v: unknown) => ({ sandbox: { network: { allowedDomains: v } } })],
  ])('the allow-side key %s ignores a wrong shape', (_key, settings) => {
    expect(parse(settings('value'))).toEqual(emptyLayer());
    expect(() => parse(settings([1]))).not.toThrow();
  });
});

// Measured reach, mutation "no container check" (a non-object container is ignored or read through):
// under each of the "permissions", "sandbox", "sandbox.filesystem" and "sandbox.network" describes:
// 'an empty array throws, naming the key and the file but not the value' (under "permissions" this is
// the case where `permissions: []` resolves), 'an array throws, ...', 'null throws, ...',
// 'a string throws, ...', 'a number throws, ...', 'a boolean throws, ...'.
// The 'sandbox.enabled as ...' cases do not fail, and no server test fails.
describe('wrong shapes: containers and sandbox.enabled', () => {
  const CONTAINERS: Array<[key: string, settings: (value: unknown) => unknown]> = [
    ['permissions', (v) => ({ permissions: v })],
    ['sandbox', (v) => ({ sandbox: v })],
    ['sandbox.filesystem', (v) => ({ sandbox: { filesystem: v } })],
    ['sandbox.network', (v) => ({ sandbox: { network: v } })],
  ];

  function errorMessage(value: unknown): string {
    try {
      parse(value);
    } catch (error) {
      expect(error).toBeInstanceOf(SandboxSettingsError);
      return error instanceof Error ? error.message : '';
    }
    throw new Error('expected the settings to be refused');
  }

  describe.each(CONTAINERS)('%s', (key, settings) => {
    test.each([
      ['an empty array', []],
      ['an array', ['secret-value']],
      ['null', null],
      ['a string', 'secret-value'],
      ['a number', 12345],
      ['a boolean', true],
    ])('%s throws, naming the key and the file but not the value', (_name, value) => {
      const message = errorMessage(settings(value));
      expect(message).toContain(`"${key}" must be an object`);
      expect(message).toContain('/settings/project.json');
      expect(message).not.toContain('secret-value');
      expect(message).not.toContain('12345');
    });
  });

  test.each(['true', 1, null])('sandbox.enabled as %j throws and is never coerced', (value) => {
    const message = errorMessage({ sandbox: { enabled: value } });
    expect(message).toContain('"sandbox.enabled" must be a boolean');
    expect(message).toContain('/settings/project.json');
  });

  test('absent containers and an absent enabled resolve to an empty layer', () => {
    for (const settings of [{}, { sandbox: {} }, { permissions: {} }, { sandbox: { filesystem: {}, network: {} } }]) {
      expect(parse(settings)).toEqual(emptyLayer());
    }
  });
});

// Measured reach, per mutation:
// - "no ask skip for file and web tools": here, every "as an ask for a file or web tool is not
//   translated" case, and 'a well-formed ask for a tool with no ask-side mapping is ignored'
// - "a Bash ask is skipped too": here, both "throws as an ask rule" cases (' Bash(rm:*)', 'Bash()')
// - "the skip applies to deny too": here, the five "still throws as a deny rule" cases; also cases
//   in 'deny rules that must not be dropped' ('a deny of the form Read throws, ...'), 'write-side
//   deny globs' ('Edit deny > **/name throws') and the permission-rule translation table
// - "the tool name is not trimmed": here, '" Bash(rm:*)" throws as an ask rule, ...'
describe('ask rules that must not be dropped', () => {
  test.each([' Bash(rm:*)', 'Bash()'])(
    '%j throws as an ask rule, naming the rule and the file',
    (rule) => {
      const run = () => parse({ permissions: { ask: [rule] } });
      expect(run).toThrow(SandboxSettingsError);
      expect(run).toThrow(`the ask rule "${rule}"`);
      expect(run).toThrow('/settings/project.json');
    },
  );

  test.each(['Read', 'Edit', 'Write', 'WebFetch', 'WebFetch(*)', 'Write(//x/**)', ' Edit', 'Read()'])(
    '%j as an ask for a file or web tool is not translated, in any form',
    (rule) => {
      expect(parse({ permissions: { ask: [rule] } })).toEqual(emptyLayer());
    },
  );

  test.each(['Read', 'Edit', 'Write', 'WebFetch', 'WebFetch(*)'])('%j still throws as a deny rule', (rule) => {
    expect(() => parse({ permissions: { deny: [rule] } })).toThrow(`the deny rule "${rule}"`);
  });

  test('an ask for a tool the sandbox does not model is ignored', () => {
    expect(parse({ permissions: { ask: ['mcp__server__tool', 'mcp__server', 'Task(agent)'] } })).toEqual(emptyLayer());
  });

  test('a well-formed ask for a tool with no ask-side mapping is ignored', () => {
    const ask = ['Read(//a)', 'Edit(//d/*)', 'Write(//a)', 'WebFetch(domain:example.com)'];
    expect(parse({ permissions: { ask } })).toEqual(emptyLayer());
  });
});

// The runtime enforces a read glob beneath a directory whose own name holds glob
// characters, so the resolver passes it through unchanged.
// Measured reach, mutation "refuse a read glob under a base that has glob characters":
// - this describe: the three "bracketed base" cases
describe('read-side globs beneath a base with glob characters', () => {
  const settings = {
    sandbox: { filesystem: { denyRead: ['**/.probe'] } },
    permissions: { deny: ['Read(/**/.probe)'] },
  };
  const anchorsAt = (base: string) => ({ slashAnchorDir: base, homeDir: base, cwd: base });

  test.each([
    ['project root (bracketed base)', 'project', '/home/u/app[1]', '/home/u/app[1]/**/.probe'],
    ['user settings directory (bracketed base)', 'user', '/home/u[1]', '/home/u[1]/.claude/**/.probe'],
    ['project-local root (bracketed base)', 'project-local', '/srv/[slug]', '/srv/[slug]/**/.probe'],
    ['project root (plain base)', 'project', '/home/u/app', '/home/u/app/**/.probe'],
  ] as const)('%s passes through', (_name, kind, base, expected) => {
    const anchors = { ...anchorsAt(base), slashAnchorDir: kind === 'user' ? `${base}/.claude` : base };
    // One entry from the permission rule and one from sandbox.filesystem.
    expect(parse(settings, kind, anchors).filesystem.denyRead).toEqual([expected, expected]);
  });
});

// Measured reach:
// - mutation "the parser strips a byte order mark": 'a byte order mark throws' here, and 'a byte
//   order mark in a directly read file fails the resolution' in
//   embedded-agent-sandbox-config.test.ts
// - mutation "the parser tolerates comments and trailing commas": 'a line comment throws',
//   'a block comment throws', 'a trailing comma throws'
describe('content that JSON does not allow', () => {
  test.each([
    ['a byte order mark', '﻿{}'],
    ['a line comment', '{\n// note\n"permissions": {}\n}'],
    ['a block comment', '{ /* note */ }'],
    ['a trailing comma', '{ "permissions": {}, }'],
  ])('%s throws', (_name, raw) => {
    expect(() => parseClaudeSettingsLayer(raw, PROJECT_ANCHORS, SOURCE)).toThrow(SandboxSettingsError);
  });
});

// The runtime does not enforce a read deny with `..` after a glob, and resolving
// the `..` lexically would turn the pattern into a different literal path.
// Measured reach, mutation "no check for `..` after a glob":
// - this describe: every "deny %s throws" case under "denyRead" and "denyWrite", every
//   "allow %s is ignored" case under "allowRead" and "allowWrite", and every
//   "Read(...) deny %s throws" case. The "denyWrite" cases fail on the message only: the
//   write-side glob check still refuses them.
describe('a `..` after a glob segment', () => {
  const CLIMBING = [
    '/srv/builds/*/..',
    '/srv/a/*/../b',
    'a/*/../b',
    './a/?/..',
    '~/a/[ab]/../b',
    '/srv/a/**/../b/**',
  ];
  const fs = (key: string, entry: string) => ({ sandbox: { filesystem: { [key]: [entry] } } });

  describe.each(['denyRead', 'denyWrite'] as const)('%s', (key) => {
    test.each(CLIMBING)('deny %s throws', (entry) => {
      expect(() => parse(fs(key, entry))).toThrow(SandboxSettingsError);
      expect(() => parse(fs(key, entry))).toThrow('".." after a glob');
    });
  });

  describe.each(['allowRead', 'allowWrite'] as const)('%s', (key) => {
    test.each(CLIMBING)('allow %s is ignored', (entry) => {
      expect(parse(fs(key, entry)).filesystem[key]).toEqual([]);
    });
  });

  test.each(['//srv/a/*/../b', '/a/*/../b', 'a/*/..', '~/a/?/../b'])('Read(...) deny %s throws', (path) => {
    const run = () => parse({ permissions: { deny: [`Read(${path})`] } });
    expect(run).toThrow(SandboxSettingsError);
    expect(run).toThrow(`Read(${path})`);
  });

  describe.each(['denyRead', 'denyWrite', 'allowRead', 'allowWrite'] as const)('%s', (key) => {
    test.each([
      ['../x', '/home/dev/x'],
      ['~/a/../b', '/home/dev/b'],
      ['/a/b/..', '/a'],
    ])('a plain `..` entry %s still resolves to %s', (entry, resolved) => {
      expect(parse(fs(key, entry)).filesystem[key]).toEqual([resolved]);
    });

    test('a trailing /** still works', () => {
      expect(parse(fs(key, '/srv/a/**')).filesystem[key]).toEqual([key === 'denyWrite' ? '/srv/a' : '/srv/a/**']);
    });

    test('a glob only in the base directory does not affect a relative `..` entry', () => {
      const anchors = { ...PROJECT_ANCHORS, cwd: '/home/dev/app[1]' };
      expect(parse(fs(key, '../x'), 'project', anchors).filesystem[key]).toEqual(['/home/dev/x']);
    });
  });

  test('a plain `..` in a Read(...) deny is passed through, also beneath a base with glob characters', () => {
    const anchors = { ...PROJECT_ANCHORS, cwd: '/home/dev/app[1]' };
    expect(parse({ permissions: { deny: ['Read(../x)'] } }, 'project', anchors).filesystem.denyRead).toEqual([
      '/home/dev/app[1]/../x',
    ]);
  });
});
