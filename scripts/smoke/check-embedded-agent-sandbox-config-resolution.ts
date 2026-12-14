#!/usr/bin/env bun
/**
 * Post-deploy smoke test for the Embedded Agent sandbox policy resolver
 * (`packages/server/src/services/embedded-agent-sandbox-config.ts`, Issue
 * #2347 Layer 2 PR B).
 *
 * Why it exists: unit tests cover the resolver's logic entirely through
 * injected seams (`runAsUserImpl`, `lookupOsUserFn`) -- none of them send a
 * real settings-file read through the elevated login shell
 * (`.claude/rules/elevation-helpers.md`'s single fixed-line `cat --`
 * pattern), which re-parses the inner command exactly like
 * `readWorkingTreeFile`'s elevated branch. This smoke drives the REAL,
 * unmocked `resolveEmbeddedAgentSandboxConfig` against a real second OS
 * user:
 *
 *   1. Builds its OWN disposable fixture tree: a managed base file + one
 *      `.d/` drop-in (owned by the INVOKING user -- the managed layer is
 *      always read directly via `fs`, never elevated), and a project /
 *      project-local / user layer tree (owned by `<target-user>`, built
 *      through the real elevated runner) -- using the `managedSettingsPath`
 *      / `managedSettingsDropInDir` override parameters so this smoke never
 *      depends on the real host's `/etc/claude-code/managed-settings.json`
 *      having any particular content.
 *   2. Calls the real `resolveEmbeddedAgentSandboxConfig` with that fixture
 *      tree and asserts every one of the five layers' markers reached the
 *      merged result, AND that `filesystem.denyWrite` carries every candidate
 *      settings path, existing or not (the self-widening mitigation).
 *   2b. Asserts the Read/Edit permission-rule path anchor resolution
 *       (the thing most likely to be wrong is the SERVER-side construction
 *       of each layer's `slashAnchorDir`, not the parser itself -- that
 *       construction only runs through a real-fs resolver, so a unit test
 *       with injected seams cannot exercise it): a `/anchor-rel-marker`
 *       deny rule planted in BOTH the user and the project-shared layer
 *       must resolve to two DIFFERENT absolute paths (user: the directory
 *       the settings file itself sits in; project: the parent of `.claude/`
 *       -- NOT the same directory), plus one `//abs`, one `~/x` and one
 *       bare `x` rule planted in the project-shared layer.
 *   3. One assertion with NO override: resolves against the REAL host's
 *      `/etc/claude-code/managed-settings.json` (whatever it is) and an
 *      empty disposable project directory, confirming only that the call
 *      does not throw (NOT a specific `enabled` value -- that is a
 *      property of this host's current state, not of the code). A second,
 *      separate assertion against a fully controlled fixture (every layer
 *      -- managed, project, project-local, user -- genuinely absent) then
 *      proves the `enabled: false` boundary value from a known state.
 *
 * Degenerate mode (`<target-user>` is the current user): `runAsUser`
 * bypasses elevation, so the cross-user boundary is NOT crossed, but this
 * still proves the fixture-building, parsing, and merge logic against real
 * files on a real filesystem.
 *
 * Usage:   bun scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts <target-user>
 *
 * Exit codes:
 *   0  all assertions passed
 *   1  one or more assertions failed (system is wrong)
 *   2  bad usage / cannot run (fixture could not be built, a phase timed out)
 */

import './_env.js';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveEmbeddedAgentSandboxConfig,
  DEFAULT_MANAGED_SETTINGS_PATH,
  DEFAULT_MANAGED_SETTINGS_DROPIN_DIR,
} from '../../packages/server/src/services/embedded-agent-sandbox-config.js';
import { runAsUser } from '../../packages/server/src/services/privilege-elevation.js';

const FIXTURE_TIMEOUT_MS = 60_000;
const PHASE_GUARD_MS = 60_000;

class ProbeTimeoutError extends Error {}

const failures: string[] = [];
let passes = 0;
const expect = (cond: boolean, label: string, detail?: unknown): void => {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    const shown = detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    console.error(`  FAIL  ${label}${shown}`);
    failures.push(label);
  }
};

async function bounded<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeoutError(`${what} exceeded ${PHASE_GUARD_MS}ms`)), PHASE_GUARD_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The absolute path a `//<this>` rule in the fixture's project-shared layer
 * denies -- derived purely from `root`, so the fixture script and the
 * assertions below always agree on it without threading an extra value.
 * @internal Exported for testing
 */
export function anchorAbsMarkerPath(root: string): string {
  return `${root}/abs-marker-target`;
}

/**
 * The elevated fixture tree (project + project-local + user layers), built
 * as a multi-line script passed directly as `runAsUser`'s `command` (never
 * `sh -s` on stdin -- see `.claude/rules/elevation-helpers.md`'s "Do not
 * carry a script as `sh -s` on stdin" rule: that shape is not fail-closed
 * against a login profile that reads stdin before the shell starts),
 * owned by `<target-user>`. `root` is a path this smoke generated (letters,
 * digits, dashes), safe unquoted inside single quotes.
 *
 * The SAME literal rule text `Read(/anchor-rel-marker)` is planted in both
 * the user layer's and the project-shared layer's settings.json -- the
 * point of the fixture is that one literal pattern must resolve to two
 * DIFFERENT absolute paths, per each layer's own `slashAnchorDir`.
 * @internal Exported for testing
 */
export function buildElevatedFixtureScript(root: string): string {
  const projectSharedSettings = JSON.stringify({
    permissions: {
      allow: ['Bash(project-shared-marker:*)'],
      deny: [
        'Read(/anchor-rel-marker)',
        `Read(/${anchorAbsMarkerPath(root)})`,
        'Read(~/anchor-home-marker)',
        'Read(anchor-bare-marker)',
      ],
    },
  });
  const userSettings = JSON.stringify({
    sandbox: { enabled: true, network: { allowedDomains: ['user-layer-marker.example'] } },
    permissions: { deny: ['Read(/anchor-rel-marker)'] },
  });
  return [
    'set -e',
    `mkdir -p '${root}/project/.claude' '${root}/.claude' '${root}/empty-project'`,
    `printf '%s' '${projectSharedSettings}' > '${root}/project/.claude/settings.json'`,
    `printf '%s' '{"permissions":{"allow":["Bash(project-local-marker:*)"]}}' > '${root}/project/.claude/settings.local.json'`,
    `printf '%s' '${userSettings}' > '${root}/.claude/settings.json'`,
    '',
  ].join('\n');
}

async function runAssertions(opts: { root: string; managedRoot: string; user: string; degenerate: boolean }): Promise<void> {
  const { root, managedRoot, user, degenerate } = opts;
  console.log(`==> resolveEmbeddedAgentSandboxConfig against the disposable fixture tree (elevated: ${!degenerate})`);

  const managedSettingsPath = path.join(managedRoot, 'managed-settings.json');
  const managedSettingsDropInDir = path.join(managedRoot, 'managed-settings.d');
  const projectPath = path.join(root, 'project');

  const config = await resolveEmbeddedAgentSandboxConfig({
    username: user,
    osSandbox: true,
    projectPath,
    managedSettingsPath,
    managedSettingsDropInDir,
    // The user layer's home directory is faked to point at this smoke's own
    // disposable tree rather than touching `<target-user>`'s real home.
    lookupOsUserFn: async () => ({ uid: 0, homeDir: root }),
  });

  expect(config.enabled === true, 'sandbox.enabled from the user layer reaches the merged result', config.enabled);
  expect(
    config.filesystem.denyRead.includes('/managed-base-marker'),
    'managed base file marker reaches filesystem.denyRead',
    config.filesystem.denyRead,
  );
  expect(
    config.filesystem.denyRead.includes('/managed-dropin-marker'),
    'managed .d/ drop-in file marker reaches filesystem.denyRead',
    config.filesystem.denyRead,
  );
  // README.txt (same directory, same valid-JSON shape, a DIFFERENT marker)
  // must be excluded: proves the `.json`-only filter actually kept out a
  // file that WOULD have parsed and taken effect if admitted, so this marker's
  // absence is attributable to the filter alone.
  expect(
    !config.filesystem.denyRead.includes('/readme-txt-marker'),
    'a non-.json drop-in entry (README.txt) is excluded by the extension filter, even though it is valid JSON',
    config.filesystem.denyRead,
  );
  expect(
    config.bashRules.allow.includes('project-shared-marker:*'),
    'project-shared (.claude/settings.json) marker reaches bashRules.allow',
    config.bashRules.allow,
  );
  expect(
    config.bashRules.allow.includes('project-local-marker:*'),
    'project-local (.claude/settings.local.json) marker reaches bashRules.allow',
    config.bashRules.allow,
  );
  expect(
    config.network.allowedDomains.includes('user-layer-marker.example'),
    'user layer (~/.claude/settings.json) marker reaches network.allowedDomains',
    config.network.allowedDomains,
  );

  // 2b. Rule-path anchor resolution. The SAME literal `/anchor-rel-marker`
  // rule lives in both the user and project-shared layers; each must
  // resolve to its OWN layer's anchor, not to the same (or an unanchored)
  // path. This is the case most likely to regress: the server-side
  // construction of `slashAnchorDir` per layer, not the parser.
  const projectRelPath = path.join(projectPath, 'anchor-rel-marker');
  const userRelPath = path.join(root, '.claude', 'anchor-rel-marker');
  expect(
    config.filesystem.denyRead.includes(projectRelPath),
    "project-shared layer's /anchor-rel-marker resolves to the PROJECT ROOT (parent of .claude/), not .claude/ itself",
    config.filesystem.denyRead,
  );
  expect(
    config.filesystem.denyRead.includes(userRelPath),
    "user layer's /anchor-rel-marker resolves to the directory its OWN settings.json sits in",
    config.filesystem.denyRead,
  );
  expect(
    projectRelPath !== userRelPath,
    'the two /anchor-rel-marker resolutions above are genuinely different paths (the layers are NOT symmetric)',
    { projectRelPath, userRelPath },
  );
  expect(
    !config.filesystem.denyRead.includes('/anchor-rel-marker'),
    'neither layer leaves /anchor-rel-marker unanchored (the pre-fix collapse-to-literal behavior)',
    config.filesystem.denyRead,
  );
  expect(
    config.filesystem.denyRead.includes(anchorAbsMarkerPath(root)),
    '//abs resolves to the literal absolute path',
    config.filesystem.denyRead,
  );
  expect(
    config.filesystem.denyRead.includes(path.join(root, 'anchor-home-marker')),
    '~/x resolves against the home directory',
    config.filesystem.denyRead,
  );
  expect(
    config.filesystem.denyRead.includes(path.join(projectPath, 'anchor-bare-marker')),
    'bare x resolves against the process cwd (projectPath)',
    config.filesystem.denyRead,
  );

  const expectedDenyWrite = [
    managedSettingsPath,
    managedSettingsDropInDir,
    path.join(managedSettingsDropInDir, '10-dropin.json'),
    path.join(projectPath, '.claude', 'settings.local.json'),
    path.join(projectPath, '.claude', 'settings.json'),
    path.join(root, '.claude', 'settings.json'),
  ];
  for (const expectedPath of expectedDenyWrite) {
    expect(
      config.filesystem.denyWrite.includes(expectedPath),
      `self-widening mitigation: ${expectedPath} is in filesystem.denyWrite`,
      config.filesystem.denyWrite,
    );
  }

  if (degenerate) {
    console.log(
      '  NOTE  degenerate same-user mode: elevation is bypassed, the cross-user boundary is NOT crossed',
    );
  }

  console.log('==> no-override assertion against the REAL host managed-settings.json');
  const emptyProjectPath = path.join(root, 'empty-project');
  const noOverrideConfig = await resolveEmbeddedAgentSandboxConfig({
    username: user,
    osSandbox: true,
    projectPath: emptyProjectPath,
  });
  // This asserts ONLY that the call doesn't throw -- NOT a specific value.
  // `enabled` is a property of whatever this host's real managed/user
  // settings happen to declare today, not a property of the code; a host
  // where either genuinely sets `sandbox.enabled: true` would make a
  // hard-coded `=== false` assertion here fail for a perfectly valid
  // configuration. The "nothing sets it -> false" boundary value is
  // asserted separately below, from a fully controlled fixture.
  expect(
    typeof noOverrideConfig.enabled === 'boolean',
    'no override: resolving against the real host managed-settings.json does not throw',
    noOverrideConfig,
  );

  console.log('==> enabled:false boundary value, from a fully controlled (every layer genuinely absent) fixture');
  const allAbsentConfig = await resolveEmbeddedAgentSandboxConfig({
    username: user,
    osSandbox: true,
    // Every path below is deliberately never created by this script, so
    // every one of the four layers is genuinely absent (not merely
    // defaulted or skipped) -- the boundary value this asserts is a
    // property of the code, not of this host's current state.
    projectPath: emptyProjectPath,
    managedSettingsPath: path.join(managedRoot, 'empty-managed.json'),
    managedSettingsDropInDir: path.join(managedRoot, 'empty-managed.d'),
    lookupOsUserFn: async () => ({ uid: 0, homeDir: path.join(root, `empty-home-${randomUUID()}`) }),
  });
  expect(
    allAbsentConfig.filesystem.denyWrite.length === 5 &&
      allAbsentConfig.filesystem.denyWrite.includes(path.join(emptyProjectPath, '.claude', 'settings.local.json')),
    'fully controlled fixture: all five candidate settings paths are in filesystem.denyWrite although none exists',
    allAbsentConfig.filesystem.denyWrite,
  );
  expect(
    allAbsentConfig.enabled === false,
    'fully controlled fixture: resolves enabled:false when every layer is genuinely absent',
    allAbsentConfig.enabled,
  );
}

async function main(): Promise<void> {
  process.chdir('/');

  const user = process.argv[2];
  if (!user) {
    console.error('usage: bun scripts/smoke/check-embedded-agent-sandbox-config-resolution.ts <target-user>');
    process.exit(2);
  }
  process.env.AUTH_MODE = 'multi-user';

  const degenerate = user === os.userInfo().username;
  if (degenerate) {
    console.warn(
      `  WARN  target user '${user}' equals the server-process user; elevation is bypassed (degenerate` +
        ' same-user mode). This still proves the fixture-building, parsing and merge logic against real' +
        ' files, but NOT the cross-user elevation boundary.',
    );
  }

  const managedRoot = `/tmp/agent-console-sandbox-smoke-managed-${randomUUID()}`;
  const root = `/tmp/agent-console-sandbox-smoke-${randomUUID()}`;
  let timedOut = false;
  try {
    console.log(`==> building the managed layer directly (never elevated) at ${managedRoot}`);
    await mkdir(path.join(managedRoot, 'managed-settings.d'), { recursive: true });
    await writeFile(
      path.join(managedRoot, 'managed-settings.json'),
      JSON.stringify({ sandbox: { filesystem: { denyRead: ['/managed-base-marker'] } } }),
    );
    await writeFile(
      path.join(managedRoot, 'managed-settings.d', '10-dropin.json'),
      // Double-slash: a literal absolute path, independent of the managed
      // layer's own (unmeasured, assumed-by-analogy) slashAnchorDir -- this
      // assertion is about drop-in merge order, not anchor resolution.
      JSON.stringify({ permissions: { deny: ['Read(//managed-dropin-marker)'] } }),
    );
    // A non-.json entry must be ignored by the EXTENSION filter specifically.
    // Valid, parseable JSON with its own unique marker means the only thing
    // keeping it out is the `.json`-only check.
    //
    // Double-slash: the negative assertion below checks for the LITERAL
    // `/readme-txt-marker`. A single-slash rule here would resolve through
    // this layer's `slashAnchorDir` (`${managedRoot}`, not `/`) if the
    // filter ever admitted this file, so the assertion would stay green on
    // that regression too -- a control that cannot fail is not a control.
    await writeFile(
      path.join(managedRoot, 'managed-settings.d', 'README.txt'),
      JSON.stringify({ permissions: { deny: ['Read(//readme-txt-marker)'] } }),
    );

    console.log(`==> building the project/project-local/user layers as '${user}' through the elevated runner at ${root}`);
    const built = await runAsUser({
      username: user,
      command: buildElevatedFixtureScript(root),
      cwd: '/',
      timeoutMs: FIXTURE_TIMEOUT_MS,
    });
    if (built.timedOut || built.exitCode !== 0) {
      console.error(`FIXTURE FAILED: exit ${built.exitCode} timedOut=${built.timedOut} stderr=${built.stderr}`);
      process.exitCode = 2;
      return;
    }

    await bounded(runAssertions({ root, managedRoot, user, degenerate }), 'the assertions');
  } catch (err) {
    if (err instanceof ProbeTimeoutError) {
      timedOut = true;
      console.error('PROBE TIMEOUT:', err.message);
    } else {
      console.error('PROBE ERROR:', err instanceof Error ? (err.stack ?? err.message) : String(err));
      failures.push('unexpected exception during smoke run');
    }
  } finally {
    console.log('==> cleanup');
    await rm(managedRoot, { recursive: true, force: true }).catch((e: unknown) => {
      console.warn(`  cleanup (managed root): ${String(e)}`);
    });
    const cleaned = await runAsUser({
      username: user,
      command: `rm -rf '${root}'`,
      cwd: '/',
      timeoutMs: FIXTURE_TIMEOUT_MS,
    }).catch((e: unknown) => ({ exitCode: -1, stderr: String(e), timedOut: false }));
    if (cleaned.exitCode !== 0) console.warn(`  cleanup (elevated root): exit ${cleaned.exitCode} ${cleaned.stderr}`);
  }

  console.log();
  if (timedOut) {
    console.error('PROBE TIMED OUT (environment problem, not an assertion failure)');
    process.exit(2);
  }
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log(`PASSED: ${passes} assertion(s) passed`);
  process.exit(0);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('PROBE FAILED (uncaught):', err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(2);
  });
}

// DEFAULT_MANAGED_SETTINGS_PATH / DEFAULT_MANAGED_SETTINGS_DROPIN_DIR are
// re-exported only so a reader can confirm, from this file alone, that the
// "no override" assertion above genuinely falls through to the real
// production defaults rather than a value this script invented.
export { DEFAULT_MANAGED_SETTINGS_PATH, DEFAULT_MANAGED_SETTINGS_DROPIN_DIR };
