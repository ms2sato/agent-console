/**
 * Server-side reader for the Embedded Agent sandbox policy: reads Claude
 * Code's own `settings.json` hierarchy (managed, project-local, shared
 * project, user), feeds the raw text through the shared pure parse/merge
 * functions, and applies the self-widening mitigation (every candidate
 * settings path is added to `filesystem.denyWrite`).
 *
 * Infrastructure only: nothing in this module (or its current callers)
 * acts on the resolved config. No ASRT, no enforcement.
 */
import { promises as fsPromises } from 'node:fs';
import * as path from 'node:path';
import {
  mergeClaudeSettingsLayers,
  inspectClaudeSettingsLayer,
  sandboxSettingsFinding,
  SandboxSettingsError,
  isRelativeManagedRuleForm,
  READ_RULE,
  EDIT_RULE,
  WRITE_RULE,
  type EmbeddedAgentSandboxConfig,
  type ParsedSettingsLayer,
  type RulePathAnchors,
  type SandboxSettingsFinding,
  type SettingsLayerSource,
} from '@agent-console/shared';
import { isErrnoException } from '../lib/type-guards.js';
import { createLogger } from '../lib/logger.js';
import { serverConfig } from '../lib/server-config.js';
import { lookupOsUser, type LookupOsUserFn } from './os-user-lookup.js';
import { runAsUser, shellEscape, shouldElevateForUser } from './privilege-elevation.js';

const logger = createLogger('embedded-agent-sandbox-config');

/** Test seam type for the injected `runAsUser` implementation. */
type RunAsUserFn = typeof runAsUser;

export const DEFAULT_MANAGED_SETTINGS_PATH = '/etc/claude-code/managed-settings.json';
export const DEFAULT_MANAGED_SETTINGS_DROPIN_DIR = '/etc/claude-code/managed-settings.d';

/**
 * Time box for one whole collection: every layer, the drop-in listing and the
 * home-directory lookup run concurrently inside it. Also handed to each
 * elevated read, so that its process is killed. Settings files are tiny; this
 * only bounds a hung elevation/shell call or file system, not normal read
 * latency.
 */
export const SETTINGS_READ_TIMEOUT_MS = 10_000;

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
  /** Test seam: the collection's deadline timer. Defaults to `setTimeout`. */
  startDeadlineFn?: StartDeadlineFn;
  /** `false` reads the Bash rules only. Defaults to `AGENT_CONSOLE_OS_SANDBOX`. */
  osSandbox?: boolean;
  /** The session the check is for; only used to label log records. */
  sessionId?: string | null;
  /** Hears the whole inspection, before a config is returned or a refusal thrown. */
  onInspection?: (inspection: EmbeddedAgentSandboxInspection) => void;
}

/**
 * {@link inspectEmbeddedAgentSandboxConfig}'s options. Without a `projectPath`
 * only the managed and user layers are read, and no config is returned: a
 * config without the project layers would be a wrong one.
 */
export type InspectEmbeddedAgentSandboxConfigOpts = Omit<
  ResolveEmbeddedAgentSandboxConfigOpts,
  'projectPath' | 'onInspection'
> & { projectPath?: string };

/** A timer for one collection: `expired` resolves once `ms` has passed; `cancel` releases it. */
export type StartDeadlineFn = (ms: number) => { expired: Promise<void>; cancel: () => void };

const startTimerDeadline: StartDeadlineFn = (ms) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { expired, cancel: () => clearTimeout(timer) };
};

export interface EmbeddedAgentSandboxInspection {
  /** Every finding of every layer: layers by precedence, file order inside one file. */
  findings: SandboxSettingsFinding[];
  /** `null` when a `blocks` finding exists, and when no project was looked at. */
  config: EmbeddedAgentSandboxConfig | null;
  /** Every settings file path that was looked at, present or not. */
  checkedFiles: string[];
  managedSettingsDropInDir: string;
  /**
   * What the files say about `sandbox.enabled` (the highest-precedence boolean;
   * `false` without one), whether or not the OS sandbox is switched on.
   */
  sandboxEnabledBySettings: boolean;
}

class SettingsReadTimeoutError extends Error {}

/** The OS account did not resolve to a home directory. */
class AccountUnusableError extends Error {}

/**
 * What a finding may say about a failed read. What the failure itself reported
 * (stderr of an elevated read included) goes to the log only.
 */
type ReadFailureKind =
  | 'timed out'
  | 'permission denied'
  | 'not found'
  | 'not a directory'
  | 'the account could not be used'
  | 'other';

function readFailureKind(error: unknown): ReadFailureKind {
  if (error instanceof SettingsReadTimeoutError) return 'timed out';
  if (error instanceof AccountUnusableError) return 'the account could not be used';
  if (!isErrnoException(error)) return 'other';
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'permission denied';
  if (error.code === 'ENOENT') return 'not found';
  if (error.code === 'ENOTDIR') return 'not a directory';
  return 'other';
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
type Bounded = <T>(what: string, operation: () => Promise<T>) => Promise<Outcome<T>>;

/** Runs each operation against the one deadline. Never rejects, and returns even if the operation never settles. */
function boundedBy(expired: Promise<void>): Bounded {
  return <T>(what: string, operation: () => Promise<T>): Promise<Outcome<T>> =>
    Promise.race([
      operation().then(
        (value): Outcome<T> => ({ ok: true, value }),
        (error: unknown): Outcome<T> => ({ ok: false, error }),
      ),
      expired.then((): Outcome<T> => ({
        ok: false,
        error: new SettingsReadTimeoutError(`${what} timed out after ${SETTINGS_READ_TIMEOUT_MS}ms`),
      })),
    ]);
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
    throw new SettingsReadTimeoutError(`read ${absPath} timed out after ${SETTINGS_READ_TIMEOUT_MS}ms`);
  }
  if (result.exitCode !== 0) {
    // Anchored to the END of the line (GNU cat's exact shape: `cat: <path>:
    // No such file or directory`), not a bare substring match -- a path
    // whose own pathname happens to contain "No such file" would otherwise
    // make a genuine permission error on that path misclassify as absent.
    if (/: No such file or directory\s*$/.test(result.stderr)) return null;
    const failure = new Error(`read ${absPath} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    // The same end-anchored shape of GNU cat's message.
    if (/: Permission denied\s*$/.test(result.stderr)) Object.assign(failure, { code: 'EACCES' });
    throw failure;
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
 * Scans ONE managed-tier file's parsed content for `permissions.allow` /
 * `permissions.deny` / `permissions.ask` entries that are `Read(<path>)` /
 * `Edit(<path>)` / `Write(<path>)` rules whose path argument is relative-form.
 * This is a detection pass only, never a second source of truth for the
 * actual parse/merge. A file with no parsed content (absent or broken) has
 * no rules to report.
 */
function collectRelativeManagedRules(parsed: Record<string, unknown> | null, file: string): RelativeManagedRuleHit[] {
  if (parsed === null) return [];
  const permissions = parsed.permissions;
  if (typeof permissions !== 'object' || permissions === null) return [];

  const hits: RelativeManagedRuleHit[] = [];
  for (const kind of ['allow', 'deny', 'ask'] as const) {
    const entries = (permissions as Record<string, unknown>)[kind];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const readMatch = READ_RULE.exec(entry);
      const editMatch = EDIT_RULE.exec(entry) ?? WRITE_RULE.exec(entry);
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
    throw new AccountUnusableError(`Could not resolve home directory for OS user '${username}'`);
  }
  return info.homeDir;
}

function listingFailureFix(dir: string, failure: ReadFailureKind): string {
  if (failure === 'not a directory') return `Replace ${dir} with a directory: move or delete what is there now.`;
  if (failure === 'permission denied') {
    return `Make ${dir} a directory the server can list, for example: chmod 755 ${dir}`;
  }
  if (failure === 'timed out') return `Find out why listing ${dir} hangs, then try again.`;
  return `See the server log for why listing ${dir} failed, then try again.`;
}

function readFailureFinding({ kind, filePath }: SettingsLayerSource, error: unknown): SandboxSettingsFinding {
  const where = { file: filePath, layer: kind };
  const failure = readFailureKind(error);
  const problem = `the file cannot be read: ${failure}`;
  if (failure === 'timed out') {
    return sandboxSettingsFinding('blocks', {
      ...where,
      problem,
      fix: `Find out why reading ${filePath} hangs (for example an unavailable network home directory), then try again.`,
    });
  }
  const mode = kind === 'managed' ? '644' : 'u+r';
  return sandboxSettingsFinding('blocks', {
    ...where,
    problem,
    fix:
      failure === 'other' || failure === 'not a directory'
        ? `See the server log for why reading ${filePath} failed, then try again.`
        : `Make ${filePath} a readable file, for example: chmod ${mode} ${filePath}`,
  });
}

/**
 * Reads every settings layer of one OS user and project and reports everything
 * in them that is not applied. A layer that cannot be read is a `blocks`
 * finding and the other layers are still looked at. Never throws for anything
 * about the settings.
 *
 * The layers are read concurrently (each read is its own process or `fs`
 * call) inside ONE {@link SETTINGS_READ_TIMEOUT_MS}; a read still pending then
 * is a `blocks` finding for its file. The findings are ordered by layer
 * precedence and file position, whichever read finishes first.
 *
 * Reads four layers (highest precedence first): managed (+ its `.d/*.json`
 * drop-ins), project-local (`.claude/settings.local.json`, resolved from
 * `projectPath` directly -- see below), shared project (`.claude/settings.json`,
 * also resolved from `projectPath` directly), and user (`~/.claude/settings.json`
 * of `username`'s home directory). Calls the shared module's
 * `inspectClaudeSettingsLayer` + `mergeClaudeSettingsLayers`.
 *
 * - **Unusable content** (not a JSON object, or a restriction that cannot be
 *   enforced): a `blocks` finding; see `inspectClaudeSettingsLayer`.
 * - **Managed layer**: read directly via `fs`, never elevated (host-global,
 *   not user-specific -- same process identity as the server). ENOENT ->
 *   absent, continue. Any other read error (EACCES, etc.) -> `blocks`. The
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
 * - **Project-local layer, resolved from `projectPath` (the session cwd),
 *   not the git root.** Measured against the installed Claude Code CLI: with
 *   `settingSources: ['local']`, the CLI reads `.claude/settings.local.json`
 *   from its OWN cwd and does not walk up to the git repository root -- the
 *   same is true of `settingSources: ['project']` for the shared project
 *   layer (already matching this resolver). The two sources diverge only
 *   when `projectPath` (a quick session's cwd) sits below the git root;
 *   this resolver reads both the project-local and the shared project layer
 *   from `projectPath` directly, with no git-root resolution at all (no
 *   `git` subprocess is spawned for this).
 *
 * **Self-widening mitigation (owner-accepted 2026-11-30)**: after merging,
 * every CANDIDATE settings path is unconditionally added to
 * `filesystem.denyWrite`: the managed base file, the managed drop-in
 * directory, project-local, project-shared and user -- whether or not it
 * exists, because creating one changes the effective settings. ASRT blocks
 * creating a listed path that does not exist, so `.claude/` itself needs no
 * entry. Every listed drop-in file is added as well: a drop-in may be a
 * symlink, and denying its directory alone leaves the link's target
 * writable. This replicates Claude Code's own "Protected paths" sandbox feature
 * for the gateway (PR C) / `openai-api` (PR E) paths, which do not go through
 * Claude Code's native sandbox and so get no such protection for free. Two
 * scope gaps, both open items for later PRs: (1) narrower than the native
 * feature, which covers "most of `~/.claude`'s contents" plus
 * `~/.claude.json` / `.credentials.json`, not just the settings files;
 * (2) does not reach the in-process Write/Edit tool at all -- ASRT's
 * `filesystem.denyWrite` confines subprocess (Bash-shaped) execution only.
 * An embedded agent can still edit its own user/project/project-local
 * settings files via its own in-process tool calls, which is an
 * owner-accepted limitation for this initial cut (policies that must hold
 * regardless of agent behavior belong in the `managed` layer).
 */
export async function inspectEmbeddedAgentSandboxConfig(
  opts: InspectEmbeddedAgentSandboxConfigOpts,
): Promise<EmbeddedAgentSandboxInspection> {
  const {
    username,
    projectPath,
    managedSettingsPath = DEFAULT_MANAGED_SETTINGS_PATH,
    managedSettingsDropInDir = DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
    runAsUserImpl = runAsUser,
    lookupOsUserFn = lookupOsUser,
    startDeadlineFn = startTimerDeadline,
    sessionId,
    osSandbox = serverConfig.AGENT_CONSOLE_OS_SANDBOX === 'on',
  } = opts;

  const logFailure = (filePath: string, error: unknown): void => {
    logger.warn({ path: filePath, sessionId, err: error }, 'Failed to read sandbox settings');
  };

  const deadline = startDeadlineFn(SETTINGS_READ_TIMEOUT_MS);
  const bounded = boundedBy(deadline.expired);

  const readBounded = (filePath: string, read: (filePath: string) => Promise<string | null>) =>
    bounded(`read ${filePath}`, () => read(filePath));
  const readAsUser = (filePath: string) => readAbsoluteFileAsUser(filePath, username, runAsUserImpl);

  const project =
    projectPath === undefined
      ? null
      : {
          root: projectPath,
          localPath: path.join(projectPath, '.claude', 'settings.local.json'),
          sharedPath: path.join(projectPath, '.claude', 'settings.json'),
        };

  // Every read starts here; nothing is parsed until all have settled.
  const [managedBase, dropIns, projectLocal, projectShared, user] = await Promise.all([
    readBounded(managedSettingsPath, readFileDirectOrNull),
    (async () => {
      const listing = await bounded(`listing ${managedSettingsDropInDir}`, () =>
        listManagedDropIns(managedSettingsDropInDir),
      );
      const paths = listing.ok ? listing.value.map((name) => path.join(managedSettingsDropInDir, name)) : [];
      const reads = await Promise.all(paths.map((filePath) => readBounded(filePath, readFileDirectOrNull)));
      return { listing, paths, reads };
    })(),
    project && readBounded(project.localPath, readAsUser),
    project && readBounded(project.sharedPath, readAsUser),
    (async () => {
      const home = await bounded(`home directory lookup for OS user '${username}'`, () =>
        resolveHomeDir(username, lookupOsUserFn),
      );
      if (!home.ok) return { homeDir: null, homeError: home.error };
      const filePath = path.join(home.value, '.claude', 'settings.json');
      return { homeDir: home.value, filePath, read: await readBounded(filePath, readAsUser) };
    })(),
  ]).finally(() => deadline.cancel());

  const findings: SandboxSettingsFinding[] = [];
  const layers: ParsedSettingsLayer[] = [];
  const checkedFiles: string[] = [];
  let declaredEnabled: boolean | undefined;

  // `homeDir` (the `~/path` anchor) and `cwd` (the bare-`path` anchor) are
  // the SAME value for every layer below -- only `slashAnchorDir` (the
  // `/path` anchor) varies per layer. See `RulePathAnchors`'s doc comment
  // for what each layer's `slashAnchorDir` is measured (or, for the managed
  // layer, assumed by analogy) to be. Without a home directory no config is
  // returned, and no finding depends on its value.
  const anchorsFor = (slashAnchorDir: string): RulePathAnchors => ({
    slashAnchorDir,
    homeDir: user.homeDir ?? '',
    cwd: project?.root ?? user.homeDir ?? '',
  });

  /** Returns the file's parsed content, or `null`. */
  const inspectFile = (
    source: SettingsLayerSource,
    anchors: RulePathAnchors,
    read: Outcome<string | null>,
  ): Record<string, unknown> | null => {
    checkedFiles.push(source.filePath);
    if (!read.ok) {
      logFailure(source.filePath, read.error);
      findings.push(readFailureFinding(source, read.error));
      return null;
    }
    const inspection = inspectClaudeSettingsLayer(read.value, anchors, source, { osSandbox });
    declaredEnabled ??= declaredSandboxEnabled(inspection.document);
    findings.push(...inspection.findings);
    layers.push(inspection.layer);
    return inspection.document;
  };

  // Managed layer: host-global, read directly via fs, never elevated.
  // `slashAnchorDir` is NOT measured for this layer (would require writing
  // to /etc/claude-code on a real host) -- assumed, by analogy with the
  // project-shared layer's measured rule, to be the directory that is the
  // PARENT of whichever special subfolder the file sits in: the managed
  // base file's own directory, and the parent of `managed-settings.d` for
  // every drop-in. Both resolve to the same directory in practice.
  const relativeManagedRuleHits: RelativeManagedRuleHit[] = [];
  const inspectManagedFile = (filePath: string, anchors: RulePathAnchors, read: Outcome<string | null>): void => {
    const document = inspectFile({ kind: 'managed', filePath }, anchors, read);
    relativeManagedRuleHits.push(...collectRelativeManagedRules(document, filePath));
  };

  inspectManagedFile(managedSettingsPath, anchorsFor(path.dirname(managedSettingsPath)), managedBase);

  if (!dropIns.listing.ok) {
    logFailure(managedSettingsDropInDir, dropIns.listing.error);
    const failure = readFailureKind(dropIns.listing.error);
    findings.push(
      sandboxSettingsFinding('blocks', {
        file: managedSettingsDropInDir,
        layer: 'managed',
        problem: `the drop-in directory cannot be listed: ${failure}`,
        fix: listingFailureFix(managedSettingsDropInDir, failure),
      }),
    );
  }
  const dropInPaths = dropIns.paths;
  const dropInAnchors = anchorsFor(path.dirname(managedSettingsDropInDir));
  dropInPaths.forEach((dropInPath, i) => inspectManagedFile(dropInPath, dropInAnchors, dropIns.reads[i]));

  // Measured: a project-shaped layer's `/path` anchor is the PARENT of its
  // `.claude/` folder (`projectPath`), not the `.claude/` folder itself --
  // the anchor follows the file that was actually read, so project-local
  // and project-shared share the same anchor now that both are read from
  // `projectPath`. The user layer's anchor IS the folder the settings file
  // itself sits in (`path.dirname(userSettingsPath)`, i.e.
  // `homeDir + '/.claude'`) -- that layer is NOT symmetric with the other two.
  if (project && projectLocal && projectShared) {
    inspectFile({ kind: 'project-local', filePath: project.localPath }, anchorsFor(project.root), projectLocal);
    inspectFile({ kind: 'project', filePath: project.sharedPath }, anchorsFor(project.root), projectShared);
  }
  const userSettingsPath = user.homeDir === null ? null : user.filePath;
  if (user.homeDir === null) {
    logFailure(`~${username}/.claude/settings.json`, user.homeError);
    findings.push(
      sandboxSettingsFinding('blocks', {
        file: `~${username}/.claude/settings.json`,
        layer: 'user',
        problem: `the home directory cannot be resolved: ${readFailureKind(user.homeError)}`,
        fix: `Make sure the OS account "${username}" exists and has a home directory (check with: getent passwd ${username}).`,
      }),
    );
  } else {
    inspectFile({ kind: 'user', filePath: user.filePath }, anchorsFor(path.dirname(user.filePath)), user.read);
  }

  warnOnRelativeManagedRules(relativeManagedRuleHits);

  const blocked = findings.some((finding) => finding.class === 'blocks');
  return {
    findings,
    // `layers` is already highest-precedence first: managed tier (base, then
    // drop-ins), project-local, project-shared, user.
    config:
      blocked || project === null || userSettingsPath === null
        ? null
        : mergeClaudeSettingsLayers(layers, [
            managedSettingsPath,
            managedSettingsDropInDir,
            ...dropInPaths,
            project.localPath,
            project.sharedPath,
            userSettingsPath,
          ]),
    checkedFiles,
    managedSettingsDropInDir,
    sandboxEnabledBySettings: declaredEnabled ?? false,
  };
}

/** A parsed file's boolean `sandbox.enabled`, if it has one. */
function declaredSandboxEnabled(document: Record<string, unknown> | null): boolean | undefined {
  const sandbox = document?.sandbox;
  if (typeof sandbox !== 'object' || sandbox === null) return undefined;
  const enabled = (sandbox as Record<string, unknown>).enabled;
  return typeof enabled === 'boolean' ? enabled : undefined;
}

/**
 * Resolves the Embedded Agent sandbox policy for one worker activation:
 * {@link inspectEmbeddedAgentSandboxConfig}'s config, or a thrown
 * {@link SandboxSettingsError} carrying all findings when a `blocks` finding
 * exists. The caller is responsible for catching it and degrading gracefully
 * (see `EmbeddedAgentWorkerService.activate`'s try/catch).
 */
export async function resolveEmbeddedAgentSandboxConfig(
  opts: ResolveEmbeddedAgentSandboxConfigOpts,
): Promise<EmbeddedAgentSandboxConfig> {
  const { onInspection, ...inspectOpts } = opts;
  const inspection = await inspectEmbeddedAgentSandboxConfig(inspectOpts);
  onInspection?.(inspection);
  if (inspection.config === null) throw new SandboxSettingsError(inspection.findings);
  return inspection.config;
}
