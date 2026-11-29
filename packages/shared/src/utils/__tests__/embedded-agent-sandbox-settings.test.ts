import { describe, expect, test } from 'bun:test';
import {
  mergeClaudeSettingsLayers,
  parseClaudeSettingsLayer,
  type ParsedSettingsLayer,
} from '../embedded-agent-sandbox-settings.js';

function emptyLayer(): ParsedSettingsLayer {
  return {
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

describe('parseClaudeSettingsLayer', () => {
  test('null (file absent) returns an all-empty layer', () => {
    expect(parseClaudeSettingsLayer(null)).toEqual(emptyLayer());
  });

  test('whole-file-skip: unparseable JSON returns an all-empty layer, never throws', () => {
    expect(parseClaudeSettingsLayer('{ not json')).toEqual(emptyLayer());
  });

  test('a non-object JSON value (e.g. an array or a bare number) returns an all-empty layer', () => {
    expect(parseClaudeSettingsLayer('42')).toEqual(emptyLayer());
    expect(parseClaudeSettingsLayer('[1,2,3]')).toEqual(emptyLayer());
  });

  test('parses sandbox.enabled and sandbox.failIfUnavailable', () => {
    const layer = parseClaudeSettingsLayer(
      JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true } }),
    );
    expect(layer.sandboxEnabled).toBe(true);
    expect(layer.sandboxFailIfUnavailable).toBe(true);
  });

  test('parses sandbox.filesystem and sandbox.network arrays', () => {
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
    );
    expect(layer.filesystem.denyRead).toEqual(['/etc/shadow', '/etc/passwd']);
  });

  describe('permission-rule translation table', () => {
    test('permissions.deny Read(<path>) -> filesystem.denyRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Read(/secret/file)'] } }),
      );
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual([]);
    });

    test('permissions.allow Read(<path>) -> filesystem.allowRead', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(/ok/file)'] } }),
      );
      expect(layer.filesystem.allowRead).toEqual(['/ok/file']);
    });

    test('permissions.deny Edit(<path>) -> filesystem.denyRead AND filesystem.denyWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['Edit(/secret/file)'] } }),
      );
      expect(layer.filesystem.denyRead).toEqual(['/secret/file']);
      expect(layer.filesystem.denyWrite).toEqual(['/secret/file']);
    });

    test('permissions.allow Edit(<path>) -> filesystem.allowWrite', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Edit(/ok/file)'] } }),
      );
      expect(layer.filesystem.allowWrite).toEqual(['/ok/file']);
      expect(layer.filesystem.allowRead).toEqual([]);
    });

    test('permissions.deny WebFetch(domain:<d>) -> network.deniedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { deny: ['WebFetch(domain:evil.example)'] } }),
      );
      expect(layer.network.deniedDomains).toEqual(['evil.example']);
    });

    test('permissions.allow WebFetch(domain:<d>) -> network.allowedDomains', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['WebFetch(domain:example.com)'] } }),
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
      );
      expect(layer.bashRules.deny).toEqual(['rm:*']);
      expect(layer.bashRules.allow).toEqual(['ls:*']);
      expect(layer.bashRules.ask).toEqual([]);
    });
  });

  describe('bashRules boundary values', () => {
    test('no layer contains any Bash(...) entry anywhere -> bashRules is all-empty', () => {
      const layer = parseClaudeSettingsLayer(
        JSON.stringify({ permissions: { allow: ['Read(/ok)'], deny: ['Edit(/secret)'] } }),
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
      );
      expect(layer.bashRules).toEqual({ deny: ['rm:*'], allow: ['ls:*'], ask: ['curl:*'] });
    });
  });

  test('path-literal gotcha: Read(/abs/path) and Read(//abs/path) parse to the same denyRead entry', () => {
    const single = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(/abs/path)'] } }));
    const double = parseClaudeSettingsLayer(JSON.stringify({ permissions: { deny: ['Read(//abs/path)'] } }));
    expect(single.filesystem.denyRead).toEqual(['/abs/path']);
    expect(double.filesystem.denyRead).toEqual(['/abs/path']);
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
    const broken = parseClaudeSettingsLayer('{ not json');
    const sibling = parseClaudeSettingsLayer(JSON.stringify({ sandbox: { enabled: true } }));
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
