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
 * Collapses a leading run of slashes to exactly one.
 *
 * Path-literal gotcha: a real Claude Code rule can be
 * written `Read(//abs/path)` with a double leading slash. The ASRT probe
 * (`docs/design/asrt-task0-probe-findings.md`, the `deny: ["Read(//abs/path)"]`
 * measurement) confirms the DOUBLE-slash form is what was actually tested
 * against a running Claude Code instance and found to deny access -- the
 * single-slash form `Read(/abs/path)` is assumed equivalent by this
 * normalization but is UNTESTED in production. If a future measurement shows
 * the two forms are NOT equivalent (e.g. a single leading slash means
 * "anchored to the settings file's directory" rather than "absolute
 * filesystem path", a common gitignore-style convention), this normalization
 * is wrong and both parse paths need to diverge -- file a follow-up Issue at
 * that point rather than assuming this comment is still accurate.
 */
function normalizeRulePathSlashes(rawPath: string): string {
  return rawPath.replace(/^\/+/, '/');
}

const READ_RULE = /^Read\((.+)\)$/;
const EDIT_RULE = /^Edit\((.+)\)$/;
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
function applyPermissionRule(layer: ParsedSettingsLayer, kind: 'allow' | 'deny' | 'ask', rule: string): void {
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
    const path = normalizeRulePathSlashes(readMatch[1]);
    if (kind === 'deny') layer.filesystem.denyRead.push(path);
    else layer.filesystem.allowRead.push(path);
    return;
  }
  const editMatch = EDIT_RULE.exec(rule);
  if (editMatch) {
    const path = normalizeRulePathSlashes(editMatch[1]);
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

function applyPermissionRules(layer: ParsedSettingsLayer, kind: 'allow' | 'deny' | 'ask', value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry === 'string') applyPermissionRule(layer, kind, entry);
  }
}

/**
 * Tolerant parse of one settings layer's raw JSON text: an unparseable
 * string (or `null`, meaning "the file does not exist") returns an
 * all-empty layer -- the whole-file-skip rule. Parses BOTH the `sandbox.*`
 * block and the `permissions.allow` / `permissions.deny` arrays. An
 * individual malformed entry inside either is skipped, not fatal. Never
 * throws.
 */
export function parseClaudeSettingsLayer(rawJson: string | null): ParsedSettingsLayer {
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
    applyPermissionRules(layer, 'allow', p.allow);
    applyPermissionRules(layer, 'deny', p.deny);
    applyPermissionRules(layer, 'ask', p.ask);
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
