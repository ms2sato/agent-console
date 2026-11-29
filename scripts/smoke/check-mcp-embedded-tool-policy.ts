#!/usr/bin/env bun
/**
 * Shipping-path smoke for Issue #2324 (#1045 Layer 1): the per-caller MCP
 * tool policy on `run_process` / `write_process_response` / `kill_process` /
 * `list_processes` / `create_conditional_wakeup` / `update_repository`
 * (`packages/server/src/mcp/mcp-tool-policy.ts`, wired into
 * `packages/server/src/mcp/mcp-server.ts`).
 *
 * Architecture: an IN-PROCESS `Hono` app wrapping a real `AppContext` (real
 * SQLite under a disposable `AGENT_CONSOLE_HOME`) and the real
 * `createMcpApp` -- modeled on `check-fatal-incarnation-replacement.ts`, NOT
 * a spawned `bun src/index.ts` child process. The real subprocess here is
 * each embedded-agent worker's own `sh -> bun -> claude` tree, spawned via
 * the real, unmocked `spawnAsUser`/activation path
 * (`EmbeddedAgentWorkerService.activate`) -- that is what makes this a
 * "real child process" smoke in the sense `os-environment-coupling.md`
 * means, even though the HTTP server itself runs in this same process.
 *
 * Single-user mode is sufficient: `EmbeddedAgentWorkerService.activate`
 * mints an MCP bearer token unconditionally for any session with a
 * `createdBy`, with no `AUTH_MODE` gate (confirmed by reading
 * `embedded-agent-worker-service.ts`'s activation Step 5). No elevation, no
 * second OS user, no `disposable-multi-user-home.ts` needed.
 *
 * Two real worktree sessions in one disposable git repository, each with a
 * `claude-sdk` embedded-agent worker (`CLAUDE_SDK_AGENT_ID`, a real
 * `sh -> bun -> claude` subprocess tree):
 *   - A: ordinary -- never calls `set_orchestrator_session`.
 *   - B: activated, then designated as its repository's Orchestrator via a
 *     REAL `/mcp` `tools/call` of `set_orchestrator_session`, driven with
 *     B's own captured bearer token (sessionId omitted, self-resolved).
 *
 * ZERO-BILLING, belt and suspenders:
 *   1. This script never sends a turn to either worker (no
 *      `sendEmbeddedAgentUserMessage` / `sendMessage` call anywhere). Per
 *      `sdk-engine.ts`'s own header comment, `query()` establishes the live
 *      SDK session (and therefore the real `claude` CLI subprocess) exactly
 *      once, at construction -- but the SDK's own `AsyncIterable` streaming
 *      -input mechanism means no provider request is made until a message
 *      is actually pushed onto that stream. Activation alone spawns the
 *      process tree; it does not bill.
 *   2. Independent of (1): every Claude Code / Anthropic auth-related env
 *      var (`CLAUDE_AUTH_ENV_VARS`, `isolated-claude-config.ts`) is stripped
 *      from this script's OWN `process.env` before either worker is
 *      activated (the embedded-agent spawn's `baseEnv` is derived from this
 *      process's env at spawn time, per `getCleanChildProcessEnv()`), and an
 *      isolated, credential-free `CLAUDE_CONFIG_DIR` is seeded and asserted
 *      empty via `assertNoClaudeAuth` BEFORE the `AppContext` (and therefore
 *      any spawn) exists. If (1) is ever wrong, (2) means the subprocess
 *      has no credential to bill with and the run fails loudly (exit 2)
 *      before anything could be charged.
 *
 * Token capture (a deliberate, documented divergence from
 * `check-embedded-agent-elevation.ts`'s header-sniffing middleware): this
 * script wraps `ctx.mcpTokenRegistry.mint` to record every minted
 * identity's token, keyed by `sessionId:workerId` -- the exact pattern
 * `check-fatal-incarnation-replacement.ts` already uses ("Observation seam,
 * not a behaviour change"). This is both simpler and MORE reliable than
 * sniffing a header off a request the worker might make on its own: since
 * this script never sends a turn, there is no guarantee the worker's own
 * loop makes any unprompted `/mcp` call for a middleware to observe. The
 * captured value is the SAME bearer token the worker itself was handed at
 * activation (via its init stdin line), so driving a raw `/mcp` JSON-RPC
 * call with it is exactly "as that worker".
 *
 * One run asserts, against the real `/mcp` route:
 *   - `tools/list`: A's six blocked names are ABSENT; B's and a tokenless
 *     caller's are PRESENT.
 *   - `tools/call` of each of the six blocked tools: A is REFUSED with
 *     `checkEmbeddedToolPolicy`'s exact error text (distinguishing "refused
 *     by policy" from each tool's own "not found"-style failure on a bogus
 *     id); B and a tokenless caller are NOT refused by the policy (B's
 *     `run_process` / `write_process_response` / `kill_process` succeed
 *     outright; a tokenless caller's succeed exactly as before this Issue).
 *   - `create_conditional_wakeup` (+ `delete_conditional_wakeup` cleanup)
 *     and `update_repository` (touching only the harmless `description`
 *     field -- never `setupCommand` / `cleanupCommand` / `pauseCommand` /
 *     `resumeCommand`, so no worktree hook ever fires in this smoke) are
 *     driven end to end for B and a tokenless caller the same way.
 *
 * Registered in `.claude/rules/smoke-verification-server.md`.
 */
import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import {
  seedIsolatedClaudeConfig,
  assertNoClaudeAuth,
  CLAUDE_AUTH_ENV_VARS,
} from './isolated-claude-config.js';
import { createScratchGitRepo, type ScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

class BailError extends Error {}
function bail(message: string): never {
  throw new BailError(message);
}

const failures: string[] = [];
let passes = 0;

function expect(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    console.error(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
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

const EMBEDDED_BLOCKED_TOOL_NAMES = [
  'run_process',
  'write_process_response',
  'kill_process',
  'list_processes',
  'create_conditional_wakeup',
  'update_repository',
];

function refusalText(toolName: string): string {
  return `embedded callers may not call \`${toolName}\` unless designated as this repository's Orchestrator`;
}

async function initializeMcp(baseUrl: string): Promise<string> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-embedded-tool-policy-smoke', version: '1.0.0' } },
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

async function listToolNames(baseUrl: string, mcpSessionId: string, authHeader?: string): Promise<string[]> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': mcpSessionId,
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 3 }),
  });
  const json = (await res.json()) as { result?: { tools?: { name: string }[] } };
  return (json.result?.tools ?? []).map((t) => t.name);
}

async function main(): Promise<void> {
  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), 'agent-console-2324-tool-policy-smoke-'));
  const disposableHome = path.join(scratchRoot, 'home');
  const claudeConfigDir = path.join(scratchRoot, 'claude-config');
  mkdirSync(disposableHome, { recursive: true });
  console.log(`==> scratch root: ${scratchRoot}`);

  let scratchRepo: ScratchGitRepo | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  // Hoisted so `finally` can tear down whatever got activated even when an
  // earlier step throws (e.g. activating B, or a tools/call request)
  // skips the try body's own teardown calls at the bottom entirely.
  let ctx: AppContext | undefined;
  let shutdownAppContextFn: ((context: AppContext) => Promise<void>) | undefined;
  let sessionAId = '';
  let workerAId = '';
  let sessionBId = '';
  let workerBId = '';

  try {
    // -----------------------------------------------------------------
    // Disposable git repository + two worktrees: A (ordinary) and B
    // (will be designated Orchestrator).
    // -----------------------------------------------------------------
    console.log('==> setting up disposable git repository');
    scratchRepo = await createScratchGitRepo({ parentDir: scratchRoot, name: 'repo-' });
    const repoDir = scratchRepo.dir;
    const worktreeADir = path.join(scratchRoot, 'worktree-a');
    const worktreeBDir = path.join(scratchRoot, 'worktree-b');
    await scratchRepo.git(['worktree', 'add', worktreeADir, '-b', 'smoke-branch-a']);
    await scratchRepo.git(['worktree', 'add', worktreeBDir, '-b', 'smoke-branch-b']);

    // -----------------------------------------------------------------
    // Zero-billing, belt and suspenders: isolated CLAUDE_CONFIG_DIR,
    // stripped auth env vars, asserted BEFORE anything is spawned.
    // -----------------------------------------------------------------
    console.log('==> seeding an isolated, credential-free CLAUDE_CONFIG_DIR');
    seedIsolatedClaudeConfig(claudeConfigDir, [worktreeADir, worktreeBDir]);
    for (const name of CLAUDE_AUTH_ENV_VARS) delete process.env[name];
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    try {
      assertNoClaudeAuth(claudeConfigDir, process.env);
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
    console.log('==> confirmed: no Claude Code auth reachable from the isolated config dir or this process env');

    // The port must be settled BEFORE the context is built: the
    // embedded-agent service resolves the MCP base URL it dials from
    // config read at context-creation time (mirrors
    // `check-fatal-incarnation-replacement.ts`).
    const port = getFreePort();
    process.env.AGENT_CONSOLE_HOME = disposableHome;
    process.env.AUTH_MODE = 'none';
    process.env.PORT = String(port);
    process.env.HOST = '127.0.0.1';
    process.env.AGENT_CONSOLE_MCP_AUTH = 'warn';
    process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'warn';

    // Imported AFTER the env above is set: config resolution reads these at module load.
    const { createAppContext, shutdownAppContext } = await import('../../packages/server/src/app-context.ts');
    const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.ts');
    const { createWorktreeWithSession } = await import(
      '../../packages/server/src/services/worktree-creation-service.ts'
    );
    const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.ts');
    const { CLAUDE_SDK_AGENT_ID } = await import('../../packages/server/src/services/embedded-agent-manager.ts');

    shutdownAppContextFn = shutdownAppContext;
    ctx = await createAppContext({ broadcastToApp: () => {} });

    // Token-capture observation seam -- see header comment for why this
    // reads the registry's own mint() rather than sniffing a header off a
    // request the worker might never make.
    const mintedBySession = new Map<string, string>();
    const registry = ctx.mcpTokenRegistry;
    const originalMint = registry.mint.bind(registry);
    registry.mint = ((identity: Parameters<typeof originalMint>[0]) => {
      const token = originalMint(identity);
      mintedBySession.set(`${identity.sessionId}:${identity.workerId}`, token);
      return token;
    }) as typeof registry.mint;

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
    });
    server = Bun.serve({ fetch: mcpApp.fetch, port, hostname: '127.0.0.1' });
    const mcpBaseUrl = `http://127.0.0.1:${server.port}/mcp`;
    console.log(`==> real /mcp served at ${mcpBaseUrl}`);

    const sm = ctx.sessionManager;

    const authUser = ctx.userMode.authenticate(() => undefined);
    if (!authUser) bail('ctx.userMode.authenticate() returned null; single-user mode should always resolve a user');

    const repo = await ctx.repositoryManager.registerRepository(repoDir, { description: '#2324 embedded-tool-policy smoke' });

    console.log('==> creating session A (ordinary) and session B (will be designated Orchestrator)');
    const sessionA = await sm.createSession(
      { type: 'worktree', repositoryId: repo.id, worktreeId: 'smoke-branch-a', locationPath: worktreeADir, embeddedAgentId: CLAUDE_SDK_AGENT_ID },
      { createdBy: authUser.id },
    );
    const workerA = sessionA.workers.find((w) => w.type === 'embedded-agent');
    if (!workerA) bail('session A has no embedded-agent worker');
    sessionAId = sessionA.id;
    workerAId = workerA.id;

    const sessionB = await sm.createSession(
      { type: 'worktree', repositoryId: repo.id, worktreeId: 'smoke-branch-b', locationPath: worktreeBDir, embeddedAgentId: CLAUDE_SDK_AGENT_ID },
      { createdBy: authUser.id },
    );
    const workerB = sessionB.workers.find((w) => w.type === 'embedded-agent');
    if (!workerB) bail('session B has no embedded-agent worker');
    sessionBId = sessionB.id;
    workerBId = workerB.id;

    console.log('==> activating worker A (never calls set_orchestrator_session)');
    await sm.activateEmbeddedAgentWorker(sessionA.id, workerA.id);
    console.log('==> activating worker B');
    await sm.activateEmbeddedAgentWorker(sessionB.id, workerB.id);

    const tokenA = mintedBySession.get(`${sessionA.id}:${workerA.id}`);
    const tokenB = mintedBySession.get(`${sessionB.id}:${workerB.id}`);
    if (!tokenA) bail('no MCP bearer token was captured for worker A');
    if (!tokenB) bail('no MCP bearer token was captured for worker B');
    const authA = `Bearer ${tokenA}`;
    const authB = `Bearer ${tokenB}`;

    const mcpSessionId = await initializeMcp(mcpBaseUrl);

    console.log('\n==> designating B as its repository\'s Orchestrator via the REAL set_orchestrator_session tool');
    const designateRes = await callMcpTool(mcpBaseUrl, mcpSessionId, 'set_orchestrator_session', {}, authB);
    expect(!designateRes.isError, 'set_orchestrator_session (B, self-resolved) succeeds', JSON.stringify(designateRes.data));
    const designateData = designateRes.data as { orchestratorSessionIds?: string[] };
    expect(
      Array.isArray(designateData.orchestratorSessionIds) && designateData.orchestratorSessionIds.includes(sessionB.id),
      'repository orchestratorSessionIds now includes B',
      JSON.stringify(designateData),
    );

    // ===================================================================
    // tools/list: A excluded, B and tokenless included.
    // ===================================================================
    console.log('\n==> tools/list filtering');
    const namesA = await listToolNames(mcpBaseUrl, mcpSessionId, authA);
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(!namesA.includes(toolName), `tools/list (A, non-orchestrator): ${toolName} is ABSENT`, namesA.join(', '));
    }
    const namesB = await listToolNames(mcpBaseUrl, mcpSessionId, authB);
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(namesB.includes(toolName), `tools/list (B, designated Orchestrator): ${toolName} is PRESENT`, namesB.join(', '));
    }
    const namesTokenless = await listToolNames(mcpBaseUrl, mcpSessionId);
    for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
      expect(namesTokenless.includes(toolName), `tools/list (tokenless): ${toolName} is PRESENT (unaffected)`, namesTokenless.join(', '));
    }

    // ===================================================================
    // tools/call: A refused on all six, with the exact policy text,
    // distinguished from each tool's own "not found" failure on a bogus id.
    // ===================================================================
    console.log('\n==> tools/call refusal for A (non-orchestrator embedded caller)');
    const runProcessRefused = await callMcpTool(mcpBaseUrl, mcpSessionId, 'run_process', { command: 'echo hello' }, authA);
    expect(runProcessRefused.isError === true, 'run_process (A) is refused', JSON.stringify(runProcessRefused.data));
    expect(
      (runProcessRefused.data as { error?: string }).error === refusalText('run_process'),
      'run_process (A) refusal text is the exact policy error',
      JSON.stringify(runProcessRefused.data),
    );

    for (const toolName of ['write_process_response', 'kill_process', 'list_processes'] as const) {
      const args = toolName === 'list_processes' ? {} : { processId: 'does-not-exist', content: 'hi' };
      const res = await callMcpTool(mcpBaseUrl, mcpSessionId, toolName, args, authA);
      expect(res.isError === true, `${toolName} (A) is refused`, JSON.stringify(res.data));
      expect(
        (res.data as { error?: string }).error === refusalText(toolName),
        `${toolName} (A) refusal text is the exact policy error (not a "not found" error)`,
        JSON.stringify(res.data),
      );
    }

    const wakeupRefused = await callMcpTool(
      mcpBaseUrl,
      mcpSessionId,
      'create_conditional_wakeup',
      { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
      authA,
    );
    expect(wakeupRefused.isError === true, 'create_conditional_wakeup (A) is refused', JSON.stringify(wakeupRefused.data));
    expect(
      (wakeupRefused.data as { error?: string }).error === refusalText('create_conditional_wakeup'),
      'create_conditional_wakeup (A) refusal text is the exact policy error',
      JSON.stringify(wakeupRefused.data),
    );

    const updateRepoRefused = await callMcpTool(
      mcpBaseUrl,
      mcpSessionId,
      'update_repository',
      { repositoryId: repo.id, description: 'blocked-attempt' },
      authA,
    );
    expect(updateRepoRefused.isError === true, 'update_repository (A) is refused', JSON.stringify(updateRepoRefused.data));
    expect(
      (updateRepoRefused.data as { error?: string }).error === refusalText('update_repository'),
      'update_repository (A) refusal text is the exact policy error',
      JSON.stringify(updateRepoRefused.data),
    );

    // ===================================================================
    // tools/call: B (designated Orchestrator) and a tokenless caller are
    // NOT refused by the policy -- drive run_process -> write_process_response
    // -> kill_process end to end for each.
    // ===================================================================
    async function driveProcessLifecycle(label: string, authHeader: string | undefined, sessionId: string, workerId: string): Promise<void> {
      console.log(`\n==> tools/call end-to-end for ${label}`);
      // `cat` never gets a stdin EOF, so it stays running past run_process's
      // own inline-completion window, and both A and B are `embedded-agent`
      // workers. The naive fix of setting outputMode: 'message' does NOT
      // help here: `process-output-router.ts`'s `deliverProcessContent`
      // routes a notification through `deliverWithRetry` in BOTH 'pty' and
      // 'message' mode (the only difference is whether the full content or
      // a short file-path summary is in that notification's text) -- for an
      // embedded-agent worker, that notification is still delivered as a
      // queued conversation turn either way, which in this
      // credential-stripped smoke would hit a real auth failure inside the
      // `claude` subprocess and could fatal-and-replace the incarnation,
      // minting a fresh MCP bearer token and invalidating `authB` mid-run.
      // The actual fix: feed `cat > /dev/null` instead of plain `cat`, so
      // the write_process_response write below produces ZERO stdout bytes
      // (discarded by the shell before this process's own stdout stream
      // ever sees them) while the process stays alive exactly like plain
      // `cat` (still blocked on stdin, so kill_process below still has a
      // live process to terminate). `deliverProcessContent`'s very first
      // check is `if (content.length === 0) { return; }`, BEFORE the
      // outputMode branch -- so with zero-byte content, no notification of
      // any kind is ever routed, in any outputMode, and the turn-queuing
      // risk is closed rather than just relabeled.
      const started = await callMcpTool(
        mcpBaseUrl,
        mcpSessionId,
        'run_process',
        { command: 'cat > /dev/null', ...(authHeader ? {} : { sessionId, workerId }) },
        authHeader,
      );
      expect(!started.isError, `run_process (${label}) succeeds (not refused by policy)`, JSON.stringify(started.data));
      const processId = (started.data as { processId?: string }).processId;
      if (!processId) bail(`run_process (${label}) returned no processId: ${JSON.stringify(started.data)}`);

      const written = await callMcpTool(mcpBaseUrl, mcpSessionId, 'write_process_response', { processId, content: 'hi' }, authHeader);
      expect(!written.isError, `write_process_response (${label}) succeeds (not refused by policy)`, JSON.stringify(written.data));

      const listed = await callMcpTool(mcpBaseUrl, mcpSessionId, 'list_processes', {}, authHeader);
      expect(!listed.isError, `list_processes (${label}) succeeds (not refused by policy)`, JSON.stringify(listed.data));

      const killed = await callMcpTool(mcpBaseUrl, mcpSessionId, 'kill_process', { processId }, authHeader);
      expect(!killed.isError, `kill_process (${label}) succeeds (not refused by policy)`, JSON.stringify(killed.data));
    }

    await driveProcessLifecycle('B (designated Orchestrator)', authB, sessionB.id, workerB.id);
    await driveProcessLifecycle('tokenless (unaffected)', undefined, sessionA.id, workerA.id);

    async function driveConditionalWakeup(
      label: string,
      authHeader: string | undefined,
      sessionId: string,
      workerId: string,
    ): Promise<void> {
      console.log(`\n==> create_conditional_wakeup end-to-end for ${label}`);
      const created = await callMcpTool(
        mcpBaseUrl,
        mcpSessionId,
        'create_conditional_wakeup',
        {
          intervalSeconds: 30,
          conditionScript: 'true',
          onTrueMessage: 'noop',
          ...(authHeader ? {} : { sessionId, workerId }),
        },
        authHeader,
      );
      expect(!created.isError, `create_conditional_wakeup (${label}) succeeds (not refused by policy)`, JSON.stringify(created.data));
      const wakeupId = (created.data as { wakeupId?: string }).wakeupId;
      if (!wakeupId || typeof wakeupId !== 'string') {
        bail(`create_conditional_wakeup (${label}) returned no wakeupId: ${JSON.stringify(created.data)}`);
      }

      const deleted = await callMcpTool(mcpBaseUrl, mcpSessionId, 'delete_conditional_wakeup', { wakeupId }, authHeader);
      expect(!deleted.isError, `delete_conditional_wakeup (${label}) succeeds`, JSON.stringify(deleted.data));
    }

    async function driveUpdateRepository(label: string, authHeader: string | undefined): Promise<void> {
      console.log(`\n==> update_repository end-to-end for ${label}`);
      const updated = await callMcpTool(
        mcpBaseUrl,
        mcpSessionId,
        'update_repository',
        { repositoryId: repo.id, description: `updated by ${label}` },
        authHeader,
      );
      expect(!updated.isError, `update_repository (${label}) succeeds (not refused by policy)`, JSON.stringify(updated.data));
    }

    await driveConditionalWakeup('B (designated Orchestrator)', authB, sessionB.id, workerB.id);
    await driveConditionalWakeup('tokenless (unaffected)', undefined, sessionA.id, workerA.id);

    await driveUpdateRepository('B (designated Orchestrator)', authB);
    await driveUpdateRepository('tokenless (unaffected)', undefined);
  } finally {
    // Teardown runs here, not at the end of the `try` body above: an
    // earlier throw (activating B, a tools/call request, a `bail(...)`)
    // must still deactivate whichever worker(s) got activated and shut
    // down the AppContext before the scratch root is removed below --
    // each guarded by "if the id/context is set", each wrapped so a
    // cleanup failure is caught and logged, never rethrown, never
    // replacing the original error.
    if (ctx && workerAId) {
      await ctx.sessionManager.deactivateEmbeddedAgentWorker(sessionAId, workerAId).catch((err) => {
        console.warn('  cleanup: deactivate A failed (best-effort):', err);
      });
    }
    if (ctx && workerBId) {
      await ctx.sessionManager.deactivateEmbeddedAgentWorker(sessionBId, workerBId).catch((err) => {
        console.warn('  cleanup: deactivate B failed (best-effort):', err);
      });
    }
    if (ctx && shutdownAppContextFn) {
      await shutdownAppContextFn(ctx).catch((err) => {
        console.warn('  cleanup: shutdownAppContext failed (best-effort):', err);
      });
    }
    if (server) server.stop(true);
    try {
      rmSync(scratchRoot, { recursive: true, force: true });
      console.log(`\n==> cleaned up scratch root: ${scratchRoot}`);
    } catch (err) {
      console.error(`==> WARNING: failed to clean up ${scratchRoot}: ${String(err)}`);
    }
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
    if (err instanceof BailError) {
      console.error(`\nCOULD NOT RUN: ${err.message}`);
      process.exit(2);
    }
    console.error(`SMOKE FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
