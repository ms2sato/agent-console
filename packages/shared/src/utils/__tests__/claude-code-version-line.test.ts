import { describe, expect, it } from 'bun:test';
import { formatClaudeCodeVersionLine, parseClaudeCodeVersionLine } from '../claude-code-version-line.js';

const LINE = 'Claude Code version: declared=2.1.238 found=2.1.358';

describe('Claude Code version line', () => {
  it('formats the line the server parses back into both versions', () => {
    expect(formatClaudeCodeVersionLine('2.1.238', '2.1.358')).toBe(LINE);
    expect(parseClaudeCodeVersionLine(formatClaudeCodeVersionLine('2.1.238', '2.1.358'))).toEqual({
      declared: '2.1.238',
      found: '2.1.358',
    });
  });

  it.each([
    ['text before', `note: ${LINE}`],
    ['text after', `${LINE} (beta)`],
    ['a fourth version part', `${LINE}.1`],
    ['a second line', `${LINE}\nmore`],
    ['a trailing newline', `${LINE}\n`],
    ['a letter in the declared version', 'Claude Code version: declared=2.1.x found=2.1.358'],
    ['a letter in the found version', 'Claude Code version: declared=2.1.238 found=2.1.358a'],
    ['two-part versions', 'Claude Code version: declared=2.1 found=2.1'],
    ['an over-long part', 'Claude Code version: declared=2.1.238 found=2.1.123456'],
    ['dots read as any character', 'Claude Code version: declared=2x1x238 found=2.1.358'],
  ])('rejects %s', (_label, line) => {
    expect(parseClaudeCodeVersionLine(line)).toBeNull();
  });
});
