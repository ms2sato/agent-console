import { describe, expect, test } from 'bun:test';
import { sandboxSettingsFinding, type SandboxSettingsFinding } from '../embedded-agent-sandbox-settings.js';
import { buildSandboxRefusalText, SETTINGS_TEXT_MAX_LENGTH, toSettingsTextLine, toShownSettingsFinding } from '../sandbox-settings-text.js';

const where = { file: '/home/dev/.claude/settings.json', layer: 'user' as const };
const blocks = (fields: Partial<SandboxSettingsFinding> = {}) =>
  sandboxSettingsFinding('blocks', { ...where, problem: 'the deny rule is wrong', fix: 'Write it right.', ...fields });

describe('buildSandboxRefusalText', () => {
  test('one blocking finding with an entry: no count sentence, no doubled period', () => {
    expect(buildSandboxRefusalText([blocks({ entry: 'WebFetch(*)' })])).toBe(
      'Refused: /home/dev/.claude/settings.json cannot be applied (Every command of this user is refused: WebFetch(*)). Fix: Write it right.',
    );
  });

  test('without an entry, or with an empty one, the problem is shown', () => {
    for (const entry of [undefined, '']) {
      expect(buildSandboxRefusalText([blocks({ entry, problem: 'the file is broken.' })])).toContain(
        ': the file is broken). Fix: Write it right.',
      );
    }
  });

  test('counts the other blocks and weaker findings, not info, and names the first blocking one', () => {
    const weaker = sandboxSettingsFinding('weaker', { ...where, problem: 'w', fix: 'w' });
    const info = sandboxSettingsFinding('info', { ...where, problem: 'i', fix: 'i' });
    const text = buildSandboxRefusalText([info, weaker, blocks({ entry: 'first' }), blocks({ entry: 'second' })]);
    expect(text).toContain(
      ': first). Fix: Write it right. 2 more problem(s); run check_sandbox_settings for the full list.',
    );
  });

  test('no blocking finding gives no text', () => {
    expect(buildSandboxRefusalText([])).toBeNull();
    expect(buildSandboxRefusalText([sandboxSettingsFinding('weaker', { ...where, problem: 'w', fix: 'w' })])).toBeNull();
  });

  test('settings-derived text is one line without escapes or control characters', () => {
    const text = buildSandboxRefusalText([
      blocks({
        file: '/tmp/a\nb',
        entry: 'Read(\u001b[31mred\u001b[0m\r\nnext\u0007\u001b]0;title\u0007 \u202ex)',
        fix: 'one\ttwo\u0000.',
      }),
    ]);
    expect(text).toBe(
      'Refused: /tmp/a b cannot be applied (Every command of this user is refused: Read(red next x)). Fix: one two.',
    );
  });
});

describe('toSettingsTextLine', () => {
  test('cuts a long value to the limit without splitting a surrogate pair', () => {
    expect(toSettingsTextLine('a'.repeat(SETTINGS_TEXT_MAX_LENGTH))).toHaveLength(SETTINGS_TEXT_MAX_LENGTH);
    const cut = toSettingsTextLine('a'.repeat(1000));
    expect(cut).toHaveLength(SETTINGS_TEXT_MAX_LENGTH);
    expect(cut.endsWith('...')).toBe(true);
    const astral = toSettingsTextLine(`${'a'.repeat(SETTINGS_TEXT_MAX_LENGTH - 4)}${'\u{1F600}'.repeat(5)}`);
    // In a `u` regex a paired surrogate is one code point, so only a lone one matches.
    expect(astral).not.toMatch(/\p{Cs}/u);
  });
});

describe('toShownSettingsFinding', () => {
  test('puts every settings-derived field on one line and keeps the class', () => {
    const shown = toShownSettingsFinding(blocks({ problem: 'a\nb', fix: 'c\nd', key: 'k\ny', entry: 'e\u001b[31m' }));
    for (const value of [shown.file, shown.problem, shown.fix, shown.key, shown.entry]) {
      expect(value).not.toMatch(/[\n\u001b]/);
    }
    expect(shown.class).toBe('blocks');
  });
});
