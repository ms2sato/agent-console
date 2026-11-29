#!/usr/bin/env bun
/**
 * Post-deploy smoke test for the Embedded Agent sandbox policy resolver
 * (`packages/server/src/services/embedded-agent-sandbox-config.ts`, Issue
 * #2347 Layer 2 PR B).
 *
 * Why it exists: unit tests cover the resolver's logic entirely through
 * injected seams (`runAsUserImpl`, `lookupOsUserFn`, `resolveWorkingTreeRootFn`)
 * -- none of them send a real settings-file read through the elevated login
 * shell (`.claude/rules/elevation-helpers.md`'s single fixed-line `cat --`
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
 *      merged result, AND that `filesystem.denyWrite` carries the absolute
 *      path of every file actually read (the self-widening mitigation).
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
 * The elevated fixture tree (project + project-local + user layers), built
 * as a multi-line script passed directly as `runAsUser`'s `command` (never
 * `sh -s` on stdin -- see `.claude/rules/elevation-helpers.md`'s "Do not
 * carry a script as `sh -s` on stdin" rule: that shape is not fail-closed
 * against a login profile that reads stdin before the shell starts),
 * owned by `<target-user>`. `root` is a path this smoke generated (letters,
 * digits, dashes), safe unquoted inside single quotes.
 * @internal Exported for testing
 */
export function buildElevatedFixtureScript(root: string): string {
  return [
    'set -e',
    `mkdir -p '${root}/project/.claude' '${root}/.claude' '${root}/empty-project'`,
    `printf '%s' '{"permissions":{"allow":["Bash(project-shared-marker:*)"]}}' > '${root}/project/.claude/settings.json'`,
    `printf '%s' '{"permissions":{"allow":["Bash(project-local-marker:*)"]}}' > '${root}/project/.claude/settings.local.json'`,
    `printf '%s' '{"sandbox":{"enabled":true,"network":{"allowedDomains":["user-layer-marker.example"]}}}' > '${root}/.claude/settings.json'`,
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
  // file that WOULD have parsed and taken effect if admitted, rather than
  // being saved by tolerant-parse-failure handling (which an invalid-JSON
  // fixture could not distinguish from a working filter).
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

  const expectedDenyWrite = [
    managedSettingsPath,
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
      JSON.stringify({ permissions: { deny: ['Read(/managed-dropin-marker)'] } }),
    );
    // A non-.json entry must be ignored by the EXTENSION filter specifically
    // -- not merely by tolerant-parse-failure handling. Invalid JSON here
    // would prove nothing: a parse failure is swallowed either way, so a
    // filter regression would be silently indistinguishable from the
    // filter working. Valid, parseable JSON with its own unique marker
    // means the only thing keeping it out is the `.json`-only check.
    await writeFile(
      path.join(managedRoot, 'managed-settings.d', 'README.txt'),
      JSON.stringify({ permissions: { deny: ['Read(/readme-txt-marker)'] } }),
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
