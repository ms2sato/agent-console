import { describe, expect, test } from 'bun:test';
import { checkBashPermission, matchBashRules } from '../bash-permission-matcher.js';

const EMPTY_RULES = { deny: [], ask: [], allow: [] };

describe('checkBashPermission: boundary values', () => {
  test('empty command string -> no subcommands -> pass', () => {
    expect(checkBashPermission('', { deny: ['rm -rf /'], ask: [], allow: [] })).toEqual({ decision: 'pass' });
    expect(matchBashRules('', { deny: ['rm -rf /'], ask: [], allow: [] })).toEqual([]);
  });

  test('both deny and ask arrays empty -> always pass regardless of command content', () => {
    const result = checkBashPermission('rm -rf /tmp/x', { deny: [], ask: [], allow: ['rm -rf /tmp/x'] });
    expect(result).toEqual({ decision: 'pass' });
  });

  test('a single subcommand exactly matching a deny pattern -> blocked', () => {
    const result = checkBashPermission('rm -rf /tmp/x', { deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    expect(result).toEqual({
      decision: 'blocked',
      matchedRule: { pattern: 'rm -rf /tmp/x', mode: 'deny', subcommand: 'rm -rf /tmp/x' },
    });
  });

  test('a compound command whose SECOND subcommand matches deny -> the whole call is blocked', () => {
    const result = checkBashPermission('safe-thing && rm -rf /tmp/x', {
      deny: ['rm -rf /tmp/x'],
      ask: [],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule).toEqual({ pattern: 'rm -rf /tmp/x', mode: 'deny', subcommand: 'rm -rf /tmp/x' });
  });

  test('a deny pattern matching content nested inside $(...) -> blocked (recursion)', () => {
    const result = checkBashPermission('echo $(rm -rf /tmp/x)', { deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule?.subcommand).toBe('rm -rf /tmp/x');
    expect(result.matchedRule?.mode).toBe('deny');
  });

  test('a quoted string containing && that does not introduce a new subcommand -> one subcommand, not split', () => {
    // "build && test" inside double quotes must not be treated as two
    // subcommands; a deny rule on the exact quoted echo command still
    // matches as ONE subcommand.
    const command = 'echo "build && test"';
    const result = checkBashPermission(command, { deny: [command], ask: [], allow: [] });
    expect(result).toEqual({
      decision: 'blocked',
      matchedRule: { pattern: command, mode: 'deny', subcommand: command },
    });
    // And the quoted && must not be mistaken for a real split: a deny rule
    // matching only "test" (the part after a hypothetical split) must NOT
    // match, proving the whole quoted string was treated as one unit.
    expect(checkBashPermission(command, { deny: ['test'], ask: [], allow: [] })).toEqual({ decision: 'pass' });
  });

  test('nohup npm run build against deny Bash(npm run build:*) -> blocked (safe wrapper-stripping)', () => {
    const result = checkBashPermission('nohup npm run build', {
      deny: ['npm run build:*'],
      ask: [],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule).toEqual({
      pattern: 'npm run build:*',
      mode: 'deny',
      subcommand: 'npm run build',
    });
  });

  test('timeout 30 npm run build against the SAME rule -> NOT blocked (documented limitation)', () => {
    const result = checkBashPermission('timeout 30 npm run build', {
      deny: ['npm run build:*'],
      ask: [],
      allow: [],
    });
    expect(result).toEqual({ decision: 'pass' });
  });

  test('an ask-mode match with no deny match -> blocked, ask treated as deny', () => {
    const result = checkBashPermission('rm -rf /tmp/x', { deny: [], ask: ['rm -rf /tmp/x'], allow: [] });
    expect(result).toEqual({
      decision: 'blocked',
      matchedRule: { pattern: 'rm -rf /tmp/x', mode: 'ask', subcommand: 'rm -rf /tmp/x' },
    });
  });

  test('a command matching ONLY an allow pattern -> pass (v1 never acts on allow)', () => {
    const result = checkBashPermission('npm install', { deny: [], ask: [], allow: ['npm install'] });
    expect(result).toEqual({ decision: 'pass' });
  });

  test('deny is preferred over ask in the reported match when both exist', () => {
    const result = checkBashPermission('rm -rf /tmp/x', {
      deny: ['rm -rf /tmp/x'],
      ask: ['rm -rf /tmp/x'],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule?.mode).toBe('deny');
  });
});

describe('matchBashRules: pattern compilation', () => {
  test('exact string pattern matches only the identical subcommand', () => {
    expect(matchBashRules('npm run build', { deny: ['npm run build'], ask: [], allow: [] })).toEqual([
      { pattern: 'npm run build', mode: 'deny', subcommand: 'npm run build' },
    ]);
    expect(matchBashRules('npm run build:prod', { deny: ['npm run build'], ask: [], allow: [] })).toEqual([]);
  });

  test('* wildcard matches any text anywhere, including spaces', () => {
    const rules = { deny: ['*rm -rf*'], ask: [], allow: [] };
    expect(matchBashRules('echo hi && rm -rf /tmp/x', rules)).toEqual([
      { pattern: '*rm -rf*', mode: 'deny', subcommand: 'rm -rf /tmp/x' },
    ]);
    expect(matchBashRules('rm -rf /tmp/x --verbose', rules)).toEqual([
      { pattern: '*rm -rf*', mode: 'deny', subcommand: 'rm -rf /tmp/x --verbose' },
    ]);
  });

  test('trailing :* matches the bare prefix and the prefix followed by whitespace + anything, but not a glued-on suffix', () => {
    const rules = { deny: ['npm run build:*'], ask: [], allow: [] };
    expect(matchBashRules('npm run build', rules)).toHaveLength(1);
    expect(matchBashRules('npm run build --watch', rules)).toHaveLength(1);
    expect(matchBashRules('npm run builder', rules)).toHaveLength(0);
  });
});

describe('matchBashRules: recursion depth cap', () => {
  test('a pathological deeply-nested $(...) does not hang or stack-overflow -- bounded result', () => {
    const nestingLevels = 50;
    let inner = 'rm -rf /tmp/x';
    for (let i = 0; i < nestingLevels; i++) {
      inner = `$(${inner})`;
    }
    const command = `echo ${inner}`;
    const result = matchBashRules(command, { deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    // Deeply nested beyond the depth cap: the innermost content is never
    // reached, so no match is produced. The important assertion is that
    // this returns at all (no hang / stack overflow) with a bounded array.
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBeLessThanOrEqual(1);
  });

  test('content within the depth-5 cap is still matched', () => {
    // 5 levels of nesting: reachable within MAX_RECURSION_DEPTH.
    let inner = 'rm -rf /tmp/x';
    for (let i = 0; i < 5; i++) {
      inner = `$(${inner})`;
    }
    const command = `echo ${inner}`;
    const result = matchBashRules(command, { deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    expect(result).toEqual([{ pattern: 'rm -rf /tmp/x', mode: 'deny', subcommand: 'rm -rf /tmp/x' }]);
  });

  test('allow rules are never recursed into nested content', () => {
    const command = 'echo $(npm install)';
    const result = matchBashRules(command, { deny: [], ask: [], allow: ['npm install'] });
    expect(result).toEqual([]);
  });

  // CodeRabbit (PR #2351): an operator character INSIDE a nested $(...) /
  // `...` / (...) group must not be mistaken for a top-level split point.
  // Before the fix, `splitTopLevel` split on the `;` inside the
  // substitution, producing two fragments with unbalanced parentheses
  // ("echo $(printf x" and " npm run build)"); extractNestedGroups could
  // not recover an unbalanced group, so the deny rule never saw the nested
  // command at all and the gate passed it through unblocked.
  test('an operator inside $(...) does not split the group -- the nested command is still matched', () => {
    const result = checkBashPermission('echo $(printf x; npm run build)', {
      deny: ['npm run build:*'],
      ask: [],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule).toEqual({ pattern: 'npm run build:*', mode: 'deny', subcommand: 'npm run build' });
  });

  test('an operator inside a bare (...) subshell does not split the group -- the nested command is still matched', () => {
    const result = checkBashPermission('(printf x; npm run build)', {
      deny: ['npm run build:*'],
      ask: [],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule).toEqual({ pattern: 'npm run build:*', mode: 'deny', subcommand: 'npm run build' });
  });

  test('an operator inside a backtick group does not split the group -- the nested command is still matched', () => {
    const result = checkBashPermission('echo `printf x; npm run build`', {
      deny: ['npm run build:*'],
      ask: [],
      allow: [],
    });
    expect(result.decision).toBe('blocked');
    expect(result.matchedRule).toEqual({ pattern: 'npm run build:*', mode: 'deny', subcommand: 'npm run build' });
  });
});

describe('matchBashRules: split operators', () => {
  test.each(['&&', '||', ';', '|', '|&', '&', '\n'])('splits on %s at the top level', (operator) => {
    const command = `rm -rf /tmp/x${operator}echo done`;
    const result = matchBashRules(command, { deny: ['rm -rf /tmp/x'], ask: [], allow: [] });
    expect(result).toEqual([{ pattern: 'rm -rf /tmp/x', mode: 'deny', subcommand: 'rm -rf /tmp/x' }]);
  });
});

describe('matchBashRules: no rules at all', () => {
  test('returns an empty array for any command when all three buckets are empty', () => {
    expect(matchBashRules('rm -rf /', EMPTY_RULES)).toEqual([]);
  });
});
