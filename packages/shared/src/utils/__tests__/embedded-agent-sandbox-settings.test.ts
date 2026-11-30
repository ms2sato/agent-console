import { describe, expect, test } from 'bun:test';
import {
  mergeClaudeSettingsLayers,
  parseClaudeSettingsLayer,
  classifyRulePathForm,
  isRelativeManagedRuleForm,
  type ParsedSettingsLayer,
  type RulePathAnchors,
} from '../embedded-agent-sandbox-settings.js';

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
    expect(parseClaudeSettingsLayer(null, PROJECT_ANCHORS)).toEqual(emptyLayer());
  });

  test('whole-file-skip: unparseable JSON returns an all-empty layer, never throws', () => {
    expect(parseClaudeSettingsLayer('{ not json', PROJECT_ANCHORS)).toEqual(emptyLayer());
  });

  test('a non-object JSON value (e.g. an array or a bare number) returns an all-empty layer', () => {
    expect(parseClaudeSettingsLayer('42', PROJECT_ANCHORS)).toEqual(emptyLayer());
    expect(parseClaudeSettingsLayer('[1,2,3]', PROJECT_ANCHORS)).toEqual(emptyLayer());
  });

  test('parses sandbox.enabled and sandbox.failIfUnavailable', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true } }),
      PROJECT_ANCHORS,
    );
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
      PROJECT_ANCHORS,
    );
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

  test('an individual invalid entry inside an otherwise-valid array is skipped, not fatal', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({
        sandbox: { filesystem: { denyRead: ['/etc/shadow', 42, null, '/etc/passwd'] } },
      }),
      PROJECT_ANCHORS,
    );
    expect(layer.filesystem.denyRead).toEqual(['/etc/shadow', '/etc/passwd']);
  });

  describe('permission-rule translation table', () => {
    test('permissions.deny Read(<path>) -> filesystem.denyRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Read(//secret/file)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual([]);
    });

    test('permissions.allow Read(<path>) -> filesystem.allowRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(//ok/file)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.filesystem.allowRead).toEqual(['/ok/file']);
    });

    test('permissions.deny Edit(<path>) -> filesystem.denyRead AND filesystem.denyWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Edit(//secret/file)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual(['/secret/file']);
    });

    test('permissions.allow Edit(<path>) -> filesystem.allowWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Edit(//ok/file)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.filesystem.allowWrite).toEqual(['/ok/file']);
      expect(layer.filesystem.allowRead).toEqual([]);
    });

    test('permissions.deny WebFetch(domain:<d>) -> network.deniedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['WebFetch(domain:evil.example)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.network.deniedDomains).toEqual(['evil.example']);
    });

    test('permissions.allow WebFetch(domain:<d>) -> network.allowedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['WebFetch(domain:example.com)'] } }),
        PROJECT_ANCHORS,
      );
      expect(layer.network.allowedDomains).toEqual(['example.com']);
    });

    test('unrecognized rule forms (bare WebFetch(...)) are ignored, not fatal', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({
          permissions: {
            allow: ['WebFetch(*)'],
          },
        }),
        PROJECT_ANCHORS,
      );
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
        PROJECT_ANCHORS,
      );
      expect(layer.bashRules.deny).toEqual(['rm:*']);
      expect(layer.bashRules.allow).toEqual(['ls:*']);
      expect(layer.bashRules.ask).toEqual([]);
    });
  });

  describe('bashRules boundary values', () => {
    test('no layer contains any Bash(...) entry anywhere -> bashRules is all-empty', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(//ok)'], deny: ['Edit(//secret)'] } }),
        PROJECT_ANCHORS,
      );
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
        PROJECT_ANCHORS,
      );
      expect(layer.bashRules).toEqual({ deny: ['rm:*'], allow: ['ls:*'], ask: ['curl:*'] });
    });
  });

  describe('rule-path anchor resolution (Issue #2350, measured against the installed claude binary -- see resolveRulePath\'s doc comment)', () => {
    test('//abs resolves to the literal absolute path, independent of the anchors passed in', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//abs/path)'] } }), PROJECT_ANCHORS);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//abs/path)'] } }), USER_ANCHORS);
      expect(viaProject.filesystem.denyRead).toEqual(['/abs/path']);
      expect(viaUser.filesystem.denyRead).toEqual(['/abs/path']);
    });

    test('/rel resolves against slashAnchorDir -- project anchor is the project root, NOT .claude/', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), PROJECT_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
    });

    test('/rel resolves against slashAnchorDir -- user anchor is the settings file\'s own directory', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), USER_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/.claude/secrets/file']);
    });

    test('~/x resolves against homeDir, the same for every layer', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(~/secret)'] } }), PROJECT_ANCHORS);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(~/secret)'] } }), USER_ANCHORS);
      expect(viaProject.filesystem.denyRead).toEqual(['/home/dev/secret']);
      expect(viaUser.filesystem.denyRead).toEqual(['/home/dev/secret']);
    });

    test('bare x resolves against cwd, the same for every layer', () => {
      const viaProject = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(secret)'] } }), PROJECT_ANCHORS);
      const viaUser = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(secret)'] } }), USER_ANCHORS);
      expect(viaProject.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
      expect(viaUser.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
    });

    test('bare ./x resolves identically to bare x (the leading ./ is stripped)', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(./secret)'] } }), PROJECT_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secret']);
    });

    test('Edit(<path>) resolves through the same anchor logic as Read(<path>)', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Edit(/secrets/file)'] } }), PROJECT_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
      expect(layer.filesystem.denyWrite).toEqual(['/home/dev/project/secrets/file']);
    });

    test('boundary: an empty pattern (Read()) does not even match the rule regex -- ignored, not fatal', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read()'] } }), PROJECT_ANCHORS);
      expect(layer).toEqual(emptyLayer());
    });

    test('boundary: a lone "//" with no further path denies nothing (measured: the real engine treats it as inert, not as "deny /")', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//)'] } }), PROJECT_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual([]);
    });

    test('boundary: a glob suffix is carried through unchanged after the anchor is resolved', () => {
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/**)'] } }), PROJECT_ANCHORS);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/**']);
    });

    test('a trailing slash on slashAnchorDir does not produce a doubled slash', () => {
      const trailingSlashAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/home/dev/project/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/secrets/file)'] } }), trailingSlashAnchors);
      expect(layer.filesystem.denyRead).toEqual(['/home/dev/project/secrets/file']);
    });

    test('a root slashAnchorDir ("/") with an empty suffix (Read(/)) resolves to the root directory itself, not an empty string', () => {
      const rootAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/)'] } }), rootAnchors);
      expect(layer.filesystem.denyRead).toEqual(['/']);
    });

    test('a root slashAnchorDir ("/") with a nonempty suffix still resolves correctly (no doubled slash)', () => {
      const rootAnchors: RulePathAnchors = { ...PROJECT_ANCHORS, slashAnchorDir: '/' };
      const layer = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/x)'] } }), rootAnchors);
      expect(layer.filesystem.denyRead).toEqual(['/x']);
    });
  });
});

describe('mergeClaudeSettingsLayers (boundary values, Issue #2347 section 2)', () => {
  test('no settings files exist anywhere, extraDenyWritePaths empty -> every list empty, enabled false', () => {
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

  test("a layer's raw JSON is syntactically invalid -> whole-file-skip, sibling layers still contribute", () => {
    const broken = parseClaudeSettingsLayer('{ not json', PROJECT_ANCHORS);
    const sibling = parseClaudeSettingsLayer(JSON.stringify({ sandbox: { enabled: true } }), PROJECT_ANCHORS);
    const result = mergeClaudeSettingsLayers([broken, sibling], []);
    expect(result.enabled).toBe(true);
  });

  test('extraDenyWritePaths non-empty, no layer defines denyWrite -> the extra paths still appear in filesystem.denyWrite', () => {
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
