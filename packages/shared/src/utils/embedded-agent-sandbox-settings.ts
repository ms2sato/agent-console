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
 * keys are unioned across every layer, never replaced. A broken
 * (unparseable) settings file is skipped as a whole; an individual invalid
 * entry inside an otherwise-valid file is skipped, the rest of the file
 * still applies.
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
 * `'unresolved'` means the underlying read/merge failed (managed file
 * unreadable for a reason other than absence, elevation mechanism failure,
 * or an ambiguous "exists but cannot be read" result) -- NOT the same as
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

function emptyLayer(): ParsedSettingsLayer {
  return {
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

/** Pushes every STRING entry of `value` (when an array) onto `target`; non-string entries are skipped, not fatal. */
function pushStrings(target: string[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry === 'string') target.push(entry);
  }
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
 * `Read(<path>)` / `Edit(<path>)` rule regexes, exported so a caller (the
 * managed-layer WARN-log check in `embedded-agent-sandbox-config.ts`) can
 * scan raw `permissions.allow`/`deny`/`ask` rule strings for their path
 * argument without duplicating this module's own rule-matching regex.
 */
export const READ_RULE = /^Read\((.+)\)$/;
export const EDIT_RULE = /^Edit\((.+)\)$/;
const WEBFETCH_DOMAIN_RULE = /^WebFetch\(domain:(.+)\)$/;
const BASH_RULE = /^Bash\((.+)\)$/;

/**
 * Translates one `permissions.allow` / `permissions.deny` / `permissions.ask`
 * rule string into `layer`'s shape, per the translation table:
 *
 * | Rule | Maps to |
 * |---|---|
 * | `deny: ["Read(<path>)"]` | `filesystem.denyRead += <path>` |
 * | `allow: ["Read(<path>)"]` | `filesystem.allowRead += <path>` |
 * | `deny: ["Edit(<path>)"]` | `filesystem.denyRead += <path>` AND `filesystem.denyWrite += <path>` (safe-side: docs say Edit deny "blocks access" without specifying read vs write) |
 * | `allow: ["Edit(<path>)"]` | `filesystem.allowWrite += <path>` |
 * | `deny: ["WebFetch(domain:<d>)"]` | `network.deniedDomains += <d>` (our own policy choice, not a confirmed native behavior) |
 * | `allow: ["WebFetch(domain:<d>)"]` | `network.allowedDomains += <d>` (same caveat) |
 * | `deny: ["Bash(<pattern>)"]` | `bashRules.deny += <pattern>` (raw pattern only, no matching -- see `bashRules`'s doc comment) |
 * | `allow: ["Bash(<pattern>)"]` | `bashRules.allow += <pattern>` |
 * | `ask: ["Bash(<pattern>)"]` | `bashRules.ask += <pattern>` |
 *
 * A `permissions.ask` entry that is NOT a `Bash(...)` rule is ignored (no
 * `ask`-side mapping is defined for `Read`/`Edit`/`WebFetch` in this PR).
 * Other rule forms (a bare `WebFetch(...)`, anything unrecognized) are
 * ignored -- deliberately permissive parsing, matching the documented
 * "individual invalid entry is skipped" behavior.
 */
function applyPermissionRule(
  layer: ParsedSettingsLayer,
  kind: 'allow' | 'deny' | 'ask',
  rule: string,
  anchors: RulePathAnchors,
): void {
  const bashMatch = BASH_RULE.exec(rule);
  if (bashMatch) {
    const pattern = bashMatch[1];
    if (kind === 'deny') layer.bashRules.deny.push(pattern);
    else if (kind === 'allow') layer.bashRules.allow.push(pattern);
    else layer.bashRules.ask.push(pattern);
    return;
  }
  // No ask-side mapping is defined for Read/Edit/WebFetch in this PR.
  if (kind === 'ask') return;

  const readMatch = READ_RULE.exec(rule);
  if (readMatch) {
    const path = resolveRulePath(readMatch[1], anchors);
    if (path === null) return;
    if (kind === 'deny') layer.filesystem.denyRead.push(path);
    else layer.filesystem.allowRead.push(path);
    return;
  }
  const editMatch = EDIT_RULE.exec(rule);
  if (editMatch) {
    const path = resolveRulePath(editMatch[1], anchors);
    if (path === null) return;
    if (kind === 'deny') {
      layer.filesystem.denyRead.push(path);
      layer.filesystem.denyWrite.push(path);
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
  // Unrecognized rule form: deliberately ignored, not fatal.
}

function applyPermissionRules(
  layer: ParsedSettingsLayer,
  kind: 'allow' | 'deny' | 'ask',
  value: unknown,
  anchors: RulePathAnchors,
): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry === 'string') applyPermissionRule(layer, kind, entry, anchors);
  }
}

/**
 * Tolerant parse of one settings layer's raw JSON text: an unparseable
 * string (or `null`, meaning "the file does not exist") returns an
 * all-empty layer -- the whole-file-skip rule. Parses BOTH the `sandbox.*`
 * block and the `permissions.allow` / `permissions.deny` arrays. An
 * individual malformed entry inside either is skipped, not fatal. Never
 * throws.
 *
 * `anchors` is this layer's {@link RulePathAnchors} -- required, since every
 * `Read(<path>)` / `Edit(<path>)` permission-rule path is resolved to an
 * absolute path at parse time (see {@link resolveRulePath}'s doc comment for
 * the measured per-form, per-layer resolution rules). The caller picks
 * `slashAnchorDir` per layer and `homeDir` / `cwd` once per resolution call.
 */
export function parseClaudeSettingsLayer(rawJson: string | null, anchors: RulePathAnchors): ParsedSettingsLayer {
  const layer = emptyLayer();
  if (rawJson === null) return layer;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    // Whole-file-skip: an unparseable layer contributes nothing, but
    // sibling layers must still be merged normally by the caller.
    return layer;
  }
  if (typeof parsed !== 'object' || parsed === null) return layer;
  const obj = parsed as Record<string, unknown>;

  const sandbox = obj.sandbox;
  if (typeof sandbox === 'object' && sandbox !== null) {
    const s = sandbox as Record<string, unknown>;
    if (typeof s.enabled === 'boolean') layer.sandboxEnabled = s.enabled;
    if (typeof s.failIfUnavailable === 'boolean') layer.sandboxFailIfUnavailable = s.failIfUnavailable;

    const filesystem = s.filesystem;
    if (typeof filesystem === 'object' && filesystem !== null) {
      const f = filesystem as Record<string, unknown>;
      pushStrings(layer.filesystem.denyRead, f.denyRead);
      pushStrings(layer.filesystem.allowRead, f.allowRead);
      pushStrings(layer.filesystem.allowWrite, f.allowWrite);
      pushStrings(layer.filesystem.denyWrite, f.denyWrite);
    }

    const network = s.network;
    if (typeof network === 'object' && network !== null) {
      const n = network as Record<string, unknown>;
      pushStrings(layer.network.allowedDomains, n.allowedDomains);
      pushStrings(layer.network.deniedDomains, n.deniedDomains);
    }
  }

  const permissions = obj.permissions;
  if (typeof permissions === 'object' && permissions !== null) {
    const p = permissions as Record<string, unknown>;
    applyPermissionRules(layer, 'allow', p.allow, anchors);
    applyPermissionRules(layer, 'deny', p.deny, anchors);
    applyPermissionRules(layer, 'ask', p.ask, anchors);
  }

  return layer;
}

/**
 * Merges parsed settings layers into a resolved sandbox config.
 *
 * `layers` MUST be passed highest-precedence first (managed, project-local,
 * shared-project, user): for the scalar `enabled` key, the first layer in
 * the array that defines it wins. List keys (`filesystem.*`, `network.*`)
 * are unioned across every layer, deduplicated. `extraDenyWritePaths` (the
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
  extraDenyWritePaths: string[],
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
  for (const value of extraDenyWritePaths) denyWrite.add(value);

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
