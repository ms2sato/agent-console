/**
 * Pure parsing/merging for Claude Code's own `settings.json` sandbox and
 * permission blocks, resolved into an Embedded Agent sandbox policy. No
 * `fs`, no `child_process`, no Bun process APIs -- this package is bundled
 * by the client too; the server-side reader that actually touches disk
 * lives in `packages/server/src/services/embedded-agent-sandbox-config.ts`.
 *
 * Settings layers, highest to lowest precedence: managed > project-local >
 * shared project > user (command-line `--settings` is not applicable here).
 * Scalar keys: the highest-precedence layer that defines the key wins. List
 * keys are unioned across every layer, never replaced.
 *
 * Nothing in a settings file is dropped silently. {@link inspectClaudeSettingsLayer}
 * is the only classifier of settings input: every entry is either translated
 * or reported as a {@link SandboxSettingsFinding}, whose class says whether it
 * refuses every command (`blocks`), leaves a written restriction unenforced
 * (`weaker`) or changes nothing (`info`). {@link parseClaudeSettingsLayer}
 * throws exactly when a `blocks` finding exists. The classification is the
 * branch table of `docs/design/embedded-agent-os-sandbox.md`'s "Settings
 * findings" section.
 */

/** Resolved sandbox policy, after merging every settings layer. */
export interface EmbeddedAgentSandboxConfig {
  enabled: boolean;
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] };
  network: { allowedDomains: string[]; deniedDomains: string[] };
  /**
   * Raw `Bash(<pattern>)` permission-rule patterns, bucketed by the
   * `permissions.deny` / `permissions.allow` / `permissions.ask` array they
   * came from, unioned across every settings layer. This field ONLY holds
   * the raw pattern strings -- no matching or enforcement logic is
   * implemented in this PR. Matching Bash command strings against these
   * patterns (e.g. against `run_process`'s command argument) is explicitly
   * deferred to a future PR/Issue.
   */
  bashRules: { deny: string[]; allow: string[]; ask: string[] };
}

/**
 * Caches the outcome of resolving a worker's sandbox policy at activation.
 * `'unresolved'` means resolution failed (a settings file
 * unreadable for a reason other than absence, an elevation or OS-user lookup
 * failure, or content that cannot be parsed or enforced) -- NOT the same as
 * a successfully resolved config with `enabled: false`. Both are treated
 * identically by any future enforcement gate: neither unblocks the
 * tool-policy block that currently withholds six MCP tools from
 * non-orchestrator embedded callers. `reason` is logged, not shown to the agent.
 */
export type EmbeddedAgentSandboxResolution =
  | { status: 'resolved'; config: EmbeddedAgentSandboxConfig }
  | { status: 'unresolved'; reason: string; findings?: readonly SandboxSettingsFinding[] };

/**
 * One settings layer's contribution, after translating BOTH the raw
 * `sandbox.*` block AND the `permissions.allow` / `permissions.deny` /
 * `permissions.ask` arrays into the same `filesystem`/`network`/`bashRules`
 * shape -- so `mergeClaudeSettingsLayers` only ever deals with one shape.
 *
 * `sandboxFailIfUnavailable` is parsed (confirmed settings-file key, see
 * `docs/design/asrt-task0-probe-findings.md`'s Q12 observable) but not yet
 * merged into `EmbeddedAgentSandboxConfig` -- this PR produces and threads
 * the resolved filesystem/network policy only; `failIfUnavailable` is a
 * future PR C concern (the actual `Options.sandbox` construction).
 */
export interface ParsedSettingsLayer {
  sandboxEnabled?: boolean;
  sandboxFailIfUnavailable?: boolean;
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] };
  network: { allowedDomains: string[]; deniedDomains: string[] };
  /**
   * Raw `Bash(<pattern>)` permission-rule patterns from this layer's
   * `permissions.deny` / `permissions.allow` / `permissions.ask` arrays.
   * This field ONLY holds the raw pattern strings -- no matching or
   * enforcement logic is implemented in this PR. Matching Bash command
   * strings against these patterns is explicitly deferred to a future
   * PR/Issue.
   */
  bashRules: { deny: string[]; allow: string[]; ask: string[] };
}

/** Which tier of the settings hierarchy a file belongs to. */
export type SettingsLayerKind = 'managed' | 'project-local' | 'project' | 'user';

export interface SettingsLayerSource {
  kind: SettingsLayerKind;
  /** Absolute path of the settings file, for error messages. */
  filePath: string;
}

/** What a finding does to the user's commands. */
export type SandboxSettingsFindingClass = 'blocks' | 'weaker' | 'info';

/** One problem in one settings layer: where it is, what happens instead, and how to fix it. */
export interface SandboxSettingsFinding {
  /** Path of the settings file (or directory) the finding is about. */
  file: string;
  layer: SettingsLayerKind;
  class: SandboxSettingsFindingClass;
  /** What is wrong. For a parse failure this carries the parser's message, which may quote the file. */
  problem: string;
  /** One sentence: what happens instead. */
  effect: string;
  /** What to write instead. */
  fix: string;
  /** Dotted settings key, e.g. `permissions.deny`. */
  key?: string;
  /** Position of the entry in the array at {@link key}. */
  index?: number;
  entry?: string;
  /** 1-based; a byte order mark is not counted as a column. */
  line?: number;
  column?: number;
}

const EFFECT_BY_CLASS: Record<SandboxSettingsFindingClass, string> = {
  blocks: 'Every command of this user is refused.',
  weaker: 'This restriction is not enforced for embedded agents.',
  info: 'This is ignored and nothing gets looser.',
};

/** Effect of a `deny` / `ask` entry for a tool that is not modeled, whatever its name. */
const UNMODELED_TOOL_EFFECT =
  'not enforced by agent-console for embedded agents. Whether the claude-sdk engine enforces it itself is not measured; the openai-api engine does not.';

/** Class of a file of zero bytes or only whitespace. */
const EMPTY_FILE_CLASS: SandboxSettingsFindingClass = 'info';

/** Class of a `deny` / `ask` entry for a tool that is not modeled. */
const UNMODELED_TOOL_CLASS: SandboxSettingsFindingClass = 'weaker';

/** Class of an `ask` entry for a modeled file or web tool. */
const UNTRANSLATED_ASK_CLASS: SandboxSettingsFindingClass = 'weaker';

/** A finding with its effect sentence filled in from the class. */
export function sandboxSettingsFinding(
  findingClass: SandboxSettingsFindingClass,
  fields: Omit<SandboxSettingsFinding, 'class' | 'effect'>,
): SandboxSettingsFinding {
  return { ...fields, class: findingClass, effect: EFFECT_BY_CLASS[findingClass] };
}

/** Thrown when settings cannot be applied. Carries every finding, not only the blocking ones. */
export class SandboxSettingsError extends Error {
  /** File of the first blocking finding. */
  readonly filePath: string;
  readonly findings: readonly SandboxSettingsFinding[];

  constructor(findings: readonly SandboxSettingsFinding[]) {
    const first = findings.find((finding) => finding.class === 'blocks');
    super(first ? `Cannot apply the settings in ${first.file}: ${first.problem}` : 'Cannot apply the settings');
    this.name = 'SandboxSettingsError';
    this.filePath = first?.file ?? '';
    this.findings = findings;
  }
}

/**
 * The `unresolved` resolution for a resolver failure. Keeps the findings, so
 * that a later refusal can name the file and the fix.
 */
export function unresolvedSandboxResolution(
  error: unknown,
): Extract<EmbeddedAgentSandboxResolution, { status: 'unresolved' }> {
  return {
    status: 'unresolved',
    reason: error instanceof Error ? error.message : String(error),
    ...(error instanceof SandboxSettingsError ? { findings: error.findings } : {}),
  };
}

/**
 * Copy of `containsGlobChars` from `@anthropic-ai/sandbox-runtime` 0.0.83,
 * `dist/sandbox/sandbox-utils.js`. A copy because this package is bundled for
 * the browser and the function is not part of the runtime's public API; a
 * server test compares the two.
 */
export function containsGlobChars(pathPattern: string): boolean {
  return (
    pathPattern.includes('*') ||
    pathPattern.includes('?') ||
    pathPattern.includes('[') ||
    pathPattern.includes(']')
  );
}

interface TextPosition {
  line: number;
  column: number;
}

/** Strings first, so that comment markers and commas inside them are not seen. */
const JSON_TOKEN = /"(?:\\.|[^"\\\r\n])*"?|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|\S/g;

/**
 * Names the things people put in a settings file that JSON does not allow:
 * a byte order mark, a comment, a trailing comma. Only the first of each, in
 * file order.
 */
function detectJsonDefects(text: string): Array<TextPosition & { name: string; fix: string }> {
  const hasBom = text.startsWith('﻿');
  const body = hasBom ? text.slice(1) : text;
  let comment: { offset: number; name: string } | undefined;
  let trailingComma: number | undefined;
  let openComma: number | undefined;
  for (const match of body.matchAll(JSON_TOKEN)) {
    const token = match[0];
    if (token.startsWith('//') || token.startsWith('/*')) {
      comment ??= { offset: match.index, name: token.startsWith('//') ? 'a // comment' : 'a /* */ comment' };
      continue;
    }
    if (token === '}' || token === ']') trailingComma ??= openComma;
    openComma = token === ',' ? match.index : undefined;
  }

  const found: Array<{ offset: number; name: string; fix: string }> = [];
  if (hasBom) found.push({ offset: 0, name: 'a byte-order mark', fix: 'save the file without a byte-order mark' });
  if (comment) found.push({ ...comment, fix: 'remove the comments' });
  if (trailingComma !== undefined) {
    found.push({ offset: trailingComma, name: 'a trailing comma', fix: 'remove the trailing commas' });
  }

  const positionOf = (offset: number): TextPosition => {
    const before = body.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: before.length, column: before[before.length - 1].length + 1 };
  };
  return found
    .sort((a, b) => a.offset - b.offset)
    .map(({ offset, name, fix }) => ({ ...positionOf(offset), name, fix }));
}

const SETTINGS_EXAMPLE = '{"permissions": {"deny": ["Read(~/private/**)"]}}';

function describeJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/** The file as a whole: `null` (absent) gives neither a document nor a finding. */
function readDocument(
  rawJson: string | null,
  { kind, filePath }: SettingsLayerSource,
): { document: Record<string, unknown> | null; finding?: SandboxSettingsFinding } {
  if (rawJson === null) return { document: null };
  const where = { file: filePath, layer: kind };
  if (rawJson.trim() === '') {
    return {
      document: null,
      finding: sandboxSettingsFinding(EMPTY_FILE_CLASS, {
        ...where,
        problem: 'the file is empty',
        fix: 'the file is empty; write {} or delete it',
      }),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    // The parser's message is dropped: it can quote the file, and settings
    // can hold secrets. It carries no position.
    const defects = detectJsonDefects(rawJson);
    const named = defects.map((d) => `${d.name} at ${d.line}:${d.column}`).join(', ');
    return {
      document: null,
      finding: sandboxSettingsFinding('blocks', {
        ...where,
        problem: `the file is not valid JSON${named ? `; it has ${named}` : ': syntax error'}`,
        fix:
          defects.length > 0
            ? `Make the file plain JSON: ${defects.map((d) => d.fix).join(', ')}.`
            : `Correct the JSON syntax, for example ${SETTINGS_EXAMPLE}`,
        ...(defects.length > 0 ? { line: defects[0].line, column: defects[0].column } : {}),
      }),
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      document: null,
      finding: sandboxSettingsFinding('blocks', {
        ...where,
        problem: `the file does not contain a JSON object: the top level is ${describeJsonType(parsed)}`,
        fix: `Write a JSON object, for example {} or ${SETTINGS_EXAMPLE}`,
      }),
    };
  }
  return { document: parsed as Record<string, unknown> };
}

function emptyLayer(): ParsedSettingsLayer {
  return {
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

/**
 * The anchor directories a `Read(<path>)` / `Edit(<path>)` permission-rule
 * path resolves against, for ONE settings layer. Measured against the
 * installed `claude` binary (see the methodology note on
 * {@link resolveRulePath}). `homeDir` and `cwd` are the SAME value for every
 * layer in one `mergeClaudeSettingsLayers` call (home-relative and bare
 * forms resolve independently of which settings file a rule came from);
 * only `slashAnchorDir` varies per layer.
 */
export interface RulePathAnchors {
  /**
   * Anchor for a single-leading-slash `/path` rule in THIS layer. Measured
   * to be asymmetric across layers -- NOT uniformly "the directory
   * containing this layer's settings.json":
   *
   * - **user** layer: the directory the user settings.json file itself sits
   *   in (`$HOME/.claude`, or `$CLAUDE_CONFIG_DIR` when overridden).
   * - **project-shared** layer (`.claude/settings.json`): the PROJECT ROOT --
   *   one level ABOVE the `.claude/` folder that physically holds the file,
   *   not `.claude/` itself.
   * - **project-local** layer (`.claude/settings.local.json`): `projectPath`
   *   itself (the SAME `.claude/`-parent rule and the SAME anchor as
   *   project-shared -- both layers are read from `projectPath` directly,
   *   with no git-root resolution involved).
   * - **managed** layer (base file and its `.d/*.json` drop-ins): NOT
   *   measured (would require writing to `/etc/claude-code` on a real
   *   host). Assumed by analogy with the project-shared rule above --
   *   `/etc/claude-code`, the parent of the `managed-settings.d` folder, for
   *   both the base file and every drop-in. Revisit if a future measurement
   *   contradicts this.
   */
  slashAnchorDir: string;
  /** Anchor for `~/path` and bare `~`: the effective OS user's home directory. */
  homeDir: string;
  /** Anchor for a bare `path` (no leading `/`, `//`, or `~`), including a `./path` form: the process's cwd at invocation time. */
  cwd: string;
}

/**
 * Joins an absolute `dir` with a `rest` that may carry a leading `./`
 * (stripped, so `./x` and `x` resolve identically). POSIX-only: this
 * module's resolved paths are consumed by Linux-only infrastructure, and
 * `node:path` is deliberately not imported here (this module is also
 * bundled for the browser client).
 *
 * `dir === '/'` with an empty `rest` is the one case where stripping the
 * trailing slash before re-joining would otherwise produce `''` instead of
 * the root directory itself -- guarded explicitly rather than relying on
 * the general join to happen to produce `/`.
 */
function joinUnderAnchor(dir: string, rest: string): string {
  const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  const trimmed = rest.startsWith('./') ? rest.slice(2) : rest;
  if (trimmed === '') return base === '' ? '/' : base;
  return `${base}/${trimmed}`;
}

/**
 * Resolves one `Read(<path>)` / `Edit(<path>)` rule's path argument to an
 * absolute filesystem path, per the anchor each of the four forms uses.
 *
 * **Methodology.** Measured against the installed `claude`
 * binary (2.1.332) driven as a real subprocess -- never the SDK -- with
 * `ANTHROPIC_BASE_URL` pointed at a local scripted stub (zero billing, no
 * real credential) and `CLAUDE_CONFIG_DIR` / `HOME` pointed at disposable
 * directories. `--setting-sources user|project|local` isolated one layer at
 * a time; a Read-tool call's `permission_decision` (accept/reject) was the
 * observable, always alongside a non-denied control file read in the same
 * run. Measured four times: `CLAUDE_CONFIG_DIR` overridden away from
 * `$HOME`, the real default `$HOME/.claude` location, the project-shared
 * layer, and the project-local layer (`.claude/settings.local.json` via
 * `--setting-sources local`).
 *
 * - `//<abspath>`: the absolute filesystem path itself, literal -- strip
 *   exactly one leading slash. A lone `//` (nothing after it) denies
 *   NOTHING against the real engine; mirrored here by returning `null`
 *   (the rule contributes no entry) rather than resolving to `/`, which
 *   would (incorrectly) deny everything.
 * - `/<path>`: {@link RulePathAnchors.slashAnchorDir} + `<path>`.
 * - `~/<path>` (or bare `~`): {@link RulePathAnchors.homeDir} + `<path>`.
 * - bare `<path>` (including a `./path` form): {@link RulePathAnchors.cwd} +
 *   `<path>`.
 *
 * Not reproduced here: the real engine additionally matches a bare pattern
 * RECURSIVELY at any depth under its cwd anchor (confirmed: a nested
 * `.claude/marker.txt` one level under cwd was ALSO denied by a bare
 * `marker.txt` rule). This resolver returns exactly one literal path, not a
 * recursive glob -- the downstream consumer of `filesystem.denyRead` /
 * `denyWrite` (ASRT) takes literal paths, and recursive-match emulation is
 * out of this module's scope.
 */
function resolveRulePath(rawPath: string, anchors: RulePathAnchors): string | null {
  if (rawPath.startsWith('//')) {
    const absPath = rawPath.slice(1);
    return absPath === '' || absPath === '/' ? null : absPath;
  }
  if (rawPath === '~') return anchors.homeDir;
  if (rawPath.startsWith('~/')) return joinUnderAnchor(anchors.homeDir, rawPath.slice(2));
  if (rawPath.startsWith('/')) return joinUnderAnchor(anchors.slashAnchorDir, rawPath.slice(1));
  return joinUnderAnchor(anchors.cwd, rawPath);
}

/** Resolves `.` and `..` segments and doubled or trailing slashes in an absolute path. */
function normalizeAbsolutePath(absPath: string): string {
  const segments: string[] = [];
  for (const segment of absPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/**
 * Resolves one `sandbox.filesystem.*` entry to a normalized absolute path, or
 * `null` when the entry has no resolvable base. These keys do NOT follow the
 * permission-rule prefixes of {@link resolveRulePath}. From the settings
 * reference, "Sandbox path prefixes":
 *
 * > | `/` | Absolute path from filesystem root | `/tmp/build` stays `/tmp/build` |
 * > | `~/` | Relative to home directory | `~/.kube` becomes `$HOME/.kube` |
 * > | `./` or no prefix | Relative to the project root for project settings,
 * >   or to `~/.claude` for user settings | ... |
 * > The `//path` prefix for absolute paths also works. [...] This syntax
 * > differs from Read and Edit permission rules.
 *
 * The reference does not cover relative paths in project-local settings
 * (treated here as project settings, our choice) or in managed settings (no
 * base). A relative entry whose normalized result leaves its base (`../x`) is
 * accepted: the reference does not forbid it.
 */
function resolveFilesystemPath(entry: string, kind: SettingsLayerKind, anchors: RulePathAnchors): string | null {
  if (entry === '') return null;
  if (entry.startsWith('/')) return normalizeAbsolutePath(entry);
  if (entry === '~' || entry.startsWith('~/')) return normalizeAbsolutePath(`${anchors.homeDir}/${entry.slice(2)}`);
  if (entry.startsWith('~') || kind === 'managed') return null;
  const base = kind === 'user' ? `${anchors.homeDir}/.claude` : anchors.cwd;
  return normalizeAbsolutePath(`${base}/${entry}`);
}

const TRAILING_GLOBSTAR = /\/\*\*$/;

/**
 * Whether a `..` segment follows a segment with glob characters, in the entry as
 * written. The runtime does not enforce a read deny of that shape, and
 * resolving the `..` lexically would turn the pattern into a different literal
 * path. Glob characters that come from the base directory are not involved.
 */
function climbsOutOfGlob(written: string): boolean {
  const segments = written.split('/');
  const firstGlob = segments.findIndex(containsGlobChars);
  return firstGlob !== -1 && segments.indexOf('..', firstGlob + 1) !== -1;
}

/**
 * Whether the runtime cannot enforce this write deny: it does not enforce a
 * glob there, apart from a trailing `/**`. Such a deny is reported as `weaker`
 * and nothing is passed to the runtime for it.
 *
 * The check applies to the entry AS WRITTEN (after stripping a trailing
 * `/**`), not to the resolved path: a bracketed home or project directory must
 * not drop an otherwise plain entry, and an exact-path deny under such a
 * directory is enforced.
 */
function hasUnenforceableWriteGlob(written: string): boolean {
  return containsGlobChars(written.replace(TRAILING_GLOBSTAR, ''));
}

const UNENFORCED_WRITE_GLOB =
  'is not enforced by the OS sandbox: it uses a glob (only an exact path or a trailing /** is enforced)';

const writeGlobFix = (example: string): string =>
  `To have the sandbox enforce it, add an exact path or a trailing /** entry, for example ${example}.`;

/** The path to hand the runtime for a write-side deny: a trailing `/**` becomes the directory itself. */
function toWriteDenyPath(resolved: string): string {
  return resolved.replace(TRAILING_GLOBSTAR, '') || '/';
}

/**
 * Classifies a `Read(<path>)` / `Edit(<path>)` rule's raw path argument into
 * one of the four forms {@link resolveRulePath} resolves, WITHOUT resolving
 * it to an absolute path. Mirrors that function's own branch conditions
 * exactly (same order, same checks) so the two can never silently diverge.
 *
 * Exported for `embedded-agent-sandbox-config.ts`'s managed-layer WARN-log
 * check (`docs/design/embedded-agent-os-sandbox.md`'s "managed-anchor
 * premise" section): a managed-layer rule using the `slash-relative` or
 * `cwd-relative` form rests on an unmeasured assumption about where the
 * managed layer's `slashAnchorDir` / `cwd` anchors actually are.
 */
export function classifyRulePathForm(
  rawPath: string,
): 'literal-abs' | 'home-relative' | 'slash-relative' | 'cwd-relative' {
  if (rawPath.startsWith('//')) return 'literal-abs';
  if (rawPath === '~' || rawPath.startsWith('~/')) return 'home-relative';
  if (rawPath.startsWith('/')) return 'slash-relative';
  return 'cwd-relative';
}

/**
 * Whether a `Read(<path>)` / `Edit(<path>)` rule's raw path argument uses a
 * form that depends on an anchor the caller cannot assume is measured (the
 * `slashAnchorDir` or `cwd` anchor) -- as opposed to a `//abs` (literal
 * absolute) or `~/path` (home-relative) form, neither of which depends on
 * any per-layer anchor at all.
 */
export function isRelativeManagedRuleForm(rawPath: string): boolean {
  const form = classifyRulePathForm(rawPath);
  return form === 'slash-relative' || form === 'cwd-relative';
}

/**
 * `Read(<path>)` / `Edit(<path>)` / `Write(<path>)` rule regexes, exported so a caller (the
 * managed-layer WARN-log check in `embedded-agent-sandbox-config.ts`) can
 * scan raw `permissions.allow`/`deny`/`ask` rule strings for their path
 * argument without duplicating this module's own rule-matching regex.
 */
export const READ_RULE = /^Read\((.+)\)$/;
export const EDIT_RULE = /^Edit\((.+)\)$/;
export const WRITE_RULE = /^Write\((.+)\)$/;
const WEBFETCH_DOMAIN_RULE = /^WebFetch\(domain:(.+)\)$/;
const BASH_RULE = /^Bash\((.+)\)$/;

/** Tools whose deny rules this module translates; a deny for any other tool is out of its reach. */
const MODELED_TOOLS = new Set(['Bash', 'Read', 'Edit', 'Write', 'WebFetch']);
/** Modeled tools whose `ask` entries have no sandbox counterpart. */
const ASK_UNTRANSLATED_TOOLS = new Set(['Read', 'Edit', 'Write', 'WebFetch']);
const toolNameOf = (rule: string): string => rule.split('(')[0].trim();
/** Tools whose permission rules only the OS sandbox applies: not read while it is switched off. */
const SANDBOX_ONLY_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'WebFetch']);

/** An enforced form of a rule for each modeled tool, shown in fixes. */
const RULE_EXAMPLES: Record<string, string> = {
  Bash: 'Bash(rm:*)',
  Read: 'Read(~/private/**)',
  Edit: 'Edit(~/private/**)',
  Write: 'Write(~/private/**)',
  WebFetch: 'WebFetch(domain:example.com)',
};

/** Where a value sits in the parsed file: the key or array index at each level. */
type FilePosition = number[];

const keyPosition = (container: Record<string, unknown>, key: string): number => Object.keys(container).indexOf(key);

function compareFilePositions(a: FilePosition, b: FilePosition): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

type FindingDetails = Pick<SandboxSettingsFinding, 'problem' | 'fix' | 'key' | 'index' | 'entry'> & {
  /** Replaces the effect sentence of the class. */
  effect?: string;
};

type Report = (findingClass: SandboxSettingsFindingClass, position: FilePosition, details: FindingDetails) => void;

/** {@link Report} for one entry whose key, index and position are already known. */
type ReportRule = (
  findingClass: SandboxSettingsFindingClass,
  problem: string,
  fix: string,
  effect?: string,
) => void;

/**
 * Translates one `permissions.allow` / `permissions.deny` / `permissions.ask`
 * rule string into `layer`'s shape, per the translation table:
 *
 * | Rule | Maps to |
 * |---|---|
 * | `deny: ["Read(<path>)"]` | `filesystem.denyRead += <path>` |
 * | `allow: ["Read(<path>)"]` | `filesystem.allowRead += <path>` |
 * | `deny: ["Edit(<path>)"]`, `deny: ["Write(<path>)"]` | `filesystem.denyRead += <path>` AND `filesystem.denyWrite += <path>` (safe-side: docs say Edit deny "blocks access" without specifying read vs write; see {@link toWriteDenyPath} for the write side). Neither when {@link hasUnenforceableWriteGlob} |
 * | `deny: ["Bash"]`, `ask: ["Bash"]` | `bashRules.<kind> += *` (matches every command) |
 * | `allow: ["Edit(<path>)"]` | `filesystem.allowWrite += <path>` |
 * | `deny: ["WebFetch(domain:<d>)"]` | `network.deniedDomains += <d>` (our own policy choice, not a confirmed native behavior) |
 * | `allow: ["WebFetch(domain:<d>)"]` | `network.allowedDomains += <d>` (same caveat) |
 * | `deny: ["Bash(<pattern>)"]` | `bashRules.deny += <pattern>` (raw pattern only, no matching -- see `bashRules`'s doc comment) |
 * | `allow: ["Bash(<pattern>)"]` | `bashRules.allow += <pattern>` |
 * | `ask: ["Bash(<pattern>)"]` | `bashRules.ask += <pattern>` |
 *
 * A `permissions.ask` entry for Read/Edit/Write/WebFetch is not translated in
 * any form (the sandbox has no `ask`-side counterpart for them). Every rule
 * that is not translated is reported.
 */
function applyPermissionRule(
  layer: ParsedSettingsLayer,
  kind: 'allow' | 'deny' | 'ask',
  rule: string,
  anchors: RulePathAnchors,
  report: ReportRule,
): void {
  if (rule === 'Bash' && kind !== 'allow') {
    layer.bashRules[kind].push('*');
    return;
  }
  const bashMatch = BASH_RULE.exec(rule);
  if (bashMatch) {
    layer.bashRules[kind].push(bashMatch[1]);
    return;
  }
  const tool = toolNameOf(rule);
  // The file and web tools have no ask-side counterpart in the sandbox, so an
  // ask for them is not translated, whatever its form.
  if (kind === 'ask' && ASK_UNTRANSLATED_TOOLS.has(tool)) {
    report(
      UNTRANSLATED_ASK_CLASS,
      `the ask rule "${rule}" is ignored: asking for confirmation is not supported for this tool`,
      `Use a deny entry instead, for example "deny": ["${RULE_EXAMPLES[tool]}"].`,
    );
    return;
  }
  const reportNoPath = (): void => {
    report(
      kind === 'deny' ? 'weaker' : 'info',
      `the ${kind} rule "${rule}" names no path and matches nothing`,
      `Write the path after the two slashes, for example ${tool}(//srv/private/**).`,
    );
  };
  const readMatch = READ_RULE.exec(rule);
  if (readMatch) {
    if (kind === 'deny' && climbsOutOfGlob(readMatch[1])) {
      report(
        'blocks',
        `the deny rule "${rule}" has ".." after a glob and cannot be enforced`,
        'Write the path without ".." after the glob, for example Read(//srv/private/**).',
      );
      return;
    }
    const path = resolveRulePath(readMatch[1], anchors);
    if (path === null) reportNoPath();
    else if (kind === 'deny') layer.filesystem.denyRead.push(path);
    else layer.filesystem.allowRead.push(path);
    return;
  }
  const editMatch = EDIT_RULE.exec(rule) ?? (kind === 'deny' ? WRITE_RULE.exec(rule) : null);
  if (editMatch) {
    const path = resolveRulePath(editMatch[1], anchors);
    if (path === null) {
      reportNoPath();
    } else if (kind !== 'deny') {
      layer.filesystem.allowWrite.push(path);
    } else if (hasUnenforceableWriteGlob(editMatch[1])) {
      report('weaker', `the write deny "${rule}" ${UNENFORCED_WRITE_GLOB}`, writeGlobFix(RULE_EXAMPLES[tool]));
    } else {
      layer.filesystem.denyWrite.push(toWriteDenyPath(path));
      layer.filesystem.denyRead.push(path);
    }
    return;
  }
  const webFetchMatch = WEBFETCH_DOMAIN_RULE.exec(rule);
  if (webFetchMatch) {
    const domain = webFetchMatch[1];
    if (kind === 'deny') layer.network.deniedDomains.push(domain);
    else layer.network.allowedDomains.push(domain);
    return;
  }
  if (kind === 'allow') {
    report(
      'info',
      `the allow rule "${rule}" is not used`,
      tool === 'Write'
        ? 'Remove it; to allow writes use Edit(<path>), for example Edit(~/work/**).'
        : 'Remove it, or write an enforced form, for example "Bash(ls:*)".',
    );
  } else if (MODELED_TOOLS.has(tool)) {
    report(
      'blocks',
      `the ${kind} rule "${rule}" is not in a form that can be enforced`,
      `Write it in an enforced form, for example "${RULE_EXAMPLES[tool]}".`,
    );
  } else {
    report(
      UNMODELED_TOOL_CLASS,
      `the ${kind} rule "${rule}" is for a tool agent-console does not restrict`,
      'Keep it for the terminal CLI; to restrict the commands of an embedded agent use a Bash deny, for example "Bash(curl:*)".',
      UNMODELED_TOOL_EFFECT,
    );
  }
}

interface ListItem {
  entry: string;
  index: number;
  position: FilePosition;
}

/**
 * The string elements of the list at `dottedKey`, with their positions. Absent
 * is empty; any other shape than an array of strings is reported, per
 * offending element.
 */
function readStringList(
  container: Record<string, unknown>,
  dottedKey: string,
  findingClass: SandboxSettingsFindingClass,
  position: FilePosition,
  example: string,
  report: Report,
): ListItem[] {
  const name = dottedKey.slice(dottedKey.lastIndexOf('.') + 1);
  const value = container[name];
  if (value === undefined) return [];
  const listPosition = [...position, keyPosition(container, name)];
  const details = {
    key: dottedKey,
    problem: `"${dottedKey}" must be an array of strings`,
    fix: `Write "${name}" as an array of strings, for example "${name}": ["${example}"].`,
  };
  if (!Array.isArray(value)) {
    report(findingClass, listPosition, details);
    return [];
  }
  const items: ListItem[] = [];
  value.forEach((element: unknown, index) => {
    const elementPosition = [...listPosition, index];
    if (typeof element === 'string') items.push({ entry: element, index, position: elementPosition });
    else report(findingClass, elementPosition, { ...details, index });
  });
  return items;
}

interface Container {
  value: Record<string, unknown>;
  position: FilePosition;
}

/**
 * A block that holds restrictions: absent is undefined; anything but a plain
 * object is reported, without looking at what it contains.
 */
function readContainer(parent: Container, dottedKey: string, report: Report): Container | undefined {
  const name = dottedKey.slice(dottedKey.lastIndexOf('.') + 1);
  const value = parent.value[name];
  if (value === undefined) return undefined;
  const position = [...parent.position, keyPosition(parent.value, name)];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    report('blocks', position, {
      key: dottedKey,
      problem: `"${dottedKey}" must be an object`,
      fix: `Write "${name}" as an object, for example "${name}": {}, or remove it.`,
    });
    return undefined;
  }
  return { value: value as Record<string, unknown>, position };
}

function applySandboxBlock(
  layer: ParsedSettingsLayer,
  sandbox: Container,
  kind: SettingsLayerKind,
  anchors: RulePathAnchors,
  report: Report,
): void {
  const { value: s, position } = sandbox;
  if (s.enabled !== undefined) {
    if (typeof s.enabled === 'boolean') {
      layer.sandboxEnabled = s.enabled;
    } else {
      report('blocks', [...position, keyPosition(s, 'enabled')], {
        key: 'sandbox.enabled',
        problem: '"sandbox.enabled" must be a boolean',
        fix: 'Write "enabled": true or "enabled": false.',
      });
    }
  }
  if (typeof s.failIfUnavailable === 'boolean') layer.sandboxFailIfUnavailable = s.failIfUnavailable;
  // Nothing reads the value: every enforcement point fails closed anyway.
  if (s.failIfUnavailable !== undefined && s.failIfUnavailable !== true) {
    report('info', [...position, keyPosition(s, 'failIfUnavailable')], {
      key: 'sandbox.failIfUnavailable',
      problem:
        s.failIfUnavailable === false
          ? '"sandbox.failIfUnavailable" is false'
          : '"sandbox.failIfUnavailable" must be a boolean',
      fix: 'Remove "failIfUnavailable", or write "failIfUnavailable": true.',
    });
  }

  const f = readContainer(sandbox, 'sandbox.filesystem', report);
  if (f !== undefined) {
    for (const key of ['denyRead', 'denyWrite', 'allowRead', 'allowWrite'] as const) {
      const isDeny = key === 'denyRead' || key === 'denyWrite';
      const findingClass = isDeny ? 'blocks' : 'info';
      const dottedKey = `sandbox.filesystem.${key}`;
      for (const item of readStringList(f.value, dottedKey, findingClass, f.position, '~/private', report)) {
        const { entry, index } = item;
        const reportEntry = (problem: string, fix: string): void =>
          report(findingClass, item.position, { key: dottedKey, index, entry, problem, fix });
        if (climbsOutOfGlob(entry)) {
          reportEntry(
            `the "${dottedKey}" entry "${entry}" has ".." after a glob${isDeny ? ' and cannot be enforced' : ''}`,
            'Write the path without ".." after the glob, for example /srv/private/**.',
          );
          continue;
        }
        const resolved = resolveFilesystemPath(entry, kind, anchors);
        if (resolved === null) {
          reportEntry(
            `the "${dottedKey}" entry "${entry}" has no resolvable path`,
            'Write an absolute path or one starting with ~/, for example /srv/private or ~/private.',
          );
        } else if (key !== 'denyWrite') {
          layer.filesystem[key].push(resolved);
        } else if (hasUnenforceableWriteGlob(entry)) {
          report('weaker', item.position, {
            key: dottedKey,
            index,
            entry,
            problem: `the "${dottedKey}" entry "${entry}" ${UNENFORCED_WRITE_GLOB}`,
            fix: writeGlobFix('~/private/**'),
          });
        } else {
          layer.filesystem.denyWrite.push(toWriteDenyPath(resolved));
        }
      }
    }
  }

  const n = readContainer(sandbox, 'sandbox.network', report);
  if (n !== undefined) {
    for (const [key, findingClass] of [['allowedDomains', 'info'], ['deniedDomains', 'blocks']] as const) {
      const dottedKey = `sandbox.network.${key}`;
      const domains = readStringList(n.value, dottedKey, findingClass, n.position, 'example.com', report);
      layer.network[key].push(...domains.map((item) => item.entry));
    }
  }
}

/** What {@link inspectClaudeSettingsLayer} reports about one settings file. */
export interface SettingsLayerInspection {
  /** Every finding of the file, in file order (key order, then array order). */
  findings: SandboxSettingsFinding[];
  /** The translated entries. Not to be applied when a `blocks` finding exists. */
  layer: ParsedSettingsLayer;
  /** The parsed file, or `null` when it is absent, empty or not a JSON object. */
  document: Record<string, unknown> | null;
}

/**
 * Parses one settings layer's raw JSON text into both the `sandbox.*` block
 * and the `permissions.*` arrays, and reports everything in it that is not
 * applied. Never throws and never stops at the first finding.
 *
 * `anchors` is this layer's {@link RulePathAnchors} -- required, since every
 * permission-rule path and `sandbox.filesystem.*` path is resolved to an
 * absolute path at parse time. The caller picks `slashAnchorDir` per layer
 * and `homeDir` / `cwd` (the project root) once per resolution call.
 * `source` names the layer and its file.
 *
 * `osSandbox: false` reads the Bash rules only: the `sandbox` key is not looked
 * at, and string entries naming a {@link SANDBOX_ONLY_TOOLS} tool are skipped
 * without a finding.
 */
export function inspectClaudeSettingsLayer(
  rawJson: string | null,
  anchors: RulePathAnchors,
  source: SettingsLayerSource,
  { osSandbox = true }: { osSandbox?: boolean } = {},
): SettingsLayerInspection {
  const layer = emptyLayer();
  const { kind, filePath } = source;
  const { document, finding } = readDocument(rawJson, source);
  if (document === null) return { findings: finding ? [finding] : [], layer, document };

  const reported: Array<{ position: FilePosition; finding: SandboxSettingsFinding }> = [];
  const report: Report = (findingClass, position, { effect, ...details }) => {
    const base = sandboxSettingsFinding(findingClass, { file: filePath, layer: kind, ...details });
    reported.push({ position, finding: effect === undefined ? base : { ...base, effect } });
  };

  // The order of the calls below is the order of the entries in `layer`; the
  // findings are put into file order afterwards.
  const root: Container = { value: document, position: [] };
  const sandbox = osSandbox ? readContainer(root, 'sandbox', report) : undefined;
  if (sandbox !== undefined) applySandboxBlock(layer, sandbox, kind, anchors, report);

  const permissions = readContainer(root, 'permissions', report);
  if (permissions !== undefined) {
    for (const ruleKind of ['allow', 'deny', 'ask'] as const) {
      const dottedKey = `permissions.${ruleKind}`;
      const rules = readStringList(
        permissions.value,
        dottedKey,
        ruleKind === 'allow' ? 'info' : 'blocks',
        permissions.position,
        'Read(~/private/**)',
        report,
      );
      for (const { entry, index, position } of rules) {
        if (!osSandbox && SANDBOX_ONLY_TOOLS.has(toolNameOf(entry))) continue;
        applyPermissionRule(layer, ruleKind, entry, anchors, (findingClass, problem, fix, effect) =>
          report(findingClass, position, { key: dottedKey, index, entry, problem, fix, effect }),
        );
      }
    }
  }

  const findings = reported
    .sort((a, b) => compareFilePositions(a.position, b.position))
    .map((item) => item.finding);
  return { findings, layer, document };
}

/**
 * {@link inspectClaudeSettingsLayer} for a caller that needs an applicable layer
 * or nothing: throws {@link SandboxSettingsError} when a `blocks` finding exists.
 */
export function parseClaudeSettingsLayer(
  rawJson: string | null,
  anchors: RulePathAnchors,
  source: SettingsLayerSource,
): ParsedSettingsLayer {
  const { findings, layer } = inspectClaudeSettingsLayer(rawJson, anchors, source);
  if (findings.some((finding) => finding.class === 'blocks')) throw new SandboxSettingsError(findings);
  return layer;
}

/**
 * Merges parsed settings layers into a resolved sandbox config.
 *
 * `layers` MUST be passed highest-precedence first (managed, project-local,
 * shared-project, user): for the scalar `enabled` key, the first layer in
 * the array that defines it wins. List keys (`filesystem.*`, `network.*`)
 * are unioned across every layer, deduplicated. `protectedPaths` (the
 * self-widening mitigation -- see the server-side reader's own doc
 * comment) is unioned into the result's `filesystem.denyWrite`
 * unconditionally, regardless of what any layer declares.
 *
 * This module does not adjudicate overlap between `allowRead`/`denyRead` (or
 * the write equivalents) for the same path -- both appear in the final
 * union. ASRT's own deny-over-allow enforcement is downstream of this
 * module and out of scope here.
 */
export function mergeClaudeSettingsLayers(
  layers: ParsedSettingsLayer[],
  protectedPaths: string[],
): EmbeddedAgentSandboxConfig {
  let enabled = false;
  let enabledResolved = false;
  for (const layer of layers) {
    if (!enabledResolved && layer.sandboxEnabled !== undefined) {
      enabled = layer.sandboxEnabled;
      enabledResolved = true;
    }
  }

  const denyRead = new Set<string>();
  const allowRead = new Set<string>();
  const allowWrite = new Set<string>();
  const denyWrite = new Set<string>();
  const allowedDomains = new Set<string>();
  const deniedDomains = new Set<string>();
  const bashDeny = new Set<string>();
  const bashAllow = new Set<string>();
  const bashAsk = new Set<string>();

  for (const layer of layers) {
    for (const value of layer.filesystem.denyRead) denyRead.add(value);
    for (const value of layer.filesystem.allowRead) allowRead.add(value);
    for (const value of layer.filesystem.allowWrite) allowWrite.add(value);
    for (const value of layer.filesystem.denyWrite) denyWrite.add(value);
    for (const value of layer.network.allowedDomains) allowedDomains.add(value);
    for (const value of layer.network.deniedDomains) deniedDomains.add(value);
    for (const value of layer.bashRules.deny) bashDeny.add(value);
    for (const value of layer.bashRules.allow) bashAllow.add(value);
    for (const value of layer.bashRules.ask) bashAsk.add(value);
  }
  for (const value of protectedPaths) denyWrite.add(value);

  return {
    enabled,
    filesystem: {
      denyRead: [...denyRead],
      allowRead: [...allowRead],
      allowWrite: [...allowWrite],
      denyWrite: [...denyWrite],
    },
    network: {
      allowedDomains: [...allowedDomains],
      deniedDomains: [...deniedDomains],
    },
    bashRules: {
      deny: [...bashDeny],
      allow: [...bashAllow],
      ask: [...bashAsk],
    },
  };
}
