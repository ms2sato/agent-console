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
 * A restriction that cannot be enforced is never dropped silently: it is
 * either translated or parsing throws {@link SandboxSettingsError}. That
 * covers a file that is not a JSON object (an empty or whitespace-only file
 * is an empty layer), a present `permissions`, `sandbox`,
 * `sandbox.filesystem` or `sandbox.network` that is not an object, a present
 * `sandbox.enabled` that is not a boolean, a deny-side key with the wrong
 * shape, a deny rule for a modeled tool or a Bash ask rule in an unrecognized
 * form, a filesystem deny with no resolvable base, and a write-side deny using a glob
 * the sandbox runtime does not enforce. Allow-side entries that cannot be used
 * are ignored, which only makes the policy narrower.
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
  | { status: 'unresolved'; reason: string };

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

export class SandboxSettingsError extends Error {
  readonly filePath: string;

  constructor(filePath: string, detail: string) {
    super(`Cannot apply the settings in ${filePath}: ${detail}`);
    this.name = 'SandboxSettingsError';
    this.filePath = filePath;
  }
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

/**
 * Parses one settings file's text. `null` (absent), empty and whitespace-only
 * content give `null`. Anything else that is not a JSON object throws; the
 * error names the file and never carries its content.
 */
export function parseSettingsObject(rawJson: string | null, filePath: string): Record<string, unknown> | null {
  if (rawJson === null || rawJson.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    // The parser's own message quotes the content, so it is not passed on.
    throw new SandboxSettingsError(filePath, 'the file is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SandboxSettingsError(filePath, 'the file does not contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * A block that holds restrictions: absent is undefined; anything but a plain
 * object throws, without looking at what it contains.
 */
function readContainer(value: unknown, key: string, filePath: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SandboxSettingsError(filePath, `"${key}" must be an object`);
  }
  return value as Record<string, unknown>;
}

/** A deny-side list: absent is empty; any other shape than an array of strings throws. */
function readDenyList(value: unknown, key: string, filePath: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new SandboxSettingsError(filePath, `"${key}" must be an array of strings`);
  }
  return value;
}

/** An allow-side list: whatever is not a string in an array is ignored. */
function readAllowList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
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
 * The path to hand the sandbox runtime for a write-side deny. The runtime does
 * not enforce a glob in a write deny, so only a trailing `/**` is accepted (it
 * becomes the directory itself).
 *
 * The glob check applies to the entry AS WRITTEN (after stripping a trailing
 * `/**`), not to the resolved path: a bracketed home or project directory must
 * not refuse an otherwise plain entry, and an exact-path deny under such a
 * directory is enforced.
 */
function toWriteDenyPath(written: string, resolved: string, ruleText: string, filePath: string): string {
  if (containsGlobChars(written.replace(TRAILING_GLOBSTAR, ''))) {
    throw new SandboxSettingsError(
      filePath,
      `the write deny "${ruleText}" uses a glob the sandbox cannot enforce (use an exact path or a trailing /**)`,
    );
  }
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

/**
 * Translates one `permissions.allow` / `permissions.deny` / `permissions.ask`
 * rule string into `layer`'s shape, per the translation table:
 *
 * | Rule | Maps to |
 * |---|---|
 * | `deny: ["Read(<path>)"]` | `filesystem.denyRead += <path>` |
 * | `allow: ["Read(<path>)"]` | `filesystem.allowRead += <path>` |
 * | `deny: ["Edit(<path>)"]`, `deny: ["Write(<path>)"]` | `filesystem.denyRead += <path>` AND `filesystem.denyWrite += <path>` (safe-side: docs say Edit deny "blocks access" without specifying read vs write; see {@link toWriteDenyPath} for the write side) |
 * | `deny: ["Bash"]`, `ask: ["Bash"]` | `bashRules.<kind> += *` (matches every command) |
 * | `allow: ["Edit(<path>)"]` | `filesystem.allowWrite += <path>` |
 * | `deny: ["WebFetch(domain:<d>)"]` | `network.deniedDomains += <d>` (our own policy choice, not a confirmed native behavior) |
 * | `allow: ["WebFetch(domain:<d>)"]` | `network.allowedDomains += <d>` (same caveat) |
 * | `deny: ["Bash(<pattern>)"]` | `bashRules.deny += <pattern>` (raw pattern only, no matching -- see `bashRules`'s doc comment) |
 * | `allow: ["Bash(<pattern>)"]` | `bashRules.allow += <pattern>` |
 * | `ask: ["Bash(<pattern>)"]` | `bashRules.ask += <pattern>` |
 *
 * A `permissions.ask` entry for Read/Edit/Write/WebFetch is ignored in any
 * form (the sandbox has no `ask`-side counterpart for them). An unrecognized
 * `deny` entry for a modeled tool, or `ask` entry for Bash, throws.
 * Unrecognized `allow` entries, and entries for other tools, are ignored.
 */
function applyPermissionRule(
  layer: ParsedSettingsLayer,
  kind: 'allow' | 'deny' | 'ask',
  rule: string,
  anchors: RulePathAnchors,
  filePath: string,
): void {
  if (rule === 'Bash' && kind !== 'allow') {
    layer.bashRules[kind].push('*');
    return;
  }
  const bashMatch = BASH_RULE.exec(rule);
  if (bashMatch) {
    const pattern = bashMatch[1];
    if (kind === 'deny') layer.bashRules.deny.push(pattern);
    else if (kind === 'allow') layer.bashRules.allow.push(pattern);
    else layer.bashRules.ask.push(pattern);
    return;
  }
  // The file and web tools have no ask-side counterpart in the sandbox, so an
  // ask for them is not translated, whatever its form.
  if (kind === 'ask' && ASK_UNTRANSLATED_TOOLS.has(toolNameOf(rule))) return;
  const readMatch = READ_RULE.exec(rule);
  if (readMatch) {
    if (kind === 'deny' && climbsOutOfGlob(readMatch[1])) {
      throw new SandboxSettingsError(filePath, `the deny rule "${rule}" has ".." after a glob and cannot be enforced`);
    }
    const path = resolveRulePath(readMatch[1], anchors);
    if (path === null) return;
    if (kind === 'deny') layer.filesystem.denyRead.push(path);
    else layer.filesystem.allowRead.push(path);
    return;
  }
  const editMatch = EDIT_RULE.exec(rule) ?? (kind === 'deny' ? WRITE_RULE.exec(rule) : null);
  if (editMatch) {
    const path = resolveRulePath(editMatch[1], anchors);
    if (path === null) return;
    if (kind === 'deny') {
      layer.filesystem.denyWrite.push(toWriteDenyPath(editMatch[1], path, rule, filePath));
      layer.filesystem.denyRead.push(path);
    } else {
      layer.filesystem.allowWrite.push(path);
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
  if (kind !== 'allow' && MODELED_TOOLS.has(toolNameOf(rule))) {
    throw new SandboxSettingsError(filePath, `the ${kind} rule "${rule}" is not in a form that can be enforced`);
  }
}

function applyPermissionRules(
  layer: ParsedSettingsLayer,
  kind: 'allow' | 'deny' | 'ask',
  value: unknown,
  anchors: RulePathAnchors,
  filePath: string,
): void {
  const rules = kind === 'allow' ? readAllowList(value) : readDenyList(value, `permissions.${kind}`, filePath);
  for (const rule of rules) applyPermissionRule(layer, kind, rule, anchors, filePath);
}

/**
 * Parses one settings layer's raw JSON text into both the `sandbox.*` block
 * and the `permissions.*` arrays. Content that is absent, empty or whitespace
 * only gives an all-empty layer. Throws {@link SandboxSettingsError} for the
 * cases listed in this module's header.
 *
 * `anchors` is this layer's {@link RulePathAnchors} -- required, since every
 * permission-rule path and `sandbox.filesystem.*` path is resolved to an
 * absolute path at parse time. The caller picks `slashAnchorDir` per layer
 * and `homeDir` / `cwd` (the project root) once per resolution call.
 * `source` names the layer and its file.
 */
export function parseClaudeSettingsLayer(
  rawJson: string | null,
  anchors: RulePathAnchors,
  source: SettingsLayerSource,
): ParsedSettingsLayer {
  const layer = emptyLayer();
  const { kind, filePath } = source;
  const obj = parseSettingsObject(rawJson, filePath);
  if (obj === null) return layer;

  const s = readContainer(obj.sandbox, 'sandbox', filePath);
  if (s !== undefined) {
    if (s.enabled !== undefined) {
      if (typeof s.enabled !== 'boolean') {
        throw new SandboxSettingsError(filePath, '"sandbox.enabled" must be a boolean');
      }
      layer.sandboxEnabled = s.enabled;
    }
    if (typeof s.failIfUnavailable === 'boolean') layer.sandboxFailIfUnavailable = s.failIfUnavailable;

    const f = readContainer(s.filesystem, 'sandbox.filesystem', filePath);
    if (f !== undefined) {
      for (const key of ['denyRead', 'denyWrite'] as const) {
        const name = `sandbox.filesystem.${key}`;
        for (const entry of readDenyList(f[key], name, filePath)) {
          if (climbsOutOfGlob(entry)) {
            throw new SandboxSettingsError(filePath, `the "${name}" entry "${entry}" has ".." after a glob and cannot be enforced`);
          }
          const resolved = resolveFilesystemPath(entry, kind, anchors);
          if (resolved === null) {
            throw new SandboxSettingsError(filePath, `the "${name}" entry "${entry}" has no resolvable path`);
          }
          layer.filesystem[key].push(
            key === 'denyWrite' ? toWriteDenyPath(entry, resolved, entry, filePath) : resolved,
          );
        }
      }
      for (const key of ['allowRead', 'allowWrite'] as const) {
        for (const entry of readAllowList(f[key])) {
          if (climbsOutOfGlob(entry)) continue;
          const resolved = resolveFilesystemPath(entry, kind, anchors);
          if (resolved !== null) layer.filesystem[key].push(resolved);
        }
      }
    }

    const n = readContainer(s.network, 'sandbox.network', filePath);
    if (n !== undefined) {
      layer.network.allowedDomains.push(...readAllowList(n.allowedDomains));
      layer.network.deniedDomains.push(
        ...readDenyList(n.deniedDomains, 'sandbox.network.deniedDomains', filePath),
      );
    }
  }

  const p = readContainer(obj.permissions, 'permissions', filePath);
  if (p !== undefined) {
    applyPermissionRules(layer, 'allow', p.allow, anchors, filePath);
    applyPermissionRules(layer, 'deny', p.deny, anchors, filePath);
    applyPermissionRules(layer, 'ask', p.ask, anchors, filePath);
  }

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
