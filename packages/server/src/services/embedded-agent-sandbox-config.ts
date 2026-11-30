/**
 * Server-side reader for the Embedded Agent sandbox policy: reads Claude
 * Code's own `settings.json` hierarchy (managed, project-local, shared
 * project, user), feeds the raw text through the shared pure parse/merge
 * functions, and applies the self-widening mitigation (every settings file
 * this call actually read is added to `filesystem.denyWrite`).
 *
 * Infrastructure only: nothing in this module (or its current callers)
 * acts on the resolved config. No ASRT, no enforcement.
 */
import { promises as fsPromises } from 'node:fs';
import * as path from 'node:path';
import {
  mergeClaudeSettingsLayers,
  parseClaudeSettingsLayer,
  isRelativeManagedRuleForm,
  READ_RULE,
  EDIT_RULE,
  type EmbeddedAgentSandboxConfig,
  type ParsedSettingsLayer,
  type RulePathAnchors,
} from '@agent-console/shared';
import { resolveWorkingTreeRoot } from '../lib/git.js';
import { isErrnoException } from '../lib/type-guards.js';
import { createLogger } from '../lib/logger.js';
import { lookupOsUser, type LookupOsUserFn } from './os-user-lookup.js';
import { runAsUser, shellEscape, shouldElevateForUser } from './privilege-elevation.js';

const logger = createLogger('embedded-agent-sandbox-config');

/** Test seam type for the injected `runAsUser` implementation. */
type RunAsUserFn = typeof runAsUser;
/** Test seam type for the injected `resolveWorkingTreeRoot` implementation. */
type ResolveWorkingTreeRootFn = typeof resolveWorkingTreeRoot;

export const DEFAULT_MANAGED_SETTINGS_PATH = '/etc/claude-code/managed-settings.json';
export const DEFAULT_MANAGED_SETTINGS_DROPIN_DIR = '/etc/claude-code/managed-settings.d';

/**
 * Time box for a single settings-file read (direct or elevated). Settings
 * files are tiny; this only bounds a hung elevation/shell call, not normal
 * read latency.
 */
const SETTINGS_READ_TIMEOUT_MS = 10_000;

export interface ResolveEmbeddedAgentSandboxConfigOpts {
  username: string;
  projectPath: string;
  /** Override points for tests/smokes; default to the real host paths. */
  managedSettingsPath?: string;
  managedSettingsDropInDir?: string;
  /** Test seam: injected `runAsUser`. Defaults to the real implementation. */
  runAsUserImpl?: RunAsUserFn;
  /** Test seam: injected OS-user lookup (home directory resolution). Defaults to the real implementation. */
  lookupOsUserFn?: LookupOsUserFn;
  /**
   * Test seam: injected `resolveWorkingTreeRoot` (the git-root resolution
   * for the project-local layer). Defaults to the real implementation.
   * Letting a unit test fake "this projectPath's repo root is a different
   * directory" keeps the git-root-distinct-from-projectPath LOGIC testable
   * under memfs, without spawning a real `git` subprocess against a real
   * directory tree -- the real `git rev-parse --show-toplevel` behavior is
   * covered by `scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts`
   * instead (`.claude/rules/os-environment-coupling.md` Discipline 1: unit
   * tests assert shape, the smoke proves the real OS behavior).
   */
  resolveWorkingTreeRootFn?: ResolveWorkingTreeRootFn;
}

/** Reads `absPath` directly via `fs`. ENOENT -> `null` (genuinely absent); any other error (EACCES, etc.) -> throws. */
async function readFileDirectOrNull(absPath: string): Promise<string | null> {
  try {
    return await fsPromises.readFile(absPath, 'utf-8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Reads one absolute file path, as `username`, for the settings reader.
 *
 * Not reused from `lib/git.ts`'s `readWorkingTreeFile` /
 * `buildWorkingTreeReadCommand`: those operate on a path relative to a
 * `cwd` (joining `cwd` + `relPath`, and reporting `cwdFailed` via the
 * elevated `cd` guard) -- a settings file is read by ABSOLUTE path with no
 * `cwd` concept at all, so a small dedicated helper here is clearer than
 * retrofitting the git-specific one to skip its cwd guard. The elevated
 * branch is modeled on `buildWorkingTreeReadCommand`'s shape -- a single
 * fixed-line `cat --` command, no multi-line shell, no unescaped
 * `$`-interpolation (`.claude/rules/elevation-helpers.md`) -- and the
 * ENOENT-vs-other-failure signal is the same kind `readWorkingTreeFile`
 * uses, anchored to GNU cat's exact message shape (`cat: <path>: No such
 * file or directory`) rather than a bare substring match, so a path whose
 * own pathname happens to contain that phrase cannot misclassify a genuine
 * permission failure as absent: a non-zero exit whose stderr ends with
 * `: No such file or directory` is "genuinely absent"; any other non-zero
 * exit, or a timeout, is "exists but unreadable, or the elevation
 * mechanism itself failed" and throws.
 *
 * @throws on any failure other than the file genuinely not existing.
 */
async function readAbsoluteFileAsUser(
  absPath: string,
  username: string,
  runAsUserImpl: RunAsUserFn,
): Promise<string | null> {
  if (!shouldElevateForUser(username)) {
    return readFileDirectOrNull(absPath);
  }

  const command = `cat -- ${shellEscape(absPath)}`;
  const result = await runAsUserImpl({ username, command, timeoutMs: SETTINGS_READ_TIMEOUT_MS });
  if (result.timedOut) {
    throw new Error(`read ${absPath} timed out after ${SETTINGS_READ_TIMEOUT_MS}ms`);
  }
  if (result.exitCode !== 0) {
    // Anchored to the END of the line (GNU cat's exact shape: `cat: <path>:
    // No such file or directory`), not a bare substring match -- a path
    // whose own pathname happens to contain "No such file" would otherwise
    // make a genuine permission error on that path misclassify as absent.
    if (/: No such file or directory\s*$/.test(result.stderr)) return null;
    throw new Error(`read ${absPath} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  return result.stdout;
}

/**
 * One managed-layer rule, from either the base file or a `.d/*.json`
 * drop-in, whose `Read(<path>)` / `Edit(<path>)` path argument uses a
 * relative form (`slash-relative` or `cwd-relative`) -- i.e. rests on the
 * UNMEASURED managed-anchor assumption documented in
 * `docs/design/embedded-agent-os-sandbox.md`'s "The managed-anchor premise
 * and the WARN-log behavior" section.
 */
interface RelativeManagedRuleHit {
  file: string;
  rule: string;
}

/**
 * Scans ONE managed-tier file's raw JSON text for `permissions.allow` /
 * `permissions.deny` / `permissions.ask` entries that are `Read(<path>)` /
 * `Edit(<path>)` rules whose path argument is relative-form. `rawJson` of
 * `null` (file absent) or unparseable JSON yields no hits -- this is a
 * detection pass only, never a second source of truth for the actual
 * parse/merge (`parseClaudeSettingsLayer` already tolerates both
 * identically and is unaffected by this scan).
 */
function collectRelativeManagedRules(rawJson: string | null, file: string): RelativeManagedRuleHit[] {
  if (rawJson === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const permissions = (parsed as Record<string, unknown>).permissions;
  if (typeof permissions !== 'object' || permissions === null) return [];

  const hits: RelativeManagedRuleHit[] = [];
  for (const kind of ['allow', 'deny', 'ask'] as const) {
    const entries = (permissions as Record<string, unknown>)[kind];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const readMatch = READ_RULE.exec(entry);
      const editMatch = EDIT_RULE.exec(entry);
      const pathArg = readMatch?.[1] ?? editMatch?.[1];
      if (pathArg !== undefined && isRelativeManagedRuleForm(pathArg)) {
        hits.push({ file, rule: entry });
      }
    }
  }
  return hits;
}

/**
 * Emits exactly ONE `logger.warn` (never one per rule, never one per file)
 * when `hits` is non-empty -- see the design doc's "Why this is 'once per
 * resolution' and not 'once per rule'" rationale.
 */
function warnOnRelativeManagedRules(hits: RelativeManagedRuleHit[]): void {
  if (hits.length === 0) return;
  logger.warn(
    {
      files: [...new Set(hits.map((hit) => hit.file))],
      rules: hits.map((hit) => `${hit.file}: ${hit.rule}`),
    },
    "Managed-layer settings use a relative-form Read/Edit permission rule path; the managed layer's slash-anchor directory is an unmeasured assumption (see docs/design/asrt-task0-probe-findings.md and docs/design/embedded-agent-os-sandbox.md)",
  );
}

/** Lists `.json` entries of `dir`, sorted alphabetically. ENOENT -> no drop-ins; any other error -> throws. Never elevated: the drop-in dir is host-global, same as the managed base file. */
async function listManagedDropIns(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fsPromises.readdir(dir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((name) => name.endsWith('.json')).sort((a, b) => a.localeCompare(b));
}

/** Resolves `username`'s home directory via `lookupOsUser` (or the injected test seam). Throws when the OS user cannot be resolved -- an ambiguous "ought to exist but doesn't resolve" case, fail-closed per this module's own contract. */
async function resolveHomeDir(username: string, lookupOsUserFn: LookupOsUserFn): Promise<string> {
  const info = await lookupOsUserFn(username);
  if (info === null) {
    throw new Error(`Could not resolve home directory for OS user '${username}'`);
  }
  return info.homeDir;
}

/**
 * Resolves the Embedded Agent sandbox policy for one worker activation.
 *
 * Reads four layers (highest precedence first): managed (+ its `.d/*.json`
 * drop-ins), project-local (`.claude/settings.local.json`, resolved from the
 * git repository ROOT -- see below), shared project (`.claude/settings.json`,
 * resolved from `projectPath` directly), and user (`~/.claude/settings.json`
 * of `username`'s home directory). Calls the shared module's
 * `parseClaudeSettingsLayer` + `mergeClaudeSettingsLayers`, and THROWS on any
 * fail-closed condition below -- the caller is responsible for catching this
 * and degrading gracefully (see `EmbeddedAgentWorkerService.activate`'s
 * try/catch). Never swallows an error itself.
 *
 * - **Managed layer**: read directly via `fs`, never elevated (host-global,
 *   not user-specific -- same process identity as the server). ENOENT ->
 *   absent, continue. Any other read error (EACCES, etc.) -> throws. The
 *   drop-in directory's `.json` entries are merged in after the base file,
 *   sorted alphabetically; this module treats the WHOLE managed tier (base
 *   + drop-ins) with the same "first layer that defines a scalar wins" rule
 *   used across all four named layers -- i.e. the base file's own scalars
 *   win over a drop-in's, and an earlier-alphabetical drop-in wins over a
 *   later one. Claude Code's own drop-in precedence direction for scalars
 *   is NOT independently confirmed by this PR's research; if a future
 *   measurement shows drop-ins are meant to OVERRIDE the base (a `.d`-style
 *   cascade, last-applied-wins), this ordering choice needs revisiting.
 * - **User / project / project-local layers**: elevate via
 *   `shouldElevateForUser(username)` -- non-elevated reads go straight
 *   through `fs`; elevated reads go through the same single-fixed-line
 *   `cat --` pattern `lib/git.ts`'s `readWorkingTreeFile` uses (see
 *   `readAbsoluteFileAsUser`'s doc comment for why it isn't literally the
 *   same function).
 * - **Project-local git-root nuance**: `.claude/settings.local.json` is
 *   resolved from the git repository ROOT of `projectPath` (via the new
 *   `resolveWorkingTreeRoot`, `git rev-parse --show-toplevel`) -- which for
 *   a quick session rooted below a repository's top level can differ from
 *   `projectPath` itself. When `projectPath` is not inside a git working
 *   tree at all (a quick session with no git repo), this falls back to
 *   `projectPath` unchanged. The shared project `.claude/settings.json` is
 *   always resolved from `projectPath` directly, per the Issue's spec.
 *
 * **Self-widening mitigation (owner-accepted 2026-11-30)**: after merging,
 * the absolute path of every settings file this call ACTUALLY SUCCEEDED in
 * reading (managed base, each drop-in, project-local, project-shared, user
 * -- whichever existed) is unconditionally added to `filesystem.denyWrite`.
 * This replicates Claude Code's own "Protected paths" sandbox feature for
 * the gateway (PR C) / `openai-api` (PR E) paths, which do not go through
 * Claude Code's native sandbox and so get no such protection for free. Two
 * scope gaps, both open items for later PRs: (1) narrower than the native
 * feature, which covers "most of `~/.claude`'s contents" plus
 * `~/.claude.json` / `.credentials.json`, not just the files actually read
 * here; (2) does not reach the in-process Write/Edit tool at all -- ASRT's
 * `filesystem.denyWrite` confines subprocess (Bash-shaped) execution only.
 * An embedded agent can still edit its own user/project/project-local
 * settings files via its own in-process tool calls, which is an
 * owner-accepted limitation for this initial cut (policies that must hold
 * regardless of agent behavior belong in the `managed` layer).
 */
export async function resolveEmbeddedAgentSandboxConfig(
  opts: ResolveEmbeddedAgentSandboxConfigOpts,
): Promise<EmbeddedAgentSandboxConfig> {
  const {
    username,
    projectPath,
    managedSettingsPath = DEFAULT_MANAGED_SETTINGS_PATH,
    managedSettingsDropInDir = DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
    runAsUserImpl = runAsUser,
    lookupOsUserFn = lookupOsUser,
    resolveWorkingTreeRootFn = resolveWorkingTreeRoot,
  } = opts;

  const readPaths: string[] = [];
  const layers: ParsedSettingsLayer[] = [];

  // Project-local settings are read from the git repository ROOT, not
  // necessarily projectPath itself (see this function's doc comment).
  const requestUserForGit = shouldElevateForUser(username) ? username : null;
  const gitRoot = (await resolveWorkingTreeRootFn(projectPath, requestUserForGit)) ?? projectPath;
  const homeDir = await resolveHomeDir(username, lookupOsUserFn);

  // `homeDir` (the `~/path` anchor) and `cwd` (the bare-`path` anchor) are
  // the SAME value for every layer below -- only `slashAnchorDir` (the
  // `/path` anchor) varies per layer. See `RulePathAnchors`'s doc comment
  // for what each layer's `slashAnchorDir` is measured (or, for the managed
  // layer, assumed by analogy) to be.
  const anchorsFor = (slashAnchorDir: string): RulePathAnchors => ({ slashAnchorDir, homeDir, cwd: projectPath });

  // Managed layer: host-global, read directly via fs, never elevated.
  // `slashAnchorDir` is NOT measured for this layer (would require writing
  // to /etc/claude-code on a real host) -- assumed, by analogy with the
  // project-shared layer's measured rule, to be the directory that is the
  // PARENT of whichever special subfolder the file sits in: the managed
  // base file's own directory, and the parent of `managed-settings.d` for
  // every drop-in. Both resolve to the same directory in practice.
  const relativeManagedRuleHits: RelativeManagedRuleHit[] = [];

  const managedRaw = await readFileDirectOrNull(managedSettingsPath);
  if (managedRaw !== null) readPaths.push(managedSettingsPath);
  layers.push(parseClaudeSettingsLayer(managedRaw, anchorsFor(path.dirname(managedSettingsPath))));
  relativeManagedRuleHits.push(...collectRelativeManagedRules(managedRaw, managedSettingsPath));

  const dropInAnchors = anchorsFor(path.dirname(managedSettingsDropInDir));
  const dropInNames = await listManagedDropIns(managedSettingsDropInDir);
  for (const name of dropInNames) {
    const dropInPath = path.join(managedSettingsDropInDir, name);
    const raw = await readFileDirectOrNull(dropInPath);
    if (raw !== null) readPaths.push(dropInPath);
    layers.push(parseClaudeSettingsLayer(raw, dropInAnchors));
    relativeManagedRuleHits.push(...collectRelativeManagedRules(raw, dropInPath));
  }

  const projectLocalPath = path.join(gitRoot, '.claude', 'settings.local.json');
  const projectSharedPath = path.join(projectPath, '.claude', 'settings.json');
  const userSettingsPath = path.join(homeDir, '.claude', 'settings.json');

  // Measured: a project-shaped layer's `/path` anchor is the
  // PARENT of its `.claude/` folder (`gitRoot` / `projectPath`), not the
  // `.claude/` folder itself; the user layer's anchor IS the folder the
  // settings file itself sits in (`path.dirname(userSettingsPath)`, i.e.
  // `homeDir + '/.claude'`) -- the two layers are NOT symmetric.
  const pathsAndAnchors: Array<[absPath: string, anchors: RulePathAnchors]> = [
    [projectLocalPath, anchorsFor(gitRoot)],
    [projectSharedPath, anchorsFor(projectPath)],
    [userSettingsPath, anchorsFor(path.dirname(userSettingsPath))],
  ];
  for (const [absPath, anchors] of pathsAndAnchors) {
    const raw = await readAbsoluteFileAsUser(absPath, username, runAsUserImpl);
    if (raw !== null) readPaths.push(absPath);
    layers.push(parseClaudeSettingsLayer(raw, anchors));
  }

  warnOnRelativeManagedRules(relativeManagedRuleHits);

  // `layers` is already highest-precedence first: managed tier (base, then
  // drop-ins), project-local, project-shared, user.
  return mergeClaudeSettingsLayers(layers, readPaths);
}
