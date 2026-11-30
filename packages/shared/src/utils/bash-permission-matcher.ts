/**
 * Best-effort, string-matching guard that applies an agent's OWN Claude Code
 * `Bash(...)` permission rules (`permissions.deny` / `permissions.ask` /
 * `permissions.allow`, resolved by `embedded-agent-sandbox-settings.ts`'s
 * `bashRules`) to a command string before it is spawned. Pure, synchronous,
 * no `fs` / `child_process` / Bun process APIs -- this package is bundled by
 * the client too.
 *
 * THIS IS NOT A SECURITY BOUNDARY. It mirrors the same limitation Claude
 * Code's own native Bash permission check has: an absolute binary path or a
 * `bash -c '...'` wrapper around the real command defeats string-pattern
 * matching entirely, by construction. The actual enforcement boundary is the
 * OS-level sandbox (ASRT, Layer 2 PR C onward). See `matchBashRules`'s doc
 * comment for the full list of known limitations.
 */

/** The three Claude Code `permissions.*` buckets a `Bash(<pattern>)` rule can come from. */
export type BashRuleMode = 'deny' | 'ask' | 'allow';

export interface BashRuleMatch {
  pattern: string; // the raw text inside Bash(...), no wrapper
  mode: BashRuleMode;
  subcommand: string; // the subcommand text that matched
}

/** Recognized leading wrapper words that take no required argument of their own, stripped before matching. */
const SAFE_WRAPPER_WORDS = ['time', 'nohup', 'command', 'builtin'] as const;

/** Bounded loop count for repeated wrapper-stripping; a realistic command nests at most a couple of these. */
const MAX_WRAPPER_STRIP_ITERATIONS = 5;

/** How many levels of `$(...)` / backtick / `(...)` nesting `deny`/`ask` matching recurses into. */
const MAX_RECURSION_DEPTH = 5;

const SAFE_WRAPPER_RE = new RegExp(`^(?:${SAFE_WRAPPER_WORDS.join('|')})(?:\\s+|$)`);

/** Strips at most `MAX_WRAPPER_STRIP_ITERATIONS` leading safe-wrapper words from a subcommand. */
function stripSafeWrappers(subcommand: string): string {
  let result = subcommand.trim();
  for (let i = 0; i < MAX_WRAPPER_STRIP_ITERATIONS; i++) {
    const match = SAFE_WRAPPER_RE.exec(result);
    if (!match) break;
    result = result.slice(match[0].length).trimStart();
  }
  return result;
}

/**
 * Splits `command` into subcommands on &&, ||, ;, |, |&, &, and newline,
 * tracking single/double quote nesting at the TOP LEVEL ONLY so an operator
 * character inside a simple quoted string ("a && b") does not cause a false
 * split. Backslash-escaped quotes, heredocs, here-strings and ANSI-C quoting
 * are NOT tracked (see the "Known limitations" comment on `matchBashRules`).
 *
 * A balanced `$(...)`, backtick `` `...` ``, or bare `(...)` group is copied
 * into the current subcommand WHOLE, never split into pieces -- an operator
 * character inside one (`$(printf x; npm run build)`) must not be mistaken
 * for a top-level split point, or the fragments it produces would have
 * unbalanced parentheses and `extractNestedGroups` could never recover the
 * nested command for deny/ask matching (the exact bypass this preserves
 * against). An UNTERMINATED group (no matching close) falls through to the
 * ordinary per-character scan below, same as `extractNestedGroups`' own
 * "skip and continue" handling of the identical case.
 *
 * Returns trimmed, non-empty subcommands only.
 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const end = findMatchingParen(text, i + 2);
      if (end !== -1) {
        current += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1) {
        current += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (ch === '(') {
      const end = findMatchingParen(text, i + 1);
      if (end !== -1) {
        current += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '|&') {
      parts.push(current);
      current = '';
      i += 2;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n') {
      parts.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i++;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Finds the index of the `)` balancing the `(` implicitly opened just before `startIdx`. Returns -1 if unbalanced. */
function findMatchingParen(text: string, startIdx: number): number {
  let depth = 1;
  for (let i = startIdx; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Scans `text` for `$(...)`, backtick `...`, and bare `(...)` groups and
 * returns their inner content. Shallow and not quote-aware (same documented
 * limitation as `splitTopLevel`) -- a scan good enough to catch deny/ask
 * rules hidden inside command substitution, not a shell parser.
 */
function extractNestedGroups(text: string): string[] {
  const groups: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '$' && text[i + 1] === '(') {
      const start = i + 2;
      const end = findMatchingParen(text, start);
      if (end === -1) {
        i++;
        continue;
      }
      groups.push(text.slice(start, end));
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end === -1) {
        i++;
        continue;
      }
      groups.push(text.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (ch === '(') {
      const start = i + 1;
      const end = findMatchingParen(text, start);
      if (end === -1) {
        i++;
        continue;
      }
      groups.push(text.slice(start, end));
      i = end + 1;
      continue;
    }
    i++;
  }
  return groups;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Converts a pattern body (no `Bash(...)` wrapper, no trailing `:*` sugar) into a regex source, treating every `*` as "any text including spaces". */
function wildcardToRegexSource(body: string): string {
  return body
    .split('*')
    .map((segment) => escapeRegExp(segment))
    .join('[\\s\\S]*');
}

/**
 * Compiles one raw `Bash(<pattern>)` pattern into an anchored, full-string
 * regex: exact text when there is no wildcard, `*` expands to "any text
 * including spaces" anywhere it appears, and a trailing `:*` is sugar for an
 * optional trailing ` *` -- it matches the bare prefix itself (no trailing
 * text at all) OR the prefix followed by whitespace and anything, mirroring
 * Claude Code's own "starts with" semantics for this shorthand (confirmed by
 * research this session against `permissions.md`'s "Wildcard patterns"
 * section).
 */
function compilePattern(pattern: string): RegExp {
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2);
    const source = wildcardToRegexSource(prefix);
    return new RegExp(`^${source}(?:\\s[\\s\\S]*)?$`);
  }
  const source = wildcardToRegexSource(pattern);
  return new RegExp(`^${source}$`);
}

interface CompiledRule {
  pattern: string;
  regex: RegExp;
}

function compileRules(patterns: string[]): CompiledRule[] {
  return patterns.map((pattern) => ({ pattern, regex: compilePattern(pattern) }));
}

function collectMatches(
  text: string,
  depth: number,
  compiledDeny: CompiledRule[],
  compiledAsk: CompiledRule[],
  compiledAllow: CompiledRule[],
  matches: BashRuleMatch[],
): void {
  for (const raw of splitTopLevel(text)) {
    const subcommand = stripSafeWrappers(raw);
    for (const rule of compiledDeny) {
      if (rule.regex.test(subcommand)) matches.push({ pattern: rule.pattern, mode: 'deny', subcommand });
    }
    for (const rule of compiledAsk) {
      if (rule.regex.test(subcommand)) matches.push({ pattern: rule.pattern, mode: 'ask', subcommand });
    }
    if (depth === 0) {
      for (const rule of compiledAllow) {
        if (rule.regex.test(subcommand)) matches.push({ pattern: rule.pattern, mode: 'allow', subcommand });
      }
    }
    if (depth < MAX_RECURSION_DEPTH) {
      for (const group of extractNestedGroups(subcommand)) {
        collectMatches(group, depth + 1, compiledDeny, compiledAsk, compiledAllow, matches);
      }
    }
  }
}

/**
 * Splits `command` into subcommands on &&, ||, ;, |, |&, &, and newline,
 * tracking single/double quote nesting at the TOP LEVEL ONLY so an
 * operator character inside a simple quoted string ("a && b") does not
 * cause a false split -- see "Known limitations" for what this does NOT
 * track. Strips a recognized leading wrapper word that takes no required
 * argument of its own (`time`, `nohup`, `command`, `builtin`) from each
 * subcommand before matching. For `deny`/`ask` rules ONLY, recurses into
 * $(...), `...`, and (...) content up to a depth of 5 and matches their
 * contents the same way (deny/ask must not be escapable by nesting).
 * `allow` rules match the TOP LEVEL ONLY, never recursed into (collected
 * for forward-compatibility with a future allow-list mode; v1 does not
 * act on it -- see `checkBashPermission`). Returns every rule that
 * matched any subcommand/nested content; no priority ordering here.
 *
 * ## Known limitations (never a silent gap -- restated in the PR body, the
 * glossary entry, and this comment)
 *
 * 1. **Quote tracking is shallow.** Backslash-escaped quotes, heredocs
 *    (`<<EOF`), here-strings (`<<<`), ANSI-C quoting (`$'...'`), and brace
 *    expansion are NOT tracked. A pathological command can defeat the split
 *    or the quote-tracking.
 * 2. **Wrapper stripping is incomplete by design.** Only wrappers with no
 *    required leading argument (`time`, `nohup`, `command`, `builtin`) are
 *    stripped. `timeout`, `nice`, `stdbuf` (which take their own
 *    positional/flag arguments before the real command) are deliberately
 *    NOT stripped in v1 -- a rule `Bash(npm run build:*)` will NOT match
 *    `timeout 30 npm run build`. This fails in the SAFE direction
 *    (under-matching, i.e. the command passes through unblocked) rather
 *    than the dangerous one (never treat an unparseable/unstripped
 *    subcommand as an ALLOW match).
 * 3. **Redirects are out of scope.** No cross-check against the
 *    Read/Edit-derived `filesystem.denyRead`/`allowRead` from the resolved
 *    sandbox config. A natural follow-up (the data is already available on
 *    the resolved config).
 * 4. **This is the same limitation Claude Code's own docs state for the
 *    native mechanism**: an absolute binary path (`/usr/bin/curl`) or a
 *    `bash -c '...'` wrapper around the real command defeats string-pattern
 *    matching entirely. This does not close that gap -- it does not, and
 *    cannot, by construction.
 */
export function matchBashRules(
  command: string,
  rules: { deny: string[]; ask: string[]; allow: string[] },
): BashRuleMatch[] {
  const compiledDeny = compileRules(rules.deny);
  const compiledAsk = compileRules(rules.ask);
  const compiledAllow = compileRules(rules.allow);
  const matches: BashRuleMatch[] = [];
  collectMatches(command, 0, compiledDeny, compiledAsk, compiledAllow, matches);
  return matches;
}

export interface BashPermissionCheckResult {
  decision: 'pass' | 'blocked';
  matchedRule?: BashRuleMatch; // set only when decision === 'blocked'; prefer a 'deny' match over an 'ask' match when both exist
}

/**
 * v1 enforcement is DENY/ASK ONLY (default-pass): a command that matches
 * NEITHER a deny NOR an ask rule always PASSES, regardless of whether an
 * allow rule would have matched it -- this never makes an existing,
 * unrestricted terminal-agent caller MORE restricted than today except
 * where an explicit deny/ask rule now applies. `ask` is treated
 * identically to `deny` (there is no synchronous "ask the user" UI for
 * this gateway -- see Background). NOT A SECURITY BOUNDARY -- see this
 * module's header comment.
 */
export function checkBashPermission(
  command: string,
  rules: { deny: string[]; ask: string[]; allow: string[] },
): BashPermissionCheckResult {
  const matches = matchBashRules(command, rules);
  const denyMatch = matches.find((m) => m.mode === 'deny');
  if (denyMatch) return { decision: 'blocked', matchedRule: denyMatch };
  const askMatch = matches.find((m) => m.mode === 'ask');
  if (askMatch) return { decision: 'blocked', matchedRule: askMatch };
  return { decision: 'pass' };
}
