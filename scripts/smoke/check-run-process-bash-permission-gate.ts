#!/usr/bin/env bun
/**
 * Shipping-path smoke for Issue #2348 (Layer 2 PR B2): the best-effort Bash
 * permission rule guard `spawnCallerCommand` runs for a terminal-agent
 * caller of the `run_process` MCP tool (`packages/shared/src/utils/
 * bash-permission-matcher.ts`'s `checkBashPermission`, threaded through
 * `CallerCommandContext.bashRules` in `packages/server/src/services/
 * caller-command-execution.ts`, wired into the `run_process` handler in
 * `packages/server/src/mcp/mcp-server.ts`).
 *
 * THIS IS NOT A SECURITY BOUNDARY, and this smoke never claims it is: it is
 * a best-effort string-matching guard that mirrors a terminal agent's own
 * `claude` CLI Bash permission check, with the same documented limitations
 * (see `bash-permission-matcher.ts`'s header). The real enforcement
 * boundary is the OS-level sandbox (ASRT, Layer 2 PR C onward), unrelated
 * to this smoke.
 *
 * Architecture: an IN-PROCESS `Hono` app wrapping a real `AppContext` and
 * the real `createMcpApp` -- modeled on `check-mcp-embedded-tool-policy.ts`
 * (the MCP-call-driving half) and `check-shared-account-binding.ts` (the
 * explicit `MultiUserMode` injection half). `createTestContext()` defaults
 * to `SingleUserMode` (every PTY spawns unelevated, as the server process's
 * own OS user) UNLESS a `MultiUserMode` instance is explicitly supplied via
 * `overrides.userMode` -- this script constructs one itself, the same way
 * `check-shared-account-binding.ts`'s header documents, so the real
 * elevated-login-shell boundary is actually exercised when a `<target-user>`
 * argument differs from the invoking OS user.
 *
 * `process.env.AUTH_MODE = 'multi-user'` is required independently of
 * which `<target-user>` is given: `WorkerManager.activateAgentWorkerPty`
 * only mints an MCP bearer token for an agent-type (terminal) PTY worker
 * when `isMultiUserAuthMode()` is true AND `params.createdByUserId` is set
 * AND an `mcpTokenRegistry` is present (`worker-manager.ts`, around
 * `isMultiUserAuthMode()`'s call site). `isMultiUserAuthMode()` reads
 * `process.env.AUTH_MODE` at CALL time, so the assignment just needs to
 * happen before worker activation, not before every import -- this script
 * sets it before any dynamically-imported module runs, matching the
 * convention every sibling elevation smoke uses for modules that DO cache
 * config at import time.
 *
 * The terminal-agent caller's worktree session runs a plain, registered
 * custom agent (`commandTemplate: 'cat # {{prompt}}'`, the same
 * `check-inbound-webhook-routing.ts` pattern) -- never the real `claude`
 * CLI, so no trust-dialog seeding and no billing risk for that worker. Its
 * bearer token is captured the same way `check-mcp-embedded-tool-policy.ts`
 * does: wrapping `ctx.mcpTokenRegistry.mint` (an observation seam, not a
 * behaviour change), keyed by `sessionId:workerId`.
 *
 * **FREE AND DETERMINISTIC -- no `claude` CLI turn is ever sent to either
 * worker.** The terminal worker's agent is the plain `cat` command above.
 * The regression-control worker (assertion 3) is a real `claude-sdk`
 * embedded-agent worktree worker, spawned the same zero-billing way
 * `check-mcp-embedded-tool-policy.ts` spawns its own: every Claude Code /
 * Anthropic auth-related environment variable is stripped from this
 * script's own `process.env` before activation, and an isolated,
 * credential-free `CLAUDE_CONFIG_DIR` is seeded and asserted via
 * `assertNoClaudeAuth` before the `AppContext` -- and therefore any spawn
 * -- exists. No turn is ever sent to it either; activation alone spawns the
 * process tree without billing (per `sdk-engine.ts`'s own header comment,
 * confirmed by `check-mcp-embedded-tool-policy.ts`'s identical reasoning).
 *
 * One run asserts, against the real `/mcp` route, for a terminal-agent
 * caller whose worktree carries a REAL, on-disk `.claude/settings.json`
 * with a planted `permissions.deny` Bash rule (read through the real,
 * unmocked `resolveEmbeddedAgentSandboxConfig` -- not the
 * `resolveEmbeddedAgentSandboxConfigFn` DI seam, which this smoke exercises
 * only in its polarity mode below):
 *
 *   1. A command matching the planted deny rule is rejected with the
 *      documented `BashPermissionDeniedError` shape
 *      (`{success:false,error:"Blocked by this agent's Bash permission
 *      rule ..."}`), returned as a successful MCP call (not an
 *      MCP-protocol-level error) -- a policy decision, not a tool failure.
 *   2. (Positive control, same run) A command that does NOT match any rule
 *      succeeds normally -- the gate only blocks what it is told to block.
 *   3. (Regression control) An embedded-agent caller, in the same run,
 *      calling `run_process` is STILL unconditionally refused by the
 *      PRE-EXISTING `#2324` `checkEmbeddedToolPolicy` gate, with that
 *      gate's own exact refusal text -- proving this PR's new Bash-rule
 *      gate is never even reached for an embedded caller (the policy check
 *      at the top of the handler runs first and short-circuits).
 *
 * **Polarity mode**: `bun scripts/smoke/check-run-process-bash-permission-gate.ts
 * [<target-user>] -- --expect-unblocked` overrides `createMcpApp`'s
 * `resolveEmbeddedAgentSandboxConfigFn` DI seam (the SAME seam production
 * exposes specifically so a test can bypass the real settings.json
 * resolution) to always return empty `bashRules` regardless of the real,
 * on-disk file this script just planted, then re-runs the SAME
 * deny-matching command from assertion 1 and asserts it now SUCCEEDS. This
 * is chosen over a scratch revert of `spawnCallerCommand`'s gate (the
 * Issue's alternative) because it is simpler and equally faithful: with
 * `bashRules` resolved to empty arrays, `checkBashPermission` has nothing
 * to match against, so the gate still runs but can never block -- the same
 * observable effect as forcing `context.bashRules` to `null`, reached
 * through the one seam production already built for exactly this purpose.
 * A run that still blocks under this override is reported as a polarity
 * failure, confirming the apparatus actually reaches the defect before
 * trusting a green run (`workflow.md`'s "a check's existence is not its
 * detection power").
 *
 * Usage:
 *   bun scripts/smoke/check-run-process-bash-permission-gate.ts [<target-user>] [-- --expect-unblocked]
 *
 * `<target-user>` is optional; omitted (or equal to the invoking OS user)
 * runs in degenerate same-user mode, which still exercises the full gate
 * pipeline -- settings.json resolution, the matcher, the thrown error, the
 * handler's catch -- except the actual cross-user elevation boundary.
 *
 * Exit codes: 0 all assertions passed; 1 an assertion failed; 2 bad usage
 * or the smoke could not run (setup failure before any assertion ran).
 *
 * Registered in `.claude/rules/smoke-verification-server.md`.
 */
import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
// `@agent-console/shared` is not resolvable as a bare specifier from a
// root-level script (only workspace packages get a `node_modules/
// @agent-console/shared` symlink from `bun install`) -- imported here by its
// actual source path instead, same convention as
// `check-webhook-issue-label-routing.ts`'s identical note.
import type { EmbeddedAgentSandboxConfig } from '../../packages/shared/src/utils/embedded-agent-sandbox-settings.ts';
import {
  seedIsolatedClaudeConfig,
  assertNoClaudeAuth,
  CLAUDE_AUTH_ENV_VARS,
} from './isolated-claude-config.js';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

class BailError extends Error {}
function bail(message: string): never {
  throw new BailError(message);
}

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

/** Find a free TCP port by letting the OS assign one, then releasing it. */
function getFreePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response('') });
  const { port } = s;
  s.stop(true);
  if (port === undefined) bail('Bun.serve() with port: 0 unexpectedly returned no port');
  return port;
}

async function initializeMcp(baseUrl: string): Promise<string> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'run-process-bash-permission-gate-smoke', version: '1.0.0' },
      },
      id: 1,
    }),
  });
  const mcpSessionId = res.headers.get('mcp-session-id') ?? '';
  await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': mcpSessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return mcpSessionId;
}

interface McpToolResult {
  isError: boolean;
  data: unknown;
}

async function callMcpTool(
  baseUrl: string,
  mcpSessionId: string,
  name: string,
  args: Record<string, unknown>,
  authHeader?: string,
): Promise<McpToolResult> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': mcpSessionId,
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 2 }),
  });
  const json = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  const text = json.result?.content?.[0]?.text;
  if (!text) bail(`MCP tool ${name} returned no text content: ${JSON.stringify(json)}`);
  return { isError: json.result?.isError === true, data: JSON.parse(text) };
}

/**
 * The deny pattern uses the documented `:*` trailing-wildcard sugar (prefix
 * match) so the planted rule and the command below are both easy to read
 * and the matcher's exact behaviour (see `bash-permission-matcher.ts`'s
 * `compilePattern`) is easy to predict precisely.
 */
const DENY_PATTERN_PREFIX = 'echo SMOKE_DENY_MARKER';
const DENIED_COMMAND = `${DENY_PATTERN_PREFIX} hello`;
const ALLOWED_COMMAND = 'echo smoke-allowed-ok';
const FIXTURE_TIMEOUT_MS = 30_000;

function buildSettingsJson(): string {
  return JSON.stringify({ permissions: { deny: [`Bash(${DENY_PATTERN_PREFIX}:*)`] } });
}

/**
 * The exact text `BashPermissionDeniedError`'s constructor composes
 * (`caller-command-execution.ts`). `DENIED_COMMAND` has no `&&`/`;`/`|`
 * operators and no recognized leading wrapper word, so `matchBashRules`
 * neither splits it nor strips anything -- the matched subcommand is the
 * command text verbatim.
 */
function expectedBlockedMessage(subcommand: string): string {
  return `Blocked by this agent's Bash permission rule "${DENY_PATTERN_PREFIX}:*" (deny). Matched subcommand: "${subcommand}"`;
}

/**
 * Writes the real `.claude/settings.json` deny-rule fixture into
 * `worktreePath`, as a single-line script passed directly as `runAsUser`'s
 * `command` (never `sh -s` on stdin -- `.claude/rules/elevation-helpers.md`
 * "Do not carry a script as `sh -s` on stdin"). `worktreePath` is always a
 * path this smoke's own `git worktree add` produced (letters, digits,
 * dashes, slashes), safe unquoted inside single quotes.
 */
function buildSettingsFixtureScript(worktreePath: string): string {
  return [
    'set -e',
    `mkdir -p '${worktreePath}/.claude'`,
    `printf '%s' '${buildSettingsJson()}' > '${worktreePath}/.claude/settings.json'`,
    '',
  ].join('\n');
}

/** True iff `data` has the shape `spawnCallerCommand`'s gate produces on a block: `{success:false, error:string}`. */
function isBlockedResult(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as Record<string, unknown>).success === false &&
    typeof (data as Record<string, unknown>).error === 'string'
  );
}

/** A `resolveEmbeddedAgentSandboxConfigFn` override for polarity mode: always resolves to empty `bashRules`, bypassing the real on-disk settings.json this script planted. */
async function emptyRulesOverride(): Promise<EmbeddedAgentSandboxConfig> {
  return {
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

const EMBEDDED_REFUSAL_TEXT =
  "embedded callers may not call `run_process` unless designated as this repository's Orchestrator";

async function main(): Promise<void> {
  // Ad-hoc invocation inherits cwd from the caller; neutralize before any
  // elevated spawn (same convention as every sibling elevation smoke).
  process.chdir('/');

  const rawArgs = process.argv.slice(2).filter((a) => a !== '--');
  const expectUnblocked = rawArgs.includes('--expect-unblocked');
  const targetUserArg = rawArgs.find((a) => !a.startsWith('--'));

  // CRITICAL ordering: must be set before any module that transitively
  // reads `serverConfig.AUTH_MODE` at module-load time is evaluated --
  // every dynamic import below runs after this assignment.
  process.env.AUTH_MODE = 'multi-user';

  // `os.userInfo()` can report 'unknown' under `docker compose exec --user`
  // (see `check-shared-account-binding.ts`'s identical note); `id -un` is
  // the reliable source here.
  const idResult = Bun.spawnSync(['id', '-un']);
  const invokingUsername = idResult.exitCode === 0 ? idResult.stdout.toString().trim() : os.userInfo().username;
  const terminalUser = targetUserArg ?? invokingUsername;
  const degenerate = terminalUser === invokingUsername;
  if (degenerate) {
    console.warn(
      `  WARN  target user '${terminalUser}' equals the server-process user; its elevation will bypass the` +
        ' elevated login shell (degenerate same-user mode). This still exercises the full gate pipeline --' +
        ' settings.json resolution, the matcher, the thrown error, the handler catch -- except the actual' +
        ' cross-user elevation boundary.',
    );
  }

  let disposableHome: string | undefined;
  let prevUmask: number | undefined;
  let scratchRoot: string | undefined;
  let ctx: AppContext | undefined;
  let shutdownAppContextFn: ((context: AppContext) => Promise<void>) | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let repoDir = '';
  let terminalWorktreePath = '';
  let embeddedSessionId = '';
  let embeddedWorkerId = '';

  try {
    const homeResult = await createDisposableMultiUserHome('ac-2348-bash-gate-smoke-');
    if (!homeResult.ok) {
      bail(
        `cannot build a disposable AGENT_CONSOLE_HOME satisfying the multi-user data-root 2775 contract: ${homeResult.reason}`,
      );
    }
    disposableHome = homeResult.path;
    prevUmask = homeResult.prevUmask;
    process.env.AGENT_CONSOLE_HOME = disposableHome;

    scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'ac-2348-bash-gate-smoke-'));
    // `mkdtemp` creates this directory mode 0700 (owner-only). A real
    // `<target-user>` that differs from the invoking user cannot traverse
    // it at all, however permissive `repoDir`'s own descendants are made
    // below -- a `chmod -R` on the repository never reaches this shared
    // ancestor. Traverse-only (CodeRabbit, PR #2351): the `+x` bit lets any
    // user `cd` through by name; it grants no read/write and does not
    // expose `claudeConfigDir`'s own contents, which keep whatever
    // (private) mode `seedIsolatedClaudeConfig` gives them below. Harmless
    // in degenerate (same-user) mode.
    await chmod(scratchRoot, 0o711);
    const claudeConfigDir = path.join(scratchRoot, 'claude-config');
    const embeddedWorktreePath = path.join(scratchRoot, 'worktree-embedded');
    console.log(`==> scratch root: ${scratchRoot}`);
    console.log(`==> disposable home: ${disposableHome}`);

    // Imported AFTER AUTH_MODE is set: config resolution reads it at module load.
    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    const { createWorktreeWithSession } = await import(
      '../../packages/server/src/services/worktree-creation-service.js'
    );
    const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');
    const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');
    const { MultiUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { lookupOsUser } = await import('../../packages/server/src/services/os-user-lookup.js');
    const { runAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');
    const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
    const { CLAUDE_SDK_AGENT_ID } = await import('../../packages/server/src/services/embedded-agent-manager.js');

    shutdownAppContextFn = shutdownAppContext;

    // `MultiUserMode.create`'s `userRepository` argument is a Q13 recorded
    // proxy (pre-pr-completeness.md): a throwaway, unshared, in-memory
    // database, substituted because `MultiUserMode.create` only reads it
    // inside `.login()` (never called here -- this script never
    // authenticates via that path), never inside `spawnSudoPty`'s argv
    // construction or the elevated spawn itself, both of which use the
    // real, shared `bunPtyProvider`.
    const multiUserModeUserRepoDb = await createDatabaseForTest();
    const multiUserMode = await MultiUserMode.create(bunPtyProvider, new SqliteUserRepository(multiUserModeUserRepoDb));

    // `createTestContext()` defaults to `SingleUserMode` unless `overrides.userMode`
    // supplies a `MultiUserMode` instance (see this script's header comment
    // and `check-shared-account-binding.ts`'s identical finding) -- without
    // this, the terminal worker's PTY would spawn unelevated regardless of
    // `<target-user>`.
    ctx = await createTestContext({ userMode: multiUserMode });

    // Token-capture observation seam -- same pattern as
    // `check-mcp-embedded-tool-policy.ts`'s header comment: reads the
    // registry's own `mint()` rather than sniffing a header off a request a
    // worker might never make on its own.
    const mintedBySession = new Map<string, string>();
    const registry = ctx.mcpTokenRegistry;
    const originalMint = registry.mint.bind(registry);
    registry.mint = ((identity: Parameters<typeof originalMint>[0]) => {
      const token = originalMint(identity);
      mintedBySession.set(`${identity.sessionId}:${identity.workerId}`, token);
      return token;
    }) as typeof registry.mint;

    console.log('==> resolving real OS user rows for the terminal-agent and embedded-agent callers');
    const terminalOsUser = await lookupOsUser(terminalUser);
    if (!terminalOsUser) bail(`could not resolve OS user '${terminalUser}' via lookupOsUser`);
    const terminalAuthUser = await ctx.userRepository.upsertByOsUid(
      terminalOsUser.uid,
      terminalUser,
      terminalOsUser.homeDir,
    );

    // The regression-control (embedded) worker is always owned by the
    // INVOKING user -- its elevation boundary is irrelevant to this PR, and
    // keeping it unelevated avoids propagating the isolated Claude config
    // across a real OS user boundary.
    const embeddedOsUser = await lookupOsUser(invokingUsername);
    if (!embeddedOsUser) bail(`could not resolve OS user '${invokingUsername}' via lookupOsUser`);
    const embeddedAuthUser = await ctx.userRepository.upsertByOsUid(
      embeddedOsUser.uid,
      invokingUsername,
      embeddedOsUser.homeDir,
    );

    console.log('==> seeding an isolated, credential-free CLAUDE_CONFIG_DIR for the embedded regression control');
    seedIsolatedClaudeConfig(claudeConfigDir, [embeddedWorktreePath]);
    for (const name of CLAUDE_AUTH_ENV_VARS) delete process.env[name];
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    try {
      assertNoClaudeAuth(claudeConfigDir, process.env);
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
    console.log('==> confirmed: no Claude Code auth reachable from the isolated config dir or this process env');

    const port = getFreePort();
    const mcpApp = createMcpApp({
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
      broadcastToApp: () => {},
      fetchPullRequestUrl: ctx.fetchPullRequestUrl,
      findOpenPullRequest: ctx.findOpenPullRequest,
      mcpTokenRegistry: ctx.mcpTokenRegistry,
      mcpAuthMode: 'warn',
      ...(expectUnblocked ? { resolveEmbeddedAgentSandboxConfigFn: emptyRulesOverride } : {}),
    });
    server = Bun.serve({ fetch: mcpApp.fetch, port, hostname: '127.0.0.1' });
    const mcpBaseUrl = `http://127.0.0.1:${server.port}/mcp`;
    console.log(`==> real /mcp served at ${mcpBaseUrl}`);

    console.log('==> setting up a disposable git repository and a plain custom agent (no claude CLI, no billing)');
    const scratchRepo = await createScratchGitRepo({ parentDir: path.join(scratchRoot, 'repo-parent'), name: 'repo-' });
    repoDir = scratchRepo.dir;
    // `git worktree add`, elevated as `terminalUser`, must read objects and
    // write `.git/worktrees/`; group access only, never world-writable.
    Bun.spawnSync(['chmod', '-R', 'g+rwX', repoDir]);
    const repo = await ctx.repositoryManager.registerRepository(repoDir, {
      description: '#2348 run_process Bash permission gate smoke',
    });
    const customAgent = await ctx.agentManager.registerAgent({
      name: 'Smoke cat agent',
      commandTemplate: 'cat # {{prompt}}',
    });

    console.log(`==> creating the terminal-agent worktree session as '${terminalUser}' (elevated: ${!degenerate})`);
    const terminalResult = await createWorktreeWithSession(
      {
        repoPath: repo.path,
        repoId: repo.id,
        branch: 'smoke-branch-terminal',
        baseBranch: 'main',
        useRemote: false,
        agentId: customAgent.id,
        autoStartSession: true,
        context: { createdBy: terminalAuthUser.id },
        requestUsername: terminalUser,
      },
      ctx.sessionManager,
      ctx.worktreeService,
    );
    if (!terminalResult.success || !terminalResult.worktree || !terminalResult.session) {
      bail(`terminal worktree/session creation failed: ${terminalResult.error}`);
    }
    terminalWorktreePath = terminalResult.worktree.path;
    const terminalSession = terminalResult.session;
    const terminalWorker = terminalSession.workers.find((w) => w.type === 'agent');
    if (!terminalWorker) bail('terminal session has no agent-type worker');

    const terminalToken = mintedBySession.get(`${terminalSession.id}:${terminalWorker.id}`);
    if (!terminalToken) {
      bail(
        'no MCP bearer token was captured for the terminal-agent worker -- the multi-user mint gate' +
          ' (isMultiUserAuthMode() && createdByUserId && mcpTokenRegistry) did not fire',
      );
    }
    const terminalAuth = `Bearer ${terminalToken}`;

    console.log(`==> planting a real .claude/settings.json deny rule in the terminal worktree (elevated: ${!degenerate})`);
    const fixtureResult = await runAsUser({
      username: terminalUser,
      command: buildSettingsFixtureScript(terminalWorktreePath),
      cwd: '/',
      timeoutMs: FIXTURE_TIMEOUT_MS,
    });
    if (fixtureResult.timedOut || fixtureResult.exitCode !== 0) {
      bail(
        `planting the settings.json fixture failed: exit=${fixtureResult.exitCode} ` +
          `timedOut=${fixtureResult.timedOut} stderr=${fixtureResult.stderr}`,
      );
    }

    const mcpSessionId = await initializeMcp(mcpBaseUrl);

    if (expectUnblocked) {
      console.log(
        '\n==> POLARITY MODE (--expect-unblocked): resolveEmbeddedAgentSandboxConfigFn overridden to always' +
          ' return empty bashRules, bypassing the real settings.json this smoke just planted',
      );
      const res = await callMcpTool(mcpBaseUrl, mcpSessionId, 'run_process', { command: DENIED_COMMAND }, terminalAuth);
      expect(
        !isBlockedResult(res.data),
        'POLARITY: the same deny-matching command SUCCEEDS once the resolver is overridden to empty rules (confirms the apparatus reaches the gate)',
        res.data,
      );
      const polarityData = res.data as { exited?: boolean; exitCode?: number };
      expect(
        polarityData.exited === true && polarityData.exitCode === 0,
        'POLARITY: the command actually ran to completion (not merely "not blocked")',
        res.data,
      );
    } else {
      console.log('\n==> assertion 1: a command matching the planted deny rule is rejected with the documented error shape');
      const denied = await callMcpTool(mcpBaseUrl, mcpSessionId, 'run_process', { command: DENIED_COMMAND }, terminalAuth);
      const deniedData = denied.data as { success?: boolean; error?: string };
      expect(
        deniedData.success === false && typeof deniedData.error === 'string',
        'run_process (terminal, deny match) returns the structured {success:false,error} shape',
        denied.data,
      );
      expect(
        deniedData.error === expectedBlockedMessage(DENIED_COMMAND),
        "run_process (terminal, deny match) error text matches BashPermissionDeniedError's documented shape exactly",
        deniedData.error,
      );
      expect(
        denied.isError !== true,
        'run_process (terminal, deny match) is a successful MCP call carrying a policy decision, not an MCP-protocol error',
        denied,
      );

      console.log('\n==> assertion 2 (positive control, same run): a command NOT matching any rule succeeds normally');
      const allowed = await callMcpTool(mcpBaseUrl, mcpSessionId, 'run_process', { command: ALLOWED_COMMAND }, terminalAuth);
      expect(!isBlockedResult(allowed.data), 'run_process (terminal, no match) is NOT blocked', allowed.data);
      const allowedData = allowed.data as { exited?: boolean; exitCode?: number };
      expect(
        allowedData.exited === true && allowedData.exitCode === 0,
        'run_process (terminal, no match) actually ran to completion',
        allowed.data,
      );

      console.log(
        "\n==> assertion 3 (regression control): an embedded-agent caller is STILL unconditionally blocked by #2324, unaffected by this PR",
      );
      console.log('==> setting up a claude-sdk embedded-agent worktree + worker (zero billing, never sends a turn)');
      await scratchRepo.git(['worktree', 'add', embeddedWorktreePath, '-b', 'smoke-branch-embedded']);
      const embeddedSession = await ctx.sessionManager.createSession(
        {
          type: 'worktree',
          repositoryId: repo.id,
          worktreeId: 'smoke-branch-embedded',
          locationPath: embeddedWorktreePath,
          embeddedAgentId: CLAUDE_SDK_AGENT_ID,
        },
        { createdBy: embeddedAuthUser.id },
      );
      const embeddedWorker = embeddedSession.workers.find((w) => w.type === 'embedded-agent');
      if (!embeddedWorker) bail('embedded session has no embedded-agent worker');
      embeddedSessionId = embeddedSession.id;
      embeddedWorkerId = embeddedWorker.id;

      await ctx.sessionManager.activateEmbeddedAgentWorker(embeddedSessionId, embeddedWorkerId);
      const embeddedToken = mintedBySession.get(`${embeddedSessionId}:${embeddedWorkerId}`);
      if (!embeddedToken) bail('no MCP bearer token was captured for the embedded-agent worker');
      const embeddedAuth = `Bearer ${embeddedToken}`;

      const embeddedRefused = await callMcpTool(
        mcpBaseUrl,
        mcpSessionId,
        'run_process',
        { command: 'echo irrelevant' },
        embeddedAuth,
      );
      expect(embeddedRefused.isError === true, 'run_process (embedded caller) is refused', embeddedRefused.data);
      expect(
        (embeddedRefused.data as { error?: string }).error === EMBEDDED_REFUSAL_TEXT,
        "run_process (embedded caller) refusal text is #2324's exact policy error -- this PR's gate is never reached",
        embeddedRefused.data,
      );
    }
  } catch (err) {
    if (err instanceof BailError) {
      console.error(`\nCOULD NOT RUN: ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(`SMOKE FAILED (uncaught): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exitCode = 2;
    }
  } finally {
    // Teardown runs here, not at the end of the `try` body: an earlier
    // throw (fixture planting, a tools/call request, a `bail(...)`) must
    // still deactivate whichever worker(s) got activated, remove the
    // elevated worktree, and shut down the AppContext before the scratch
    // directories are removed below -- each guarded by "if the id/context
    // is set", each wrapped so a cleanup failure is caught and logged,
    // never rethrown, never replacing the original error.
    if (ctx && embeddedWorkerId) {
      await ctx.sessionManager.deactivateEmbeddedAgentWorker(embeddedSessionId, embeddedWorkerId).catch((err) => {
        console.warn('  cleanup: deactivate embedded worker failed (best-effort):', err);
      });
    }
    if (ctx && repoDir && terminalWorktreePath) {
      await ctx.worktreeService.removeWorktree(repoDir, terminalWorktreePath, true, terminalUser).catch((err) => {
        console.warn('  cleanup: remove terminal worktree failed (best-effort):', err);
      });
    }
    if (ctx && shutdownAppContextFn) {
      await shutdownAppContextFn(ctx).catch((err) => {
        console.warn('  cleanup: shutdownAppContext failed (best-effort):', err);
      });
    }
    if (server) server.stop(true);
    if (prevUmask !== undefined) process.umask(prevUmask);
    if (scratchRoot) {
      await rm(scratchRoot, { recursive: true, force: true }).catch((err) => {
        console.warn(`  cleanup: failed to remove scratch root ${scratchRoot}: ${String(err)}`);
      });
    }
    if (disposableHome) {
      await rm(disposableHome, { recursive: true, force: true }).catch((err) => {
        console.warn(`  cleanup: failed to remove disposable home ${disposableHome}: ${String(err)}`);
      });
    }
  }

  if (process.exitCode === 2) {
    process.exit(2);
  }
  console.log();
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log(`PASSED: ${passes} assertion(s) passed`);
  process.exit(0);
}

// Guarded (Issue #1479): importing this module must not fire a run as a
// side effect. `import.meta.main` is false for an importer, true only when
// this file is the entry point.
if (import.meta.main) {
  main().catch((err) => {
    console.error(`SMOKE FAILED (uncaught): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
