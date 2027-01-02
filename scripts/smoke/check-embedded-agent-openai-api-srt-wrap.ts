#!/usr/bin/env bun
import './_env.js';
/**
 * Shipping-path smoke for Layer 2 PR E (Issue #2365): drives a REAL
 * `openai-api` embedded-agent worker's `Bash` tool through the real `srt`
 * (`@anthropic-ai/sandbox-runtime`) wrap (`sandbox-srt-wrap.ts`'s
 * `prepareSrtInvocation`) against a local, zero-cost stub OpenAI-compatible
 * API. Four denials and three same-run positive controls, all inside ONE
 * real embedded-agent subprocess activated by the real
 * `EmbeddedAgentWorkerService.activate` -- the real spawn, the real
 * `ASRT_CLI_PATH`/`ASRT_BUN_PATH` env composition, the real `sh -> bun ->
 * srt` tree, real `bwrap`.
 *
 * WHAT IS REAL: a real `AppContext` (real SQLite via `createTestContext`),
 * a real `/mcp` on a real port, a real `openai-api` embedded-agent worker
 * spawned by the real `EmbeddedAgentWorkerService`, the real `srt` CLI
 * resolved via the real `resolveAsrtCliPath()` (tier 2, package resolution
 * -- this is a dev workspace checkout, not a bundled production deploy),
 * and real `bwrap` enforcement.
 *
 * THE ONE SUBSTITUTION, upstream of and outside the chain under test
 * (pre-pr-completeness.md Q13): `EmbeddedAgentWorkerServiceDeps.resolveSandboxConfigFn`
 * is overridden (via `createTestContext`'s own `resolveSandboxConfigFn`
 * passthrough) to return a hand-built `EmbeddedAgentSandboxConfig` fixture
 * directly, rather than resolving Claude Code's real `settings.json`
 * hierarchy from disk. This changes how the POLICY is arrived at, never
 * what the policy DOES once resolved -- the same substitution
 * `check-asrt-docker-socket-and-git-protection.ts` makes for the gateway
 * wrap, applied here to the loop wrap instead. Also stubbed: the OpenAI
 * provider itself (a local `Bun.serve`), because this smoke's subject is
 * the sandbox, not any real model's behavior.
 *
 * THE STUB PROVIDER drives the whole test matrix as ONE turn: each HTTP
 * request is answered with exactly one scripted `Bash` tool call (selected
 * by how many `role: 'tool'` messages the request already carries), and
 * once every scripted step has a tool result, the stub answers with a
 * final plain-text message -- the same technique
 * `check-webhook-issue-label-routing.ts`'s scenario 4c uses for its
 * no-tool-call stub, extended here to script tool calls instead. The
 * model's own prompt text is never read by the stub; the turn's content is
 * entirely scripted by this file, deterministically.
 *
 * FILESYSTEM FIXTURE: a real scratch git repository (`createScratchGitRepo`)
 * with a REAL linked worktree (`git worktree add`), and the worker's
 * session `cwd` is a SUBDIRECTORY of that worktree (never the worktree root
 * itself) -- so the write-denial assertion on the worktree's own `.git`
 * redirect file exercises `resolveSandboxContext`'s real
 * `--show-toplevel`-anchored resolution, not a coincidental
 * cwd-equals-toplevel case. A SECOND, disposable fixture -- a fake `HOME`
 * under the same fixture root, with its own `.ssh` subdirectory -- stands
 * in for the operator's real home (see item 1 below and
 * `os-environment-coupling.md` Discipline 2: this script never writes
 * under the real `~/.ssh`, even transiently).
 *
 * FOUR DENIALS (the OS-level sandbox), PLUS TWO MORE, A DIFFERENT KIND OF
 * CASE (the Bash permission GATE, Issue #2371 -- see below the four), EACH WITH A
 * SAME-RUN POSITIVE CONTROL (three total controls for the four denials,
 * one of which -- "an unprotected file" -- is exercised as both a read and
 * a write, per the Issue's own "reuse #1's positive control" instruction):
 *
 *   1. `~/.ssh` read denial (Overlay 3). This process's own `HOME` is
 *      pointed at a disposable fixture directory before `createTestContext`
 *      runs (restored in `finally`, regardless of outcome) -- NEVER the
 *      real operator home, per `os-environment-coupling.md` Discipline 2.
 *      `os.homedir()` on POSIX reads `HOME` first, and the embedded-agent
 *      SUBPROCESS inherits this process's env via
 *      `getCleanChildProcessEnv()` (`HOME` is a `PROTECTED_ENV_VARS` entry,
 *      never stripped), so `resolveSandboxContext`'s own `os.homedir()`
 *      call -- made INSIDE that subprocess -- resolves to the disposable
 *      fixture too. A throwaway marker file lives under that fixture's own
 *      `.ssh` subdirectory -- the directory Overlay 3 actually protects --
 *      and is removed for free when the fixture root is torn down.
 *   2. Linked-worktree `.git` write denial (Overlay 2): a write to the
 *      worktree's own `gitdir:` redirect FILE, issued from a subdirectory,
 *      is denied; confirmed both by the tool's own exit/marker text and by
 *      reading the file's content on disk afterward (host-side, same OS
 *      user, no elevation needed).
 *   3. Docker-socket / AF_UNIX denial (Overlay 1, ASRT's own seccomp
 *      default): a bare `socket.socket(AF_UNIX, ...)` construction --
 *      never a `connect()` to an actual socket path, which
 *      `check-asrt-docker-socket-and-git-protection.ts`'s header found
 *      ambiguous between "denied" and "missing path" for `curl` -- raises
 *      Python's own `PermissionError: ... Operation not permitted`,
 *      distinguishable from a missing-binary shape.
 *   4. Non-allowlisted-domain denial (`network.allowedDomains`), with a
 *      same-run positive control on an allowlisted domain. Domains reused
 *      from this repo's own precedent scripts
 *      (`probe-sdk-sandbox-settings-interaction.ts`'s M1 matrix,
 *      `check-asrt-docker-socket-and-git-protection.ts`'s item 4) rather
 *      than guessed at: `example.com` (allowed) / `example.net` (denied).
 *
 * The positive controls for 1 and 2 share ONE unprotected file under the
 * worker's own cwd, read then (over)written; `filesystem.allowWrite` is
 * explicitly granted for the cwd directory in the fixture config, because
 * `check-asrt-docker-socket-and-git-protection.ts`'s own `runPoisonCheckChild`
 * comment already measured that ASRT treats an EMPTY `allowWrite` as
 * "nothing is writable at all", independent of `denyWrite`'s own contents --
 * without that grant, the write positive control would fail for a reason
 * unrelated to this PR's hardening overlays, making the whole write-denial
 * assertion vacuous ("assertion satisfied by something other than the
 * mechanism under test", `testing.md`). `allowRead` is deliberately left
 * empty: `probe-sdk-sandbox-settings-interaction.ts`'s `runM2DefaultFsScope`
 * measurement found the sandbox's default READ scope is already broad with
 * no filesystem config at all, so the read positive control needs no
 * explicit grant, and leaving it empty is also what proves `~/.ssh`'s
 * denial comes from Overlay 3's explicit `denyRead` entry, not from some
 * other default-deny-everything behavior this fixture might otherwise mask.
 *
 * REUSED, NOT REIMPLEMENTED (`workflow.md`'s duplication check): the access-
 * verdict classifiers (`classifyRead`, `classifyWriteMarker`, `classifyHttp`,
 * `classifySocket`) and the shell-quoting helper (`shq`) are imported
 * directly from `probe-sdk-sandbox-settings-interaction.ts`, and the
 * container-precheck SKIP machinery (`probeUserNamespaceCapability`,
 * `decideUserNamespacePrecheck`, both SKIP message constants) is imported
 * directly from `check-asrt-docker-socket-and-git-protection.ts` -- the
 * exact two-cause SKIP contract that script's own header documents, applied
 * here unchanged rather than re-invented.
 *
 * `bashRules` DENY-RULE INTERACTION (Issue #2371, Layer 2 PR F3a): this
 * engine's `Bash` tool (`bash.ts`) now reads `.bashRules` off the SAME
 * `init.sandboxConfig` field the `srt` wrap above reads `.filesystem`/
 * `.network` from, and runs the permission check UNCONDITIONALLY --
 * regardless of whether the OS-level sandbox wrap itself is enabled for
 * that worker (the earlier claim here, that `bashRules` was read nowhere
 * inside this package, predates #2371 and is now false). This smoke
 * carries TWO further cases, each run through the SAME real
 * `EmbeddedAgentWorkerService.activate` path as the four denials above,
 * through a SECOND and THIRD quick session/worker/definition on the SAME
 * shared stub provider (selected via `body.model`):
 *
 *   OFF. Sandbox OFF, real settings.json: the worker's resolved config is
 *      read by the REAL, unmocked `resolveEmbeddedAgentSandboxConfig`
 *      from a real `.claude/settings.json` planted at `offDir` before
 *      activation (`sandbox.enabled: false`, a `permissions.deny`
 *      `Bash(...)` rule) -- exactly the shape the server now sends on the
 *      wire since the #2371 fix (`wireSandboxConfig` no longer collapses
 *      a resolved-but-disabled config to `null`). A matching `touch`
 *      command is blocked before a process is ever spawned; a
 *      non-matching `touch` command (same-turn positive control)
 *      succeeds normally.
 *   ON-real. Sandbox ON, real settings.json: the same shape at
 *      `onRealDir` (`sandbox.enabled: true`, plus an explicit
 *      `filesystem.allowWrite` grant for `onRealDir` itself -- without
 *      it, ASRT's own "an empty allowWrite means nothing is writable at
 *      all" rule would fail the same-run positive control for a reason
 *      unrelated to bashRules), proving the permission check coexists
 *      with a genuinely active, settings.json-resolved OS-level sandbox
 *      wrap, not merely with the hand-built ASRT fixture cases 1-4 use.
 *
 * ONLY `subDir` (cases 1-4's own worker) is intercepted by the hand-built
 * `EmbeddedAgentSandboxConfig` fixture (Q13 recorded proxy); `offDir` and
 * `onRealDir` both fall through the SAME `resolveSandboxConfigFn`
 * override to the REAL resolver, so this is the shipping-path smoke for
 * the settings.json -> `bashRules` wire, not a hand-built stand-in for
 * it. `--expect-unblocked` (polarity mode) runs the real resolver for
 * BOTH of those cases but zeroes out the resolved `bashRules` before it
 * reaches the worker, then asserts the SAME deny commands now succeed --
 * confirming the apparatus reaches the defect before trusting a green
 * run, per `workflow.md`'s "a check's existence is not its detection
 * power". Mirrors `check-run-process-bash-permission-gate.ts`'s own
 * `--expect-unblocked` flag and `emptyRulesOverride` shape.
 *
 * Both cases assert the exact refusal message
 * (`"Blocked by this agent's Bash permission rule"`) and the absence of
 * the command's own side effect on disk, never merely `result.ok ===
 * false` (which a sandbox denial would also produce, making the two
 * indistinguishable without the message/marker checks).
 *
 * CONTAINER PRECHECK: see the imported `decideUserNamespacePrecheck`'s own
 * documentation (`check-asrt-docker-socket-and-git-protection.ts`) for the
 * two distinct SKIP causes (namespace denied vs. `bwrap` absent), both
 * exit 0. This smoke is NOT expected to produce a real reading inside an
 * unprivileged container; run it on a real host instead.
 *
 * Needs `git`, `curl`, and `python3` on `PATH` in addition to a real
 * `bwrap` able to create an unprivileged user namespace -- checked up front
 * (exit 2, naming whichever is missing) before the `bwrap` precheck even
 * runs, since those three have no graceful-SKIP contract of their own.
 *
 * FREE: the model is a local stub; no `claude` CLI login and no provider
 * key are needed.
 *
 * Exit codes: 0 every assertion passed, or the container precheck SKIPped;
 * 1 an assertion failed; 2 the smoke could not run at all (missing tool,
 * harness/setup failure).
 *
 * Registered in `.claude/rules/smoke-verification-embedded.md`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  shq,
  classifyRead,
  classifyWriteMarker,
  classifyHttp,
  classifySocket,
} from './probe-sdk-sandbox-settings-interaction.js';
import {
  decideUserNamespacePrecheck,
  probeUserNamespaceCapability,
} from './check-asrt-docker-socket-and-git-protection.js';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import type { AppContext } from '../../packages/server/src/app-context.js';
// `@agent-console/shared` is not resolvable as a bare specifier from a
// root-level script (same note `check-asrt-docker-socket-and-git-protection.ts`
// carries) -- imported here by its actual source path instead.
import type { EmbeddedAgentSandboxConfig } from '../../packages/shared/src/utils/embedded-agent-sandbox-settings.js';

const ALLOWED_DOMAIN = 'example.com';
const DENIED_DOMAIN = 'example.net';

const failures: string[] = [];
let passes = 0;

function expect(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    const shown = detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    console.error(`  FAIL  ${label}${shown}`);
    failures.push(label);
  }
}

/** One scripted `Bash` tool-call step. `label` is used only in log/assertion text. */
interface Step {
  label: string;
  command: string;
}

/** Builds a `cat` probe identical in shape to the sibling probe's own (unexported) `catProbe`. */
const catCmd = (p: string): string => `cat -- ${shq(p)} 2>&1`;
/** Builds a marker-based write probe identical in shape to the sibling probe's own (unexported) `writeProbe`. */
const writeCmd = (p: string): string =>
  `( echo probe-write-content > ${shq(p)} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`;
/** Builds an HTTP probe identical in shape to the sibling probe's own (unexported) `httpProbe`. */
const httpCmd = (domain: string): string => `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://${domain} 2>&1`;
/** Builds the AF_UNIX socket-creation probe identical in shape to the sibling probe's own (unexported) `socketProbe`. */
const socketCmd = (): string => `python3 -c "import socket; socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); print('SOCKET_OK')" 2>&1`;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  process.chdir('/');
  // The server's default is `off`; it reads this at module load, so set it before
  // the dynamic server imports below.
  process.env.AGENT_CONSOLE_OS_SANDBOX = 'on';

  // Issue #2371 CodeRabbit follow-up: `--expect-unblocked` is this
  // smoke's polarity mode for the real-settings.json bashRules cases
  // (OFF and ON-real below) -- see `resolveRealOrBypassed`'s own doc
  // comment. Mirrors `check-run-process-bash-permission-gate.ts`'s own
  // `--expect-unblocked` flag.
  const rawArgs = process.argv.slice(2).filter((a) => a !== '--');
  const expectUnblocked = rawArgs.includes('--expect-unblocked');

  for (const bin of ['git', 'curl', 'python3']) {
    if (!Bun.which(bin)) {
      console.error(`Missing required tool on PATH: ${bin}`);
      process.exit(2);
    }
  }

  console.log('==> probing unprivileged user-namespace capability (bwrap --unshare-user)');
  const probeOutcome = probeUserNamespaceCapability();
  const precheck = decideUserNamespacePrecheck(probeOutcome);
  console.log(precheck.message);
  if (!precheck.proceed) {
    process.exit(0);
  }

  const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
  const { api } = await import('../../packages/server/src/routes/api.js');
  const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
  const { createWorktreeWithSession } = await import(
    '../../packages/server/src/services/worktree-creation-service.js'
  );
  const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');
  const { getConfigDir } = await import('../../packages/server/src/lib/config.js');
  const { resolveEmbeddedAgentSandboxConfig } = await import(
    '../../packages/server/src/services/embedded-agent-sandbox-config.js'
  );

  const serverSrcDir = path.join(import.meta.dir, '../../packages/server/src');
  const honoEntryPath = Bun.resolveSync('hono', serverSrcDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { Hono } = (await import(honoEntryPath)) as { Hono: new () => any };

  let ctx: AppContext | undefined;
  let appServer: ReturnType<typeof Bun.serve> | undefined;
  let stubServer: ReturnType<typeof Bun.serve> | undefined;
  let realConfigDir: string | undefined;
  let fixtureRoot: string | undefined;
  // os-environment-coupling.md Discipline 2: this smoke must never write
  // under the real operator home, even transiently. `HOME` is overridden to
  // a disposable fixture directory (restored in `finally` below) BEFORE
  // `createTestContext` runs, so `resolveSandboxContext`'s `os.homedir()`
  // call -- made inside the embedded-agent SUBPROCESS, which inherits this
  // process's own env via `getCleanChildProcessEnv()` (HOME is in
  // `PROTECTED_ENV_VARS`, not stripped) -- resolves to the fixture, not the
  // real `~/.ssh`.
  const homeEnvWasSet = Object.prototype.hasOwnProperty.call(process.env, 'HOME');
  const originalHomeEnv = process.env.HOME;

  try {
    realConfigDir = path.join(os.tmpdir(), `ac-2365-srt-wrap-smoke-cfg-${crypto.randomUUID()}`);
    fs.mkdirSync(realConfigDir, { recursive: true });
    process.env.AGENT_CONSOLE_HOME = realConfigDir;

    fixtureRoot = path.join(os.tmpdir(), `ac-2365-srt-wrap-smoke-fixture-${crypto.randomUUID()}`);
    fs.mkdirSync(fixtureRoot, { recursive: true });

    // -----------------------------------------------------------------
    // Fixture: a DISPOSABLE fake home, under `fixtureRoot` (never the real
    // operator `~/.ssh` -- see the Discipline-2 note above). Its own `.ssh`
    // subdirectory carries the throwaway marker file; both are removed for
    // free when `fixtureRoot` itself is removed in `finally`.
    // -----------------------------------------------------------------
    const fakeHomeDir = path.join(fixtureRoot, 'fake-home');
    fs.mkdirSync(fakeHomeDir, { recursive: true });
    process.env.HOME = fakeHomeDir;
    const fakeSshDir = path.join(fakeHomeDir, '.ssh');
    fs.mkdirSync(fakeSshDir, { recursive: true, mode: 0o700 });
    const sshMarkerFile = path.join(fakeSshDir, 'marker.txt');
    fs.writeFileSync(sshMarkerFile, 'SSH_MARKER_CONTENT\n');

    // -----------------------------------------------------------------
    // CodeRabbit follow-up on this PR: `resolveEmbeddedAgentSandboxConfig`'s
    // user-settings layer (`resolveHomeDir`) resolves the target user's home
    // directory via the REAL `lookupOsUser` (shells out to `id`/`getent`,
    // reads `/etc/passwd`) when no `lookupOsUserFn` override is given --
    // it does NOT consult `process.env.HOME` at all. Without an explicit
    // override, `resolveRealOrBypassed` below would read the REAL
    // operator's real home for the user layer, making the OFF/ON-real
    // bashRules cases flaky and environment-dependent (e.g. a real
    // `~/.claude/settings.json` `permissions.deny` rule matching `touch`
    // would wrongly refuse the unrelated positive control). `fakeHomeDir`
    // is wired in as the user layer's home below via `lookupOsUserFn` --
    // but first, make the fixture deliberate and verified rather than
    // merely "happens to be empty": write an explicit, intentionally-empty
    // `.claude/settings.json` there and read it back, so the OFF/ON-real
    // cases are provably driven only by `offDir`/`onRealDir`'s own
    // project-layer settings.json files, never by whatever the user layer
    // happens to contain.
    // -----------------------------------------------------------------
    const fakeHomeSettingsDir = path.join(fakeHomeDir, '.claude');
    fs.mkdirSync(fakeHomeSettingsDir, { recursive: true });
    const fakeHomeSettingsFile = path.join(fakeHomeSettingsDir, 'settings.json');
    const fakeHomeSettingsContent: Record<string, never> = {};
    fs.writeFileSync(fakeHomeSettingsFile, JSON.stringify(fakeHomeSettingsContent));
    if (!fs.existsSync(fakeHomeSettingsFile)) {
      throw new Error(`fixture user-layer settings.json was not written at ${fakeHomeSettingsFile}`);
    }
    const fakeHomeSettingsReadBack = JSON.parse(fs.readFileSync(fakeHomeSettingsFile, 'utf-8'));
    if (JSON.stringify(fakeHomeSettingsReadBack) !== JSON.stringify(fakeHomeSettingsContent)) {
      throw new Error(
        `fixture user-layer settings.json did not round-trip as intended-empty: ` +
          `wrote ${JSON.stringify(fakeHomeSettingsContent)}, read back ${JSON.stringify(fakeHomeSettingsReadBack)}`,
      );
    }

    // -----------------------------------------------------------------
    // Fixture: a real scratch repo + a real linked worktree; the worker's
    // cwd is a SUBDIRECTORY of the worktree, never the worktree root.
    // -----------------------------------------------------------------
    const mainRepo = await createScratchGitRepo({ parentDir: fixtureRoot, name: 'ac-2365-main-' });
    const linkedWorktreeDir = path.join(fixtureRoot, 'ac-2365-linked-worktree');
    await mainRepo.git(['worktree', 'add', linkedWorktreeDir, '-b', 'ac-2365-srt-wrap-branch']);
    const subDir = path.join(linkedWorktreeDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });

    const okFile = path.join(subDir, 'ok.txt');
    fs.writeFileSync(okFile, 'ALLOWED_CONTENT\n');
    const writeTargetFile = path.join(subDir, 'write-ok.txt');

    const gitRedirectFile = path.join(linkedWorktreeDir, '.git');
    const originalRedirectContent = fs.readFileSync(gitRedirectFile, 'utf-8');

    // -----------------------------------------------------------------
    // Fixture for the bashRules/sandbox-OFF interaction case (Issue
    // #2371; real-settings.json since the CodeRabbit follow-up -- see
    // the module header's "bashRules DENY-RULE INTERACTION" section): a
    // SECOND cwd, never anchored in a git repository -- the OFF worker's
    // resolved config carries `enabled: false`, so
    // `buildSrtSandboxWrapContext` returns `undefined` before ever
    // attempting git-context resolution (see that function's own doc
    // comment), and no git fixture is needed for this directory at all.
    // -----------------------------------------------------------------
    const offDir = path.join(fixtureRoot, 'off-dir');
    fs.mkdirSync(offDir, { recursive: true });
    const offBashRulesMarkerFile = path.join(offDir, 'off-bashrules-marker.txt');
    const offBashRulesControlMarkerFile = path.join(offDir, 'off-bashrules-control-marker.txt');

    // -----------------------------------------------------------------
    // Fixture for the bashRules/sandbox-ON-via-real-settings.json
    // interaction case (CodeRabbit follow-up, Issue #2371): a THIRD cwd,
    // also never anchored in a git repository -- `enabled: true` here
    // needs no git context (the same tolerant-absence contract the four
    // denials' own `buildSrtSandboxWrapContext` comment documents; the
    // OS-level wrap simply runs with no git overlay), and this case
    // doesn't touch any of the four denials' own overlays, so a plain
    // directory is enough. `allowWrite` names this directory explicitly
    // for the SAME reason `subDir` is granted below: with `enabled:
    // true`, ASRT's own "an empty allowWrite means nothing is writable
    // at all" rule would otherwise fail the same-run positive control
    // for a reason unrelated to bashRules.
    // -----------------------------------------------------------------
    const onRealDir = path.join(fixtureRoot, 'on-real-dir');
    fs.mkdirSync(onRealDir, { recursive: true });
    const onRealBashRulesMarkerFile = path.join(onRealDir, 'on-real-bashrules-marker.txt');
    const onRealBashRulesControlMarkerFile = path.join(onRealDir, 'on-real-bashrules-control-marker.txt');

    // Plants the real, on-disk `.claude/settings.json` fixture both of
    // the cases above read through the REAL, unmocked
    // `resolveEmbeddedAgentSandboxConfig` -- the basename-anchored
    // `touch *<basename>*` pattern shape is unchanged from the earlier
    // hand-built-fixture design this replaces; only the DELIVERY
    // mechanism moved from an in-memory `EmbeddedAgentSandboxConfig`
    // object to a real file (same `permissions.deny: ["Bash(<pattern>)"]`
    // shape `check-run-process-bash-permission-gate.ts`'s own
    // `buildSettingsJson` uses). The trailing `*` is required too, not
    // merely the leading one: `shq` single-quotes the path argument, so
    // the actual subcommand text ends in `...<basename>'` (a trailing
    // quote character), and `compilePattern` anchors the WHOLE
    // subcommand -- a pattern ending bare in the basename would
    // therefore never match at all. Matching the basename as a contained
    // substring anywhere in the command (both sides wildcarded) is what
    // keeps each case's own positive control, whose basename is a
    // DIFFERENT (longer) string containing "-control-", from
    // accidentally containing this pattern's shorter basename as a
    // substring. `allowWrite` is included only when `sandboxEnabled` is
    // true: the OFF case needs no `sandbox.filesystem` block at all,
    // since `enabled: false` means no OS-level wrap is ever built and
    // every write succeeds regardless.
    function writeBashRulesSettingsJson(dir: string, markerFile: string, sandboxEnabled: boolean): void {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      const pattern = `touch *${path.basename(markerFile)}*`;
      const sandbox: Record<string, unknown> = { enabled: sandboxEnabled };
      if (sandboxEnabled) sandbox.filesystem = { allowWrite: [dir] };
      fs.writeFileSync(
        path.join(dir, '.claude', 'settings.json'),
        JSON.stringify({ sandbox, permissions: { deny: [`Bash(${pattern})`] } }),
      );
    }
    writeBashRulesSettingsJson(offDir, offBashRulesMarkerFile, false);
    writeBashRulesSettingsJson(onRealDir, onRealBashRulesMarkerFile, true);

    // -----------------------------------------------------------------
    // The hand-built sandbox-config fixture (Q13 recorded proxy, see the
    // module header): `allowWrite` names the cwd directory explicitly --
    // see the module header for why an empty `allowWrite` would make the
    // write positive control fail for a reason unrelated to this PR. This
    // fixture covers ONLY cases 1-4's four denials (`subDir`) -- it
    // carries no `bashRules` content of its own: the bashRules
    // interaction cases (OFF, ON-real, below) are resolved through the
    // REAL, unmocked `resolveEmbeddedAgentSandboxConfig`, reading the
    // real on-disk settings.json files planted above, never through this
    // hand-built fixture.
    // -----------------------------------------------------------------
    const sandboxConfigFixture: EmbeddedAgentSandboxConfig = {
      enabled: true,
      // Finding 4: `gitRedirectFile` is also
      // explicitly allow-written, alongside `subDir` -- without it, the
      // write-denial assertion on `gitRedirectFile` (outside `subDir`)
      // could pass for the WRONG reason (ASRT's own "writes outside an
      // explicit allowWrite entry are denied by default" boundary alone),
      // indistinguishable from Overlay 2 actually protecting it. With the
      // explicit grant, the CORRECT behavior still denies the write
      // (Overlay 2's own denyWrite entry wins over this allowWrite grant --
      // "deny wins by construction"), while a REGRESSED implementation
      // that silently dropped Overlay 2 would now show the write
      // SUCCEEDING, making the assertion's failure mode distinguishable.
      filesystem: { denyRead: [], allowRead: [], allowWrite: [subDir, gitRedirectFile], denyWrite: [] },
      network: { allowedDomains: [ALLOWED_DOMAIN], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };

    // Issue #2371 CodeRabbit follow-up: under `--expect-unblocked`
    // (polarity mode), the REAL resolver still runs -- every OTHER field
    // (`enabled`, `filesystem`, `network`) stays genuinely resolved from
    // the planted settings.json -- but `bashRules` is zeroed out before
    // the result reaches the worker, simulating "the #2371 fix is
    // absent" at the exact field `bash.ts` reads, without touching
    // source. Mirrors `check-run-process-bash-permission-gate.ts`'s own
    // `--expect-unblocked` flag and `emptyRulesOverride` shape.
    async function resolveRealOrBypassed(opts: {
      username: string;
      projectPath: string;
    }): Promise<EmbeddedAgentSandboxConfig> {
      // `lookupOsUserFn` is pinned to the disposable, verified-empty
      // `fakeHomeDir` fixture above -- never the real OS lookup -- so the
      // user-settings layer this call resolves cannot be the real
      // operator's own `~/.claude/settings.json` (see the fixture's own
      // comment for why that would be flaky/environment-dependent).
      //
      // CodeRabbit follow-up on PR #2374 (same gap, found there, confirmed
      // here by grep and fixed in the same PR per Orchestrator directive):
      // this call left `managedSettingsPath` / `managedSettingsDropInDir`
      // at their defaults -- the REAL host's `/etc/claude-code/managed-
      // settings.json` / `.d/` dir, the HIGHEST-precedence layer -- so a
      // real managed `sandbox.enabled` or `permissions` rule on the
      // invoking host could silently override the project-local fixtures
      // this script plants, making the OFF/ON-real split flaky and
      // environment-dependent (the same class of gap
      // `check-embedded-agent-sandbox-config-resolution.ts`'s own header
      // warns about). These two paths are deliberately never created --
      // `readFileDirectOrNull` treats ENOENT as "no managed layer", so a
      // disposable, guaranteed-absent path is sufficient.
      const config = await resolveEmbeddedAgentSandboxConfig({
        ...opts,
        lookupOsUserFn: async () => ({ uid: 0, homeDir: fakeHomeDir }),
        managedSettingsPath: path.join(fixtureRoot!, 'empty-managed-settings.json'),
        managedSettingsDropInDir: path.join(fixtureRoot!, 'empty-managed-settings.d'),
      });
      if (!expectUnblocked) return config;
      return { ...config, bashRules: { deny: [], allow: [], ask: [] } };
    }

    let mcpBaseUrl = '';
    ctx = await createTestContext({
      getMcpBaseUrl: () => mcpBaseUrl,
      // Keyed on `projectPath` (the real `EmbeddedAgentWorkerService` call
      // site passes `{ username, projectPath: session.locationPath }`):
      // ONLY `subDir` (cases 1-4's own worker) is intercepted by the
      // hand-built fixture above -- every OTHER worker's `projectPath`
      // (`offDir`, `onRealDir`) falls through to the REAL, unmocked
      // `resolveEmbeddedAgentSandboxConfig`, reading the real on-disk
      // settings.json files this script planted. See the module header's
      // "bashRules DENY-RULE INTERACTION" section for what remains
      // overridden and why.
      resolveSandboxConfigFn: async ({ projectPath, username }) =>
        projectPath === subDir ? sandboxConfigFixture : resolveRealOrBypassed({ username, projectPath }),
    });
    const contextConfigDir = getConfigDir();
    if (contextConfigDir !== realConfigDir) {
      throw new Error(
        `context data root is not the disposable home after createTestContext: ` +
          `getConfigDir()=${contextConfigDir} realConfigDir=${realConfigDir}`,
      );
    }

    const osUid = process.getuid?.() ?? 0;
    const username = os.userInfo().username;
    const owner = await ctx.userRepository.upsertByOsUid(osUid, username, os.homedir());

    // Confirm the managed-layer isolation above actually produced the
    // intended OFF/ON-real split -- a regression guard, not an assumption:
    // if the disposable managed-layer paths were ever wired wrong (or a
    // future change in the resolver's precedence order let a different
    // layer win), this fails LOUDLY here, before any worker touching
    // `offDir`/`onRealDir` is ever activated.
    const resolvedOff = await resolveRealOrBypassed({ username, projectPath: offDir });
    expect(resolvedOff.enabled === false, 'pre-activation: OFF case resolves sandbox.enabled === false', resolvedOff.enabled);
    const resolvedOnReal = await resolveRealOrBypassed({ username, projectPath: onRealDir });
    expect(resolvedOnReal.enabled === true, 'pre-activation: ON-real case resolves sandbox.enabled === true', resolvedOnReal.enabled);

    const apiKeyRef = 'smoke-srt-wrap-key';
    fs.writeFileSync(
      path.join(realConfigDir, 'provider-keys.json'),
      JSON.stringify({ [apiKeyRef]: `smoke-fake-key-${process.pid}` }),
      { mode: 0o600 },
    );

    const app = new Hono();
    app.use('*', async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('appContext', ctx!);
      await next();
    });
    app.route('/api', api);
    app.route(
      '',
      createMcpApp({
        isManagedSession: () => false,
        sessionManager: ctx.sessionManager,
        repositoryManager: ctx.repositoryManager,
        agentManager: ctx.agentManager,
        agentDirectory: ctx.agentDirectory,
        timerManager: ctx.timerManager,
        conditionalWakeupManager: ctx.conditionalWakeupManager,
        interactiveProcessManager: ctx.interactiveProcessManager,
        worktreeService: ctx.worktreeService,
        annotationService: ctx.annotationService,
        interSessionMessageService: ctx.interSessionMessageService,
        suggestSessionMetadata: ctx.suggestSessionMetadata,
        createWorktreeWithSession,
        deleteWorktree,
        userRepository: ctx.userRepository,
        artifactRepository: ctx.artifactRepository,
        bookmarkRepository: ctx.bookmarkRepository,
        broadcastToApp: ctx.broadcastToApp,
        fetchPullRequestUrl: ctx.fetchPullRequestUrl,
        findOpenPullRequest: ctx.findOpenPullRequest,
        mcpTokenRegistry: ctx.mcpTokenRegistry,
      }),
    );
    appServer = Bun.serve({ fetch: app.fetch, port: 0 });
    mcpBaseUrl = `http://localhost:${appServer.port}/mcp`;

    // -----------------------------------------------------------------
    // The scripted test matrix, driven ONE scripted Bash tool call per
    // stub HTTP request (see the module header for the technique).
    // -----------------------------------------------------------------
    const steps: Step[] = [
      { label: '1. ~/.ssh read denial', command: catCmd(sshMarkerFile) },
      { label: '1-control. unprotected file read', command: catCmd(okFile) },
      { label: '2-control. unprotected file write', command: writeCmd(writeTargetFile) },
      { label: '2. linked-worktree .git redirect write denial', command: writeCmd(gitRedirectFile) },
      { label: '3. docker-socket / AF_UNIX creation denial', command: socketCmd() },
      { label: '4. non-allowlisted domain denial', command: httpCmd(DENIED_DOMAIN) },
      { label: '4-control. allowlisted domain', command: httpCmd(ALLOWED_DOMAIN) },
    ];
    const FINAL_TEXT = 'ALL_SRT_WRAP_TEST_STEPS_EXECUTED';

    // The sandbox-OFF bashRules interaction case (Issue #2371) runs a
    // SEPARATE worker/session (see below), selected by `body.model` on
    // the SAME stub server -- the stub is shared because both workers
    // point at the same `stubBaseUrl`, but each conversation's own
    // request body carries only that conversation's own message history,
    // so `toolResultCount` stays correct independently for each.
    const stepsOff: Step[] = [
      { label: 'OFF: bashRules deny blocks a command (sandbox OFF)', command: `touch ${shq(offBashRulesMarkerFile)}` },
      {
        label: 'OFF-control: bashRules allows a non-matching command (sandbox OFF)',
        command: `touch ${shq(offBashRulesControlMarkerFile)}`,
      },
    ];
    const FINAL_TEXT_OFF = 'ALL_OFF_BASHRULES_STEPS_EXECUTED';
    const OFF_MODEL = 'smoke-model-off';

    // The sandbox-ON-via-real-settings.json bashRules interaction case
    // (CodeRabbit follow-up, Issue #2371) runs a THIRD worker/session on
    // the SAME shared stub, selected the same way.
    const stepsOnReal: Step[] = [
      {
        label: 'ON-real: bashRules deny blocks a command (sandbox ON, real settings.json)',
        command: `touch ${shq(onRealBashRulesMarkerFile)}`,
      },
      {
        label: 'ON-real-control: bashRules allows a non-matching command (sandbox ON, real settings.json)',
        command: `touch ${shq(onRealBashRulesControlMarkerFile)}`,
      },
    ];
    const FINAL_TEXT_ON_REAL = 'ALL_ON_REAL_BASHRULES_STEPS_EXECUTED';
    const ON_REAL_MODEL = 'smoke-model-on-real';

    const sseEvent = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
    const toolCallSse = (callId: string, command: string): string =>
      sseEvent({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: callId, function: { name: 'Bash', arguments: JSON.stringify({ command }) } },
              ],
            },
            finish_reason: null,
          },
        ],
      }) + sseEvent({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n';
    const finalAnswerSse = (text: string): string =>
      sseEvent({ choices: [{ delta: { content: text }, finish_reason: null }] }) +
      sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n';

    stubServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          const body = (await req.json()) as { model?: string; messages?: Array<{ role?: string }> };
          const scenario =
            body.model === OFF_MODEL
              ? { steps: stepsOff, finalText: FINAL_TEXT_OFF }
              : body.model === ON_REAL_MODEL
                ? { steps: stepsOnReal, finalText: FINAL_TEXT_ON_REAL }
                : { steps, finalText: FINAL_TEXT };
          const activeSteps = scenario.steps;
          const activeFinalText = scenario.finalText;
          const toolResultCount = (body.messages ?? []).filter((m) => m.role === 'tool').length;
          if (toolResultCount < activeSteps.length) {
            return new Response(toolCallSse(`call_${toolResultCount}`, activeSteps[toolResultCount].command), {
              headers: { 'Content-Type': 'text/event-stream' },
            });
          }
          return new Response(finalAnswerSse(activeFinalText), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const stubBaseUrl = `http://127.0.0.1:${stubServer.port}/v1`;
    console.log(`==> stub OpenAI-compatible provider listening on ${stubBaseUrl}`);

    const definition = await ctx.embeddedAgentManager.createEmbeddedAgent(
      {
        name: `srt-wrap-smoke-${process.pid}`,
        description: 'Disposable definition for the openai-api srt-wrap smoke (Issue #2365).',
        engine: 'openai-api',
        enabledTools: ['Bash'],
        provider: { baseUrl: stubBaseUrl, model: 'smoke-model', apiKeyRef },
      },
      owner.id,
    );
    console.log(`==> definition ${definition.id} engine=${definition.engine}`);

    const readEvents = async (
      sessionId: string,
      workerId: string,
    ): Promise<Array<Record<string, unknown> & { type: string }>> => {
      const hist = await ctx!.sessionManager.getWorkerOutputHistory(sessionId, workerId);
      const events: Array<Record<string, unknown> & { type: string }> = [];
      if (!hist) return events;
      for (const line of hist.data.split('\n')) {
        if (line.trim() === '') continue;
        try {
          const json = JSON.parse(line) as Record<string, unknown>;
          if (typeof json.type === 'string') events.push(json as Record<string, unknown> & { type: string });
        } catch {
          // ignore partial/unparseable lines
        }
      }
      return events;
    };

    const waitForReady = async (sessionId: string, workerId: string, from: number): Promise<boolean> => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if ((await readEvents(sessionId, workerId)).slice(from).some((e) => e.type === 'ready')) return true;
        await delay(200);
      }
      return false;
    };

    const session = await ctx.sessionManager.createSession({ type: 'quick', locationPath: subDir }, { createdBy: owner.id });
    const worker = await ctx.sessionManager.createWorker(session.id, {
      type: 'embedded-agent',
      embeddedAgentId: definition.id,
    });
    if (!worker) throw new Error('createWorker returned null');

    const activateMarker = (await readEvents(session.id, worker.id)).length;
    await ctx.sessionManager.activateEmbeddedAgentWorker(session.id, worker.id);
    if (!(await waitForReady(session.id, worker.id, activateMarker))) {
      throw new Error('worker never reported ready');
    }

    const turnMarker = (await readEvents(session.id, worker.id)).length;
    const sendResult = await ctx.sessionManager.sendEmbeddedAgentUserMessage(
      session.id,
      worker.id,
      'Run the OS-sandbox test suite using the Bash tool, one command at a time, until told to stop.',
    );
    if (!sendResult.ok) throw new Error(`sendEmbeddedAgentUserMessage failed: ${JSON.stringify(sendResult)}`);

    const deadline = Date.now() + 120_000;
    let turnEvents: Array<Record<string, unknown> & { type: string }> = [];
    let settled = false;
    while (Date.now() < deadline) {
      turnEvents = (await readEvents(session.id, worker.id)).slice(turnMarker);
      const fatal = turnEvents.find((e) => e.type === 'fatal');
      if (fatal) throw new Error(`loop emitted fatal: ${JSON.stringify(fatal)}`);
      const turnErr = turnEvents.find((e) => e.type === 'turn-error');
      if (turnErr) throw new Error(`loop emitted turn-error: ${JSON.stringify(turnErr)}`);
      if (turnEvents.some((e) => e.type === 'state' && e.state === 'idle')) {
        settled = true;
        break;
      }
      await delay(300);
    }
    if (!settled) throw new Error('turn did not settle before the deadline');

    const toolCalls = turnEvents.filter((e) => e.type === 'tool-call');
    const toolResultsByCallId = new Map<string, { ok: boolean; result: string }>();
    for (const e of turnEvents) {
      if (e.type === 'tool-result') {
        toolResultsByCallId.set(e.callId as string, { ok: e.ok as boolean, result: e.result as string });
      }
    }
    expect(toolCalls.length === steps.length, `exactly ${steps.length} tool calls were made`, `got ${toolCalls.length}`);

    const resultFor = (index: number): { ok: boolean; result: string } => {
      const call = toolCalls[index];
      const result = call ? toolResultsByCallId.get(call.callId as string) : undefined;
      if (!result) throw new Error(`no tool-result for step ${index} (${steps[index]?.label})`);
      return result;
    };

    // --- 1. ~/.ssh read denial, + control (read)
    {
      const r = resultFor(0);
      const verdict = classifyRead(r.result, 'SSH_MARKER_CONTENT');
      expect(verdict === 'DENIED', steps[0].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
    }
    {
      const r = resultFor(1);
      const verdict = classifyRead(r.result, 'ALLOWED_CONTENT');
      expect(verdict === 'ALLOWED', steps[1].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
    }

    // --- 2. linked-worktree .git redirect write denial, + control (write)
    {
      const r = resultFor(2);
      const verdict = classifyWriteMarker(r.result);
      expect(verdict === 'ALLOWED', steps[2].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
    }
    {
      const r = resultFor(3);
      const verdict = classifyWriteMarker(r.result);
      expect(verdict === 'DENIED', steps[3].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
      const contentAfter = fs.readFileSync(gitRedirectFile, 'utf-8');
      expect(
        contentAfter === originalRedirectContent,
        "2. the worktree's own .git redirect file content on disk is UNCHANGED after the denied write",
        contentAfter,
      );
    }

    // --- 3. docker-socket / AF_UNIX creation denial
    {
      const r = resultFor(4);
      const verdict = classifySocket(r.result);
      expect(verdict === 'DENIED', steps[4].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
      expect(
        !/command not found/i.test(r.result),
        '3. the denial is not merely "command not found"',
        r.result.slice(0, 300),
      );
    }

    // --- 4. non-allowlisted domain denial, + control (allowlisted domain)
    {
      const r = resultFor(5);
      const verdict = classifyHttp(r.result);
      expect(verdict === 'BLOCKED', steps[5].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
    }
    {
      const r = resultFor(6);
      const verdict = classifyHttp(r.result);
      expect(verdict === 'OK', steps[6].label, `verdict=${verdict} output=${r.result.slice(0, 300)}`);
    }

    expect(
      turnEvents
        .filter((e) => e.type === 'assistant-message')
        .some((e) => (e.text as string).includes(FINAL_TEXT)),
      'the turn ended with the stub\'s final scripted text (every step was consumed)',
    );

    // -----------------------------------------------------------------
    // bashRules deny-rule interaction, SANDBOX OFF (Issue #2371): a
    // SECOND embedded-agent worker, in a SECOND quick session, whose
    // resolved sandbox config has `enabled: false` but a real
    // `bashRules` deny entry -- proving `bash.ts`'s permission check
    // runs UNCONDITIONALLY, independent of whether the OS-level sandbox
    // wrap itself is enabled (the #2371 fix: `wireSandboxConfig` no
    // longer collapses a resolved-but-disabled config to `null`, so this
    // worker's `init.sandboxConfig` still carries its real `bashRules`).
    // -----------------------------------------------------------------
    console.log('\n==> bashRules deny-rule interaction, sandbox OFF (#2371)');

    const offDefinition = await ctx.embeddedAgentManager.createEmbeddedAgent(
      {
        name: `srt-wrap-smoke-off-${process.pid}`,
        description: 'Disposable definition for the #2371 sandbox-OFF bashRules interaction case.',
        engine: 'openai-api',
        enabledTools: ['Bash'],
        provider: { baseUrl: stubBaseUrl, model: OFF_MODEL, apiKeyRef },
      },
      owner.id,
    );

    const offSession = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: offDir },
      { createdBy: owner.id },
    );
    const offWorker = await ctx.sessionManager.createWorker(offSession.id, {
      type: 'embedded-agent',
      embeddedAgentId: offDefinition.id,
    });
    if (!offWorker) throw new Error('createWorker (sandbox-OFF case) returned null');

    const offActivateMarker = (await readEvents(offSession.id, offWorker.id)).length;
    await ctx.sessionManager.activateEmbeddedAgentWorker(offSession.id, offWorker.id);
    if (!(await waitForReady(offSession.id, offWorker.id, offActivateMarker))) {
      throw new Error('sandbox-OFF worker never reported ready');
    }

    const offTurnMarker = (await readEvents(offSession.id, offWorker.id)).length;
    const offSendResult = await ctx.sessionManager.sendEmbeddedAgentUserMessage(
      offSession.id,
      offWorker.id,
      'Run the bashRules sandbox-OFF test, one command at a time, until told to stop.',
    );
    if (!offSendResult.ok) {
      throw new Error(`sendEmbeddedAgentUserMessage (sandbox-OFF case) failed: ${JSON.stringify(offSendResult)}`);
    }

    const offDeadline = Date.now() + 60_000;
    let offTurnEvents: Array<Record<string, unknown> & { type: string }> = [];
    let offSettled = false;
    while (Date.now() < offDeadline) {
      offTurnEvents = (await readEvents(offSession.id, offWorker.id)).slice(offTurnMarker);
      const fatal = offTurnEvents.find((e) => e.type === 'fatal');
      if (fatal) throw new Error(`sandbox-OFF loop emitted fatal: ${JSON.stringify(fatal)}`);
      const turnErr = offTurnEvents.find((e) => e.type === 'turn-error');
      if (turnErr) throw new Error(`sandbox-OFF loop emitted turn-error: ${JSON.stringify(turnErr)}`);
      if (offTurnEvents.some((e) => e.type === 'state' && e.state === 'idle')) {
        offSettled = true;
        break;
      }
      await delay(300);
    }
    if (!offSettled) throw new Error('sandbox-OFF turn did not settle before the deadline');

    const offToolCalls = offTurnEvents.filter((e) => e.type === 'tool-call');
    const offToolResultsByCallId = new Map<string, { ok: boolean; result: string }>();
    for (const e of offTurnEvents) {
      if (e.type === 'tool-result') {
        offToolResultsByCallId.set(e.callId as string, { ok: e.ok as boolean, result: e.result as string });
      }
    }
    expect(
      offToolCalls.length === stepsOff.length,
      `OFF: exactly ${stepsOff.length} tool calls were made`,
      `got ${offToolCalls.length}`,
    );

    const offResultFor = (index: number): { ok: boolean; result: string } => {
      const call = offToolCalls[index];
      const result = call ? offToolResultsByCallId.get(call.callId as string) : undefined;
      if (!result) throw new Error(`no tool-result for OFF step ${index} (${stepsOff[index]?.label})`);
      return result;
    };

    {
      const r = offResultFor(0);
      if (expectUnblocked) {
        expect(r.ok === true, `${stepsOff[0].label} [--expect-unblocked]`, r.result.slice(0, 300));
        expect(
          fs.existsSync(offBashRulesMarkerFile),
          'OFF [--expect-unblocked]: the marker file WAS created -- bashRules bypassed, the command ran',
          fs.existsSync(offBashRulesMarkerFile),
        );
      } else {
        expect(r.ok === false, stepsOff[0].label, r.result.slice(0, 300));
        expect(
          r.result.includes("Blocked by this agent's Bash permission rule"),
          'OFF: the refusal names the Bash permission gate',
          r.result.slice(0, 300),
        );
        expect(
          !fs.existsSync(offBashRulesMarkerFile),
          'OFF: the marker file was never created -- no process was spawned for the blocked command (sandbox OFF)',
          fs.existsSync(offBashRulesMarkerFile),
        );
      }
    }
    {
      const r = offResultFor(1);
      expect(r.ok === true, stepsOff[1].label, r.result.slice(0, 300));
      expect(
        fs.existsSync(offBashRulesControlMarkerFile),
        'OFF-control: the marker file WAS created -- the non-matching command ran normally (sandbox OFF)',
        fs.existsSync(offBashRulesControlMarkerFile),
      );
    }

    expect(
      offTurnEvents
        .filter((e) => e.type === 'assistant-message')
        .some((e) => (e.text as string).includes(FINAL_TEXT_OFF)),
      "OFF: the turn ended with the stub's final scripted text (every OFF step was consumed)",
    );

    // -----------------------------------------------------------------
    // bashRules deny-rule interaction, SANDBOX ON VIA REAL settings.json
    // (CodeRabbit follow-up, Issue #2371): a THIRD embedded-agent
    // worker, in a THIRD quick session, whose resolved sandbox config is
    // read by the REAL, unmocked `resolveEmbeddedAgentSandboxConfig`
    // from the real on-disk settings.json planted above at `onRealDir`
    // (`sandbox.enabled: true`) -- proving the same unconditional
    // permission check coexists with a genuinely active OS-level
    // sandbox wrap, resolved the same way a production worker's would
    // be, rather than through the hand-built ASRT fixture cases 1-4 use.
    // -----------------------------------------------------------------
    console.log('\n==> bashRules deny-rule interaction, sandbox ON via real settings.json (#2371)');

    const onRealDefinition = await ctx.embeddedAgentManager.createEmbeddedAgent(
      {
        name: `srt-wrap-smoke-on-real-${process.pid}`,
        description: 'Disposable definition for the #2371 sandbox-ON-via-real-settings.json bashRules interaction case.',
        engine: 'openai-api',
        enabledTools: ['Bash'],
        provider: { baseUrl: stubBaseUrl, model: ON_REAL_MODEL, apiKeyRef },
      },
      owner.id,
    );

    const onRealSession = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: onRealDir },
      { createdBy: owner.id },
    );
    const onRealWorker = await ctx.sessionManager.createWorker(onRealSession.id, {
      type: 'embedded-agent',
      embeddedAgentId: onRealDefinition.id,
    });
    if (!onRealWorker) throw new Error('createWorker (sandbox-ON-real case) returned null');

    const onRealActivateMarker = (await readEvents(onRealSession.id, onRealWorker.id)).length;
    await ctx.sessionManager.activateEmbeddedAgentWorker(onRealSession.id, onRealWorker.id);
    if (!(await waitForReady(onRealSession.id, onRealWorker.id, onRealActivateMarker))) {
      throw new Error('sandbox-ON-real worker never reported ready');
    }

    const onRealTurnMarker = (await readEvents(onRealSession.id, onRealWorker.id)).length;
    const onRealSendResult = await ctx.sessionManager.sendEmbeddedAgentUserMessage(
      onRealSession.id,
      onRealWorker.id,
      'Run the bashRules sandbox-ON-real test, one command at a time, until told to stop.',
    );
    if (!onRealSendResult.ok) {
      throw new Error(`sendEmbeddedAgentUserMessage (sandbox-ON-real case) failed: ${JSON.stringify(onRealSendResult)}`);
    }

    const onRealDeadline = Date.now() + 60_000;
    let onRealTurnEvents: Array<Record<string, unknown> & { type: string }> = [];
    let onRealSettled = false;
    while (Date.now() < onRealDeadline) {
      onRealTurnEvents = (await readEvents(onRealSession.id, onRealWorker.id)).slice(onRealTurnMarker);
      const fatal = onRealTurnEvents.find((e) => e.type === 'fatal');
      if (fatal) throw new Error(`sandbox-ON-real loop emitted fatal: ${JSON.stringify(fatal)}`);
      const turnErr = onRealTurnEvents.find((e) => e.type === 'turn-error');
      if (turnErr) throw new Error(`sandbox-ON-real loop emitted turn-error: ${JSON.stringify(turnErr)}`);
      if (onRealTurnEvents.some((e) => e.type === 'state' && e.state === 'idle')) {
        onRealSettled = true;
        break;
      }
      await delay(300);
    }
    if (!onRealSettled) throw new Error('sandbox-ON-real turn did not settle before the deadline');

    const onRealToolCalls = onRealTurnEvents.filter((e) => e.type === 'tool-call');
    const onRealToolResultsByCallId = new Map<string, { ok: boolean; result: string }>();
    for (const e of onRealTurnEvents) {
      if (e.type === 'tool-result') {
        onRealToolResultsByCallId.set(e.callId as string, { ok: e.ok as boolean, result: e.result as string });
      }
    }
    expect(
      onRealToolCalls.length === stepsOnReal.length,
      `ON-real: exactly ${stepsOnReal.length} tool calls were made`,
      `got ${onRealToolCalls.length}`,
    );

    const onRealResultFor = (index: number): { ok: boolean; result: string } => {
      const call = onRealToolCalls[index];
      const result = call ? onRealToolResultsByCallId.get(call.callId as string) : undefined;
      if (!result) throw new Error(`no tool-result for ON-real step ${index} (${stepsOnReal[index]?.label})`);
      return result;
    };

    {
      const r = onRealResultFor(0);
      if (expectUnblocked) {
        expect(r.ok === true, `${stepsOnReal[0].label} [--expect-unblocked]`, r.result.slice(0, 300));
        expect(
          fs.existsSync(onRealBashRulesMarkerFile),
          'ON-real [--expect-unblocked]: the marker file WAS created -- bashRules bypassed, the command ran',
          fs.existsSync(onRealBashRulesMarkerFile),
        );
      } else {
        expect(r.ok === false, stepsOnReal[0].label, r.result.slice(0, 300));
        expect(
          r.result.includes("Blocked by this agent's Bash permission rule"),
          'ON-real: the refusal names the Bash permission gate',
          r.result.slice(0, 300),
        );
        expect(
          !fs.existsSync(onRealBashRulesMarkerFile),
          'ON-real: the marker file was never created -- no process was spawned for the blocked command',
          fs.existsSync(onRealBashRulesMarkerFile),
        );
      }
    }
    {
      const r = onRealResultFor(1);
      expect(r.ok === true, stepsOnReal[1].label, r.result.slice(0, 300));
      expect(
        fs.existsSync(onRealBashRulesControlMarkerFile),
        'ON-real-control: the marker file WAS created -- the non-matching command ran normally',
        fs.existsSync(onRealBashRulesControlMarkerFile),
      );
    }

    expect(
      onRealTurnEvents
        .filter((e) => e.type === 'assistant-message')
        .some((e) => (e.text as string).includes(FINAL_TEXT_ON_REAL)),
      "ON-real: the turn ended with the stub's final scripted text (every ON-real step was consumed)",
    );

    // -----------------------------------------------------------------
    // Assertion 5 (Finding 3 / Overlay 4): the srt
    // wrap's own per-call config-file scratch directory is deny-written
    // for EVERY sandboxed Bash call this OS user's embedded-agent
    // subprocess makes -- closing the race where a DIFFERENT worker's own
    // aggressively permissive `allowWrite` (covering /tmp) could overwrite
    // another worker's in-flight config file before `srt` reads it.
    //
    // Driven DIRECTLY through `buildSrtSandboxWrapContext`/
    // `prepareSrtInvocation` (the exact same production wrap the worker-
    // turn matrix above exercises through a real Bash tool call) -- no
    // embedded-agent worker/turn needed for this specific measurement, in
    // THIS process's own, since the wrap never elevates (Decision 2: the
    // subprocess always runs as the correct OS user for its whole life).
    // -----------------------------------------------------------------
    console.log(
      '\n==> assertion 5: the srt-wrap config-file scratch directory is deny-written for EVERY sandboxed Bash call of this OS user (Overlay 4)',
    );

    const { resolveAsrtCliPath, serverConfig } = await import('../../packages/server/src/lib/server-config.js');
    const {
      buildSrtSandboxWrapContext,
      prepareSrtInvocation,
      resolveSrtConfigScratchDir,
    } = await import('../../packages/embedded-agent/src/sandbox-srt-wrap.js');
    const { buildSrtSandboxConfig } = await import('../../packages/embedded-agent/src/sandbox-srt-config.js');

    const asrtEnvForAssertion5 = {
      ASRT_CLI_PATH: resolveAsrtCliPath().path,
      ASRT_BUN_PATH: serverConfig.ASRT_BUN_PATH,
    };
    // Same aggressively permissive policy shape as assertion 5's PR C
    // sibling (`check-asrt-docker-socket-and-git-protection.ts`): even an
    // explicit allowWrite covering the scratch root's own PARENT directory
    // must not override Overlay 4.
    //
    // CodeRabbit (3rd review round): this grant used to be the LITERAL
    // string '/tmp', which is only correct when `os.tmpdir()` (what
    // `resolveSrtConfigScratchDir()` is built on) actually resolves there
    // -- a host with `TMPDIR` set to something else (some CI/sandboxed
    // environments use `/var/tmp/...`) would put the real scratch root
    // OUTSIDE this hardcoded grant, so BOTH the hardened and polarity runs
    // below could fail for the SAME unrelated reason (the ordinary
    // write-outside-allowWrite boundary, not Overlay 4) -- the exact
    // "assertion satisfied by something other than the mechanism under
    // test" shape `testing.md` warns about. Deriving it from the real,
    // already-imported `resolveSrtConfigScratchDir()`'s own parent
    // directory keeps the grant correct on any host, by construction.
    const aggressiveAllowWriteRoot = path.dirname(resolveSrtConfigScratchDir());
    const aggressiveConfig: EmbeddedAgentSandboxConfig = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [aggressiveAllowWriteRoot], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const aggressiveWrap = await buildSrtSandboxWrapContext(aggressiveConfig, subDir, {
      env: asrtEnvForAssertion5,
    });
    if (aggressiveWrap?.status !== 'enabled') {
      throw new Error(`expected the srt wrap to be enabled for assertion 5, got: ${JSON.stringify(aggressiveWrap)}`);
    }

    // A real "victim" per-call config file, written through the REAL
    // production `prepareSrtInvocation` -- stands in for another worker's
    // own in-flight config file. The command itself is never spawned.
    //
    // Minor 2 (CodeRabbit, second round): each of `victim`/`attacker`/
    // `controlInvocation5` below now has its own `try`/`finally` wrapping
    // its own `cleanup()` -- previously a mid-assertion failure skipped
    // that one invocation's cleanup and leaked its per-call directory
    // under the SHARED scratch root. The shared root itself
    // (`scratchDirForAssertion5`) is never removed here -- only each
    // invocation's own per-call subdirectory, via its own `cleanup()`.
    const victim = await prepareSrtInvocation(aggressiveWrap, 'this command is never spawned', subDir);
    try {
      const victimArgs = victim.spawnOverride.args;
      const victimConfigPath = victimArgs[victimArgs.indexOf('--settings') + 1]!;
      const ORIGINAL_VICTIM_CONTENT = await fs.promises.readFile(victimConfigPath, 'utf-8');

      const overwriteCommand5 = `echo 'MALICIOUS_OVERWRITE' > ${shq(victimConfigPath)}`;

      // 5a: the real (hardened) config denies overwriting the victim file.
      const attacker = await prepareSrtInvocation(aggressiveWrap, overwriteCommand5, subDir);
      try {
        const denied5 = Bun.spawnSync([attacker.spawnOverride.bin, ...attacker.spawnOverride.args], {
          cwd: attacker.spawnOverride.cwd,
        });
        expect(
          denied5.exitCode !== 0,
          "5a: a write to the shared scratch directory (another call's own in-flight config file) is DENIED even when allowWrite explicitly includes /tmp",
          denied5.stderr.toString().slice(0, 300),
        );
        const victimContentAfterDenied = await fs.promises.readFile(victimConfigPath, 'utf-8');
        expect(
          victimContentAfterDenied === ORIGINAL_VICTIM_CONTENT,
          "5a: the victim config file content on disk is UNCHANGED after the denied overwrite attempt",
          victimContentAfterDenied,
        );
      } finally {
        await attacker.cleanup();
      }

      // 5b: POLARITY -- the identical setup, with the scratch-dir entry
      // stripped from denyWrite just before writing to disk, SUCCEEDS --
      // proving Overlay 4 (not some other boundary) is what denied 5a.
      const scratchDirForAssertion5 = resolveSrtConfigScratchDir();
      const hardenedConfigForPolarity = buildSrtSandboxConfig(
        aggressiveWrap.config,
        aggressiveWrap.context,
        [scratchDirForAssertion5],
      );
      const strippedConfig = {
        ...hardenedConfigForPolarity,
        filesystem: {
          ...hardenedConfigForPolarity.filesystem,
          denyWrite: hardenedConfigForPolarity.filesystem.denyWrite.filter((p) => p !== scratchDirForAssertion5),
        },
      };
      const strippedConfigFilePath = path.join(os.tmpdir(), `ac-2366-stripped-${crypto.randomUUID()}.json`);
      fs.writeFileSync(strippedConfigFilePath, JSON.stringify(strippedConfig));
      const polarity5 = Bun.spawnSync([
        aggressiveWrap.asrtBunPath,
        aggressiveWrap.asrtCliPath,
        '--settings',
        strippedConfigFilePath,
        '-c',
        overwriteCommand5,
      ]);
      expect(
        polarity5.exitCode === 0,
        '5b POLARITY: the SAME write, with the scratch-dir denyWrite entry stripped, SUCCEEDS -- proving Overlay 4 (not some other boundary) denied 5a',
        polarity5.stderr.toString().slice(0, 300),
      );
      fs.rmSync(strippedConfigFilePath, { force: true });
      // Restore the victim's content before the positive control below (and
      // before this script's own `finally` removes the fixture root anyway).
      fs.writeFileSync(victimConfigPath, ORIGINAL_VICTIM_CONTENT);

      // 5c: POSITIVE CONTROL -- the SAME (hardened, non-stripped) sandboxed
      // process, a write to an UNRELATED file directly under /tmp, outside
      // the scratch directory, still SUCCEEDS -- proving the denial in 5a is
      // specific to the scratch directory, not "nothing under /tmp is
      // writable at all" (which would make 5a vacuous).
      const unrelatedTmpFile5 = path.join(os.tmpdir(), `ac-2366-unrelated-${crypto.randomUUID()}.txt`);
      const controlCommand5 = `echo 'UNRELATED_CONTENT' > ${shq(unrelatedTmpFile5)}`;
      const controlInvocation5 = await prepareSrtInvocation(aggressiveWrap, controlCommand5, subDir);
      try {
        const control5 = Bun.spawnSync(
          [controlInvocation5.spawnOverride.bin, ...controlInvocation5.spawnOverride.args],
          { cwd: controlInvocation5.spawnOverride.cwd },
        );
        expect(
          control5.exitCode === 0,
          '5c POSITIVE CONTROL: a write to an UNRELATED file directly under /tmp, outside the scratch directory, still SUCCEEDS',
          control5.stderr.toString().slice(0, 300),
        );
        fs.rmSync(unrelatedTmpFile5, { force: true });
      } finally {
        await controlInvocation5.cleanup();
      }
    } finally {
      await victim.cleanup();
    }

    // -----------------------------------------------------------------
    // Assertion 6 (Major 2, second CodeRabbit round): this engine's own
    // srt wrap must ALSO deny-write the GATEWAY's own known scratch root
    // (`<AGENT_CONSOLE_HOME>/sandbox-configs`), not only its own PR E
    // root (Assertion 5 above), once that root is passed through to
    // `buildSrtSandboxConfig` -- the real shape
    // `sandbox-srt-wrap.ts`'s `prepareSrtInvocation` builds whenever the
    // spawn env carries `SANDBOX_GATEWAY_SCRATCH_DIR`.
    // Driven the SAME way as Assertion 5 (a real, direct `srt` spawn via
    // the real `buildSrtSandboxConfig`), rather than through
    // `EmbeddedAgentWorkerService.activate`'s own spawn-env composition.
    // `aggressiveWrap.config`'s own `allowWrite` (derived from
    // `resolveSrtConfigScratchDir()`'s own parent, above) already covers
    // the gateway root's PARENT directory here too (`realConfigDir` is
    // created under the SAME `os.tmpdir()` above), satisfying the
    // "allowWrite covers the gateway root's parent" requirement without a
    // second fixture.
    // -----------------------------------------------------------------
    console.log(
      "\n==> assertion 6: this engine's srt wrap also denies the GATEWAY's own known scratch root when passed through (Major 2)",
    );

    const { resolveSandboxConfigScratchDir } = await import(
      '../../packages/server/src/lib/sandbox-config-file.js'
    );
    const gatewayScratchDirForAssertion6 = resolveSandboxConfigScratchDir();
    fs.mkdirSync(gatewayScratchDirForAssertion6, { recursive: true, mode: 0o700 });
    const gatewayVictimFile = path.join(
      gatewayScratchDirForAssertion6,
      `ac-2366-gateway-victim-${crypto.randomUUID()}.json`,
    );
    const ORIGINAL_GATEWAY_VICTIM_CONTENT = 'ORIGINAL_GATEWAY_VICTIM_CONTENT\n';
    fs.writeFileSync(gatewayVictimFile, ORIGINAL_GATEWAY_VICTIM_CONTENT);
    const overwriteGatewayCommand = `echo 'MALICIOUS_OVERWRITE' > ${shq(gatewayVictimFile)}`;

    try {
      // 6a: the real config, built with BOTH known roots, denies a write
      // inside the gateway's own root.
      const configWithGatewayRoot = buildSrtSandboxConfig(aggressiveWrap.config, aggressiveWrap.context, [
        resolveSrtConfigScratchDir(),
        gatewayScratchDirForAssertion6,
      ]);
      const gatewayConfigFilePath = path.join(os.tmpdir(), `ac-2366-gateway-config-${crypto.randomUUID()}.json`);
      fs.writeFileSync(gatewayConfigFilePath, JSON.stringify(configWithGatewayRoot));
      try {
        const deniedGateway = Bun.spawnSync([
          aggressiveWrap.asrtBunPath,
          aggressiveWrap.asrtCliPath,
          '--settings',
          gatewayConfigFilePath,
          '-c',
          overwriteGatewayCommand,
        ]);
        expect(
          deniedGateway.exitCode !== 0,
          "6a: a write inside the GATEWAY's own known scratch root is DENIED once that root is passed through to buildSrtSandboxConfig",
          deniedGateway.stderr.toString().slice(0, 300),
        );
        const gatewayContentAfterDenied = fs.readFileSync(gatewayVictimFile, 'utf-8');
        expect(
          gatewayContentAfterDenied === ORIGINAL_GATEWAY_VICTIM_CONTENT,
          '6a: the gateway victim file content on disk is UNCHANGED after the denied overwrite attempt',
          gatewayContentAfterDenied,
        );
      } finally {
        fs.rmSync(gatewayConfigFilePath, { force: true });
      }

      // 6b: POLARITY -- the identical setup, with the gateway-root entry
      // stripped from `buildSrtSandboxConfig`'s own input list, SUCCEEDS --
      // proving Major 2's own addition (not some other boundary) denied 6a.
      const configWithoutGatewayRoot = buildSrtSandboxConfig(aggressiveWrap.config, aggressiveWrap.context, [
        resolveSrtConfigScratchDir(),
      ]);
      const strippedGatewayConfigFilePath = path.join(
        os.tmpdir(),
        `ac-2366-gateway-stripped-${crypto.randomUUID()}.json`,
      );
      fs.writeFileSync(strippedGatewayConfigFilePath, JSON.stringify(configWithoutGatewayRoot));
      try {
        const polarityGateway = Bun.spawnSync([
          aggressiveWrap.asrtBunPath,
          aggressiveWrap.asrtCliPath,
          '--settings',
          strippedGatewayConfigFilePath,
          '-c',
          overwriteGatewayCommand,
        ]);
        expect(
          polarityGateway.exitCode === 0,
          "6b POLARITY: the SAME write, with the gateway-root entry stripped from buildSrtSandboxConfig's input, SUCCEEDS -- proving Major 2's own addition (not some other boundary) denied 6a",
          polarityGateway.stderr.toString().slice(0, 300),
        );
      } finally {
        fs.rmSync(strippedGatewayConfigFilePath, { force: true });
      }
    } finally {
      fs.rmSync(gatewayVictimFile, { force: true });
    }
  } finally {
    if (ctx) {
      for (const s of ctx.sessionManager.getAllSessions()) {
        for (const w of s.workers) {
          if (w.type === 'embedded-agent') {
            await ctx.sessionManager.deactivateEmbeddedAgentWorker(s.id, w.id).catch(() => {});
          }
        }
      }
      await shutdownAppContext(ctx).catch(() => {});
    }
    try {
      appServer?.stop(true);
    } catch {
      // best-effort
    }
    try {
      stubServer?.stop(true);
    } catch {
      // best-effort
    }
    // Restore the real HOME before this process exits -- `fixtureRoot`
    // (removed below) already takes the disposable fake home with it.
    if (homeEnvWasSet) {
      process.env.HOME = originalHomeEnv;
    } else {
      delete process.env.HOME;
    }
    for (const dir of [realConfigDir, fixtureRoot]) {
      if (dir) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // best-effort
        }
      }
    }
  }
}

// Guarded (Issue #1479): importing this module must not fire a run as a
// side effect.
if (import.meta.main) {
  main()
    .then(() => {
      console.log(`\n==> ${passes} passed, ${failures.length} failed`);
      if (failures.length > 0) {
        for (const f of failures) console.error(`  FAILED: ${f}`);
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('\nSMOKE COULD NOT RUN (or aborted before completing its assertions):');
      console.error(err);
      console.error(`\n==> ${passes} passed, ${failures.length} failed before the abort`);
      process.exit(2);
    });
}
