#!/usr/bin/env bun
/**
 * Shipping-path E2E for the `pause_session` / `resume_session` MCP tools
 * (Issue #2315): real `/mcp` JSON-RPC calls against a real disposable
 * server, driving the real `SessionManager.pauseSession` /
 * `SessionManager.resumeSession` through the real authorization gate
 * (`checkCallerOwnsSession` + `checkPauseResumeRelationship`).
 *
 * FREE AND DETERMINISTIC -- no `claude` CLI turn, no provider key, no LLM
 * call anywhere in this path. Every PTY this script spawns (parent P,
 * child C, unrelated U) is a real interactive `claude-code-builtin` shell
 * with no prompt ever sent (the trust-dialog bypass below is needed only
 * because a real PTY is spawned at all, not because a turn runs on it).
 *
 * Modeled on `check-webhook-issue-label-routing.ts`: a real disposable
 * server booted as a REAL CHILD PROCESS (not an in-process `import()`),
 * a real disposable git repository with real `git worktree add`
 * worktrees, an isolated `CLAUDE_CONFIG_DIR` trust-dialog bypass, and real
 * `/mcp` JSON-RPC calls over plain `fetch` against that child process --
 * never the in-process `callTool` test helper.
 *
 * ============================================================================
 * WHAT THIS SCRIPT VERIFIES (one run, in order)
 * ============================================================================
 *
 *   1. `pause_session` called from U (unrelated) targeting C is refused;
 *      C stays live (positive control: `get_session_status` on C still
 *      shows a worker).
 *   2. `pause_session` called from P (C's parent) targeting C returns
 *      `changed: true`; C's `sessions` row has `paused_at` set and
 *      `server_pid` NULL (direct read-only SQLite read); `list_sessions`
 *      without `includePaused` no longer lists C; `list_sessions` with
 *      `includePaused: true` lists C with `pausedAt` present.
 *   3. `send_session_message` from P to the now-paused C succeeds, and
 *      exactly one new `deferred_worker_notifications` row exists for C
 *      (baseline-relative, scoped by session and worker id).
 *   4. `resume_session` called from U targeting C is refused; C's row is
 *      still paused (unchanged).
 *   5. `resume_session` called from P targeting C returns `changed: true`;
 *      C's row now has `paused_at` NULL; C's worker output file gains the
 *      paused-digest notification text (matched on the `[internal:paused-
 *      digest]` tag specifically, never "the file grew" -- see the
 *      baseline-stability wait below, which guards against the exact
 *      false-failure mode `smoke-verification-server.md`'s Scenario 4b
 *      entry documents: a late flush of an EARLIER write landing after a
 *      naively-taken baseline).
 *   6. A second `resume_session` call from P returns `changed: false` (C
 *      is already active; `sessionManager.resumeSession` is not called a
 *      second time -- the tool's own idempotency check, not a race).
 *   7. C is paused again, then `remove_worktree` is called on it with
 *      `force: true` (Issue #2316): the call succeeds, C's `sessions` row
 *      is gone (direct read-only SQLite read), C's worktree directory no
 *      longer exists on disk, and `get_session_status` on C afterward
 *      answers not found. `force: true` skips the open-PR precheck
 *      entirely (`openPrCheck: 'skipped-force'`) -- the scratch repository
 *      has no remote, so the precheck's `gh pr list` call could not run
 *      anyway.
 *   8. U is paused via the REST route (`POST /api/sessions/:id/pause`),
 *      then `close_session` is called on it (Issue #2316): the row is
 *      gone, and U's worktree directory on disk still exists (close_session
 *      never touches the worktree).
 *
 *   SCENARIOS 7 and 8 first give the session a message file, a timer, a
 *   conditional wakeup and a `run_process` `sleep`, then pause it, then
 *   delete it, and assert that none of them survives: `list_timers` and the
 *   `timers` table are empty for it, the wakeup cannot be deleted any more,
 *   the `sleep` pid is dead and the message directory is gone.
 *
 * ============================================================================
 * WHAT IS REAL HERE
 * ============================================================================
 *
 *   - a real disposable server process (`bun packages/server/src/index.ts`),
 *     booted exactly as `bun run dev` would, under a disposable
 *     `AGENT_CONSOLE_HOME`;
 *   - a real disposable git repository with real `git worktree add`
 *     worktrees for P, C and U;
 *   - real sessions and real PTY-backed `agent` workers created via the
 *     real `POST /api/sessions` route (the default `claude-code-builtin`
 *     agent, spawned interactively with no prompt ever sent -- no LLM API
 *     call, no cost);
 *   - real `/mcp` JSON-RPC calls (`pause_session`, `resume_session`,
 *     `send_session_message`, `list_sessions`, `get_session_status`)
 *     against the real running server, driving the real
 *     `checkCallerOwnsSession` + `checkPauseResumeRelationship` gate and
 *     the real `SessionManager.pauseSession` / `.resumeSession`;
 *   - direct read-only SQLite reads of the disposable server's own
 *     database file for `sessions.paused_at` / `sessions.server_pid` and
 *     `deferred_worker_notifications` row counts.
 *
 * Usage:
 *   NODE_ENV=development bun scripts/smoke/check-mcp-pause-resume.ts
 *   (NODE_ENV must be set explicitly; the smoke refuses to guess.)
 *
 * Exit codes:
 *   0  all assertions passed
 *   1  one or more assertions failed (a real regression)
 *   2  bad usage / the smoke could not run (server failed to boot, git
 *      commands failed, etc.)
 */
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createScratchGitRepo, type ScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { seedIsolatedClaudeConfig, assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS } from './isolated-claude-config.js';

// CodeRabbit (check-mcp-pause-resume.ts:88): `.pathname` keeps `%20`
// encoding on a checkout path containing a space, which breaks any
// `process.chdir` / fs call that uses it literally. `fileURLToPath` decodes
// it.
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// ---------------------------------------------------------------------------
// Mini assertion harness -- same shape as this repo's other server-story
// smokes (e.g. `check-webhook-issue-label-routing.ts`).
// ---------------------------------------------------------------------------
const failures: string[] = [];
let passes = 0;

// Captured server stdout/stderr -- 'ignore' by default would leave a
// SCENARIO 5 digest failure undiagnosable (was the flush never run, did the
// readiness gate cap out, or did delivery fail?). Populated by two
// fire-and-forget read loops started right after the server is spawned; see
// `check-webhook-issue-label-routing.ts`'s identical pattern.
let stdoutBuf = '';
let stderrBuf = '';

// Set when SCENARIO 5's digest-appearance assertion fails, so the teardown
// block below can keep the scratch root on disk for inspection instead of
// deleting it.
let scenario5DigestFailed = false;

function expect(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    console.error(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
    failures.push(label);
  }
}

class BailError extends Error {}
function bail(message: string): never {
  throw new BailError(message);
}

/** Find a free TCP port by letting the OS assign one, then releasing it. */
function getFreePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response('') });
  const { port } = s;
  s.stop(true);
  if (port === undefined) bail('Bun.serve() with port: 0 unexpectedly returned no port');
  return port;
}

/** Poll GET /health until the disposable server accepts connections. */
async function waitForServerReady(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await Bun.sleep(150);
  }
  bail(`Disposable server did not become ready within ${timeoutMs}ms: ${String(lastErr)}`);
}

/** Poll `cond` until it returns true or the timeout elapses. */
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await Bun.sleep(200);
  }
  console.error(`  (timed out after ${timeoutMs}ms waiting for: ${what})`);
  return false;
}

// Set once `main()` creates the scratch git repository; every `git()` call
// below runs against it, so its hermetic env (scratch-git.ts) applies
// uniformly instead of each call re-deriving cwd/env by hand.
let scratchRepo: ScratchGitRepo | undefined;

/** Run a git command against the scratch repository; bail loudly on a non-zero exit or an unexpected cwd. */
async function git(args: string[], cwd: string): Promise<void> {
  if (!scratchRepo) bail('git() called before the scratch repository was created');
  if (path.resolve(cwd) !== path.resolve(scratchRepo.dir)) {
    bail(`git() called with an unexpected cwd (expected the scratch repo dir ${scratchRepo.dir}, got ${cwd})`);
  }
  try {
    await scratchRepo.git(args);
  } catch (err) {
    bail(`git ${args.join(' ')} (cwd=${cwd}) failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC helpers -- real HTTP against the disposable server's own
// /mcp endpoint, same pattern as `check-webhook-issue-label-routing.ts`.
// ---------------------------------------------------------------------------
async function initializeMcp(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-pause-resume-smoke', version: '1.0.0' } },
      id: 1,
    }),
  });
  const sessionId = res.headers.get('mcp-session-id') ?? '';
  await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return sessionId;
}

interface McpToolResult {
  isError: boolean;
  data: unknown;
}

/** Call an MCP tool and return BOTH the parsed JSON body and whether it was an error result -- never bail on an error, since several scenarios here expect one. */
async function callMcpTool(baseUrl: string, mcpSessionId: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': mcpSessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 2 }),
  });
  const json = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  const text = json.result?.content?.[0]?.text;
  if (!text) bail(`MCP tool ${name} returned no text content: ${JSON.stringify(json)}`);
  return { isError: json.result?.isError === true, data: JSON.parse(text) };
}

interface CreatedSession {
  id: string;
  workers: { id: string; type: string }[];
}

async function createSession(baseUrl: string, body: Record<string, unknown>): Promise<CreatedSession> {
  const res = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    bail(`Session creation failed (status ${res.status}, body=${JSON.stringify(body)}): ${await res.text()}`);
  }
  const { session } = (await res.json()) as { session: CreatedSession };
  return session;
}

function readOutputFileSafe(p: string): string {
  try {
    return existsSync(p) ? readFileSync(p, 'utf-8') : '';
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  // NODE_ENV-sensitive (Issue #1289), same reasoning as
  // `check-webhook-issue-label-routing.ts`: this smoke boots the real
  // `packages/server/src/index.ts` as a child process inheriting the
  // parent's `NODE_ENV` via `...process.env`. `index.ts`'s static-file-
  // serving branch (gated on NODE_ENV === 'production') requires a built
  // `public/index.html` that does not exist on an unbuilt dev tree.
  // Listed in `NODE_ENV_SENSITIVE_SMOKES`
  // (scripts/smoke/__tests__/node-env-discipline.test.ts).
  if (!process.env.NODE_ENV) {
    console.error(
      'check-mcp-pause-resume.ts: NODE_ENV must be set explicitly (production|development|test) -- this smoke boots the real server child process, whose static-file-serving branch depends on it; refusing to guess.',
    );
    process.exit(2);
  }

  process.chdir(REPO_ROOT);

  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), 'agent-console-mcp-pause-resume-smoke-'));
  const disposableHome = path.join(scratchRoot, 'home');
  const worktreePDir = path.join(scratchRoot, 'worktree-p');
  // C's worktree, unlike P's and U's, is removed via `remove_worktree` in
  // SCENARIO 7 (Issue #2316): `deleteWorktree`'s `validateWorktreePath`
  // unconditionally (force:true does not bypass it) requires the worktree
  // path to resolve under `getRepositoriesDir()` (`<AGENT_CONSOLE_HOME>/
  // repositories`), so it must live under the disposable home rather than
  // directly under the scratch root like P's and U's. The matching
  // `worktrees` DB row inserted after repository registration below
  // (`isWorktreeOf`'s other requirement) is what a real
  // `delegate_to_worktree` / `POST /:id/worktrees` call would have created;
  // this smoke uses the same manual-`git worktree add` + direct
  // `POST /api/sessions` pattern as P and U, so it inserts that one row
  // itself instead of switching C's whole creation path.
  const worktreeCDir = path.join(disposableHome, 'repositories', 'smoke-repo', 'worktrees', 'wt-c');
  const worktreeUDir = path.join(scratchRoot, 'worktree-u');
  mkdirSync(disposableHome, { recursive: true });
  console.log(`==> scratch root: ${scratchRoot}`);

  const port = getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  // `sleep` processes started via `run_process` in SCENARIOS 7/8; killed in the
  // teardown so a failing (or pre-fix) run does not leak them.
  const armedPids: number[] = [];

  try {
    // -----------------------------------------------------------------
    // Disposable git repository + three worktrees: P (parent), C (its
    // child delegate), U (unrelated worktree, the refusal caller).
    // -----------------------------------------------------------------
    console.log('==> setting up disposable git repository');
    scratchRepo = await createScratchGitRepo({ parentDir: scratchRoot, name: 'repo-' });
    const repoDir = scratchRepo.dir;
    await git(['worktree', 'add', worktreePDir, '-b', 'smoke-branch-p'], repoDir);
    mkdirSync(path.dirname(worktreeCDir), { recursive: true });
    await git(['worktree', 'add', worktreeCDir, '-b', 'smoke-branch-c'], repoDir);
    await git(['worktree', 'add', worktreeUDir, '-b', 'smoke-branch-u'], repoDir);

    // -----------------------------------------------------------------
    // Real interactive `claude` CLI trust-dialog bypass (see
    // `check-webhook-issue-label-routing.ts`'s header comment for the full
    // rationale -- a from-scratch config triggers the onboarding wizard
    // instead of the trust prompt, an equally-blocking dead end), via the
    // shared `isolated-claude-config.ts` library (R3, Issue #2315
    // follow-up).
    // -----------------------------------------------------------------
    console.log('==> seeding an isolated CLAUDE_CONFIG_DIR with pre-trusted worktree paths');
    const claudeConfigDir = path.join(scratchRoot, 'claude-config');
    seedIsolatedClaudeConfig(claudeConfigDir, [worktreePDir, worktreeCDir, worktreeUDir]);

    // -----------------------------------------------------------------
    // Server bring-up: real child process.
    // -----------------------------------------------------------------
    console.log(`==> disposable AGENT_CONSOLE_HOME: ${disposableHome}`);
    console.log(`==> disposable server target: ${baseUrl}`);

    // Build the child's env by stripping every Claude Code auth-related
    // variable (R3): a leaked ANTHROPIC_API_KEY or similar in the invoking
    // shell must not let this "FREE AND DETERMINISTIC" smoke silently
    // become a real, billed run.
    const childEnv: Record<string, string | undefined> = { ...process.env };
    for (const name of CLAUDE_AUTH_ENV_VARS) delete childEnv[name];
    childEnv.AGENT_CONSOLE_HOME = disposableHome;
    childEnv.AUTH_MODE = 'none';
    // Issue #2315 follow-up (CodeRabbit check-mcp-pause-resume.ts:338): an
    // inherited AGENT_CONSOLE_MCP_AUTH=enforce from the invoking shell must
    // not make the child refuse to boot or reject this smoke's tokenless
    // calls.
    childEnv.AGENT_CONSOLE_MCP_AUTH = 'warn';
    childEnv.PORT = String(port);
    childEnv.HOST = '127.0.0.1';
    childEnv.CLAUDE_CONFIG_DIR = claudeConfigDir;
    // Issue #2315 follow-up (CodeRabbit check-mcp-pause-resume.ts:634): pin
    // a LOG_LEVEL that includes INFO/WARN so the SCENARIO 5 diagnostic
    // dump's marker search is never silently defeated by an inherited
    // LOG_LEVEL=error from the invoking shell (NODE_ENV=test would disable
    // the logger entirely; this smoke does not set NODE_ENV=test, so only
    // the inherited-LOG_LEVEL case applies here).
    childEnv.LOG_LEVEL = 'info';

    // Fail closed, BEFORE the server is ever spawned: a thrown error here
    // is a harness failure (BailError, mapped to exit 2 by main()'s
    // top-level catch), never an assertion failure -- this smoke is
    // "FREE AND DETERMINISTIC" by construction, and this check is what
    // makes that provable rather than incidental.
    try {
      assertNoClaudeAuth(claudeConfigDir, childEnv);
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
    console.log('==> confirmed: no Claude Code auth reachable from the isolated config dir or the child env');

    proc = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    // Fire-and-forget: drain both streams into buffers for the whole run's
    // lifetime, so a SCENARIO 5 diagnostic dump can grep the server's own
    // log lines after the fact. Mirrors `check-webhook-issue-label-routing.ts`.
    const decoder = new TextDecoder();
    void (async () => {
      for await (const chunk of proc!.stdout as ReadableStream<Uint8Array>) {
        stdoutBuf += decoder.decode(chunk);
      }
    })();
    void (async () => {
      for await (const chunk of proc!.stderr as ReadableStream<Uint8Array>) {
        stderrBuf += decoder.decode(chunk);
      }
    })();

    await waitForServerReady(baseUrl);
    console.log('==> disposable server is ready');

    process.env.AGENT_CONSOLE_HOME = disposableHome;
    const configModule = await import('../../packages/server/src/lib/config.ts');
    const { computeSessionDataBaseDir } = await import('../../packages/server/src/lib/session-data-path.ts');
    const { SessionDataPathResolver } = await import('../../packages/server/src/lib/session-data-path-resolver.ts');
    const { WORKER_OUTPUT_FLUSH_INTERVAL } = (await import('../../packages/server/src/lib/server-config.ts')).serverConfig;
    const dbPath = configModule.getDbPath();
    const { Database: BunDatabase } = await import('bun:sqlite');

    // -----------------------------------------------------------------
    // Repository registration + sessions P, C (child of P), U.
    // -----------------------------------------------------------------
    console.log('\n==> registering repository');
    const registerRes = await fetch(`${baseUrl}/api/repositories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir, description: 'mcp-pause-resume smoke' }),
    });
    if (!registerRes.ok) bail(`Repository registration failed (status ${registerRes.status}): ${await registerRes.text()}`);
    const { repository } = (await registerRes.json()) as { repository: { id: string } };
    console.log(`==> repository registered: ${repository.id}`);

    // C's `worktrees` DB row (see the `worktreeCDir` comment above): a real
    // `delegate_to_worktree` / `POST /:id/worktrees` call inserts this row
    // as part of creating the worktree; this smoke creates C's worktree
    // manually (same pattern as P and U) and inserts the matching row
    // itself so `WorktreeService.isWorktreeOf` -- the second half of
    // `deleteWorktree`'s path validation, after the managed-directory
    // boundary check -- finds it in SCENARIO 7. Retries on `SQLITE_BUSY`
    // like `sessionRowExists` below: the disposable server may be mid-write
    // to the same (non-WAL) database file at this point.
    for (let attempt = 0; ; attempt++) {
      try {
        const writeHandle = new BunDatabase(dbPath);
        try {
          writeHandle
            .query('INSERT INTO worktrees (id, repository_id, path, index_number, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(randomUUID(), repository.id, path.resolve(worktreeCDir), 1, new Date().toISOString());
        } finally {
          writeHandle.close();
        }
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (attempt >= 10 || !message.includes('database is locked')) throw err;
        await Bun.sleep(100);
      }
    }

    console.log('\n==> creating sessions P (parent), C (child delegate of P), U (unrelated)');
    const sessionP = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-p',
      locationPath: worktreePDir,
    });
    console.log(`==> session P created: ${sessionP.id}`);

    const sessionC = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-c',
      locationPath: worktreeCDir,
      parentSessionId: sessionP.id,
    });
    console.log(`==> session C created: ${sessionC.id} (parentSessionId=${sessionP.id})`);

    const sessionU = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-u',
      locationPath: worktreeUDir,
    });
    console.log(`==> session U created: ${sessionU.id} (unrelated)`);

    const agentWorkerC = sessionC.workers.find((w) => w.type === 'agent');
    if (!agentWorkerC) bail('session C has no agent worker');

    const mcpSessionId = await initializeMcp(baseUrl);

    // Worker output file path for C, derived the same way the webhook
    // smoke does: read `data_scope`/`data_scope_slug` from the disposable
    // server's own SQLite file and feed them into the same pure
    // path-resolution helpers the server uses, so this can never drift
    // from what the server actually wrote.
    async function resolveWorkerOutputPath(sessionId: string, workerId: string): Promise<string> {
      const sqliteHandle = new BunDatabase(dbPath, { readonly: true });
      try {
        const row = sqliteHandle
          .query('SELECT data_scope, data_scope_slug FROM sessions WHERE id = ?')
          .get(sessionId) as { data_scope: string | null; data_scope_slug: string | null } | undefined;
        if (!row || !row.data_scope) bail(`session ${sessionId} has no data_scope row`);
        const baseDir = computeSessionDataBaseDir(disposableHome, row.data_scope as 'quick' | 'repository', row.data_scope_slug);
        const resolver = new SessionDataPathResolver(baseDir, disposableHome);
        return resolver.getOutputFilePath(sessionId, workerId);
      } finally {
        sqliteHandle.close();
      }
    }
    const outputPathC = await resolveWorkerOutputPath(sessionC.id, agentWorkerC.id);
    console.log(`==> C's worker output file: ${outputPathC}`);

    function readSessionRow(sessionId: string): { paused_at: string | null; server_pid: number | null } {
      const sqliteHandle = new BunDatabase(dbPath, { readonly: true });
      try {
        const row = sqliteHandle
          .query('SELECT paused_at, server_pid FROM sessions WHERE id = ?')
          .get(sessionId) as { paused_at: string | null; server_pid: number | null } | undefined;
        if (!row) bail(`session ${sessionId} has no row in the sessions table`);
        return row;
      } finally {
        sqliteHandle.close();
      }
    }

    /**
     * Whether a `sessions` row still exists for `sessionId` (never bails --
     * a missing row is an expected outcome in scenarios 7/8). Retries on
     * `SQLITE_BUSY`: unlike the single-column reads elsewhere in this file
     * (`readSessionRow` / `countDeferredRows`), this read runs immediately
     * after `forceDeleteSession`'s multi-table cascading delete, which
     * holds this (non-WAL) database's write lock slightly longer than a
     * single-column update -- measured to occasionally race a fresh
     * readonly connection's open.
     */
    async function sessionRowExists(sessionId: string): Promise<boolean> {
      for (let attempt = 0; ; attempt++) {
        try {
          const sqliteHandle = new BunDatabase(dbPath, { readonly: true });
          try {
            const row = sqliteHandle.query('SELECT id FROM sessions WHERE id = ?').get(sessionId);
            return row !== null;
          } finally {
            sqliteHandle.close();
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (attempt >= 10 || !message.includes('database is locked')) throw err;
          await Bun.sleep(100);
        }
      }
    }

    function countDeferredRows(sessionId: string, workerId: string): number {
      const sqliteHandle = new BunDatabase(dbPath, { readonly: true });
      try {
        const row = sqliteHandle
          .query('SELECT COUNT(*) as c FROM deferred_worker_notifications WHERE session_id = ? AND worker_id = ?')
          .get(sessionId, workerId) as { c: number };
        return row.c;
      } finally {
        sqliteHandle.close();
      }
    }

    /** Run one read-only query against the server's database, retrying on `SQLITE_BUSY`. */
    async function queryRows<T>(sql: string, ...params: string[]): Promise<T[]> {
      for (let attempt = 0; ; attempt++) {
        try {
          const sqliteHandle = new BunDatabase(dbPath, { readonly: true });
          try {
            return sqliteHandle.query(sql).all(...params) as T[];
          } finally {
            sqliteHandle.close();
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (attempt >= 10 || !message.includes('database is locked')) throw err;
          await Bun.sleep(100);
        }
      }
    }

    function isPidAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function timerRowCount(sessionId: string): Promise<number> {
      return (await queryRows('SELECT id FROM timers WHERE session_id = ?', sessionId)).length;
    }

    async function listedTimerCount(sessionId: string): Promise<number> {
      const res = await callMcpTool(baseUrl, mcpSessionId, 'list_timers', { sessionId });
      if (res.isError) bail(`list_timers failed: ${JSON.stringify(res.data)}`);
      return (res.data as { timers: unknown[] }).timers.length;
    }

    async function messagesDirOf(sessionId: string): Promise<string> {
      const [row] = await queryRows<{ data_scope: 'quick' | 'repository' | null; data_scope_slug: string | null }>(
        'SELECT data_scope, data_scope_slug FROM sessions WHERE id = ?',
        sessionId,
      );
      if (!row?.data_scope) bail(`session ${sessionId} has no data_scope row`);
      const baseDir = computeSessionDataBaseDir(disposableHome, row.data_scope, row.data_scope_slug);
      return path.join(new SessionDataPathResolver(baseDir, disposableHome).getMessagesDir(), sessionId);
    }

    interface ArmedResources {
      wakeupId: string;
      pid: number;
      messagesDir: string;
    }

    /** Give a live session a message file, a timer, a conditional wakeup and a `run_process` process. */
    async function armResources(sessionId: string, workerId: string, label: string): Promise<ArmedResources> {
      const messagesDir = await messagesDirOf(sessionId);
      const sent = await callMcpTool(baseUrl, mcpSessionId, 'send_session_message', {
        toSessionId: sessionId,
        content: `${label}: message file to be removed with the session`,
        fromSessionId: sessionP.id,
      });
      if (sent.isError) bail(`${label}: send_session_message failed: ${JSON.stringify(sent.data)}`);

      const timer = await callMcpTool(baseUrl, mcpSessionId, 'create_timer', {
        sessionId,
        workerId,
        intervalSeconds: 3600,
        action: `${label} smoke timer`,
      });
      if (timer.isError) bail(`${label}: create_timer failed: ${JSON.stringify(timer.data)}`);

      const wakeup = await callMcpTool(baseUrl, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 3600,
        conditionScript: 'false',
        onTrueMessage: `${label} smoke wakeup`,
      });
      const wakeupId = (wakeup.data as { wakeupId?: string }).wakeupId;
      if (wakeup.isError || !wakeupId) bail(`${label}: create_conditional_wakeup failed: ${JSON.stringify(wakeup.data)}`);

      const pidFile = path.join(scratchRoot, `${sessionId}.sleep.pid`);
      const run = await callMcpTool(baseUrl, mcpSessionId, 'run_process', {
        sessionId,
        workerId,
        command: `echo $$ > '${pidFile}'; exec sleep 600`,
        timeoutSeconds: 3600,
      });
      if (run.isError) bail(`${label}: run_process failed: ${JSON.stringify(run.data)}`);
      const pidWritten = await waitFor(() => /^\d+\s*$/.test(readOutputFileSafe(pidFile)), 10_000, `${label}: the sleep pid file`);
      if (!pidWritten) bail(`${label}: run_process never wrote its pid (result=${JSON.stringify(run.data)})`);
      const pid = Number(readOutputFileSafe(pidFile).trim());
      armedPids.push(pid);

      return { wakeupId, pid, messagesDir };
    }

    /** Positive control: everything armed on a PAUSED session is still there before it is deleted. */
    async function expectArmed(sessionId: string, armed: ArmedResources, label: string): Promise<void> {
      expect((await listedTimerCount(sessionId)) === 1, `${label} (positive control): list_timers has the session's timer before the delete`);
      expect((await timerRowCount(sessionId)) === 1, `${label} (positive control): the timer row exists before the delete`);
      expect(isPidAlive(armed.pid), `${label} (positive control): the run_process sleep survives the pause`, `pid=${armed.pid}`);
      expect(existsSync(armed.messagesDir), `${label} (positive control): the message directory exists before the delete`, armed.messagesDir);
    }

    /** Everything armed on the session is gone after it was deleted. */
    async function expectCleanedUp(sessionId: string, armed: ArmedResources, label: string): Promise<void> {
      // Timer row deletion and process signalling are asynchronous to the tool result.
      await waitFor(
        async () => (await timerRowCount(sessionId)) === 0 && !isPidAlive(armed.pid),
        5_000,
        `${label}: the timer row and the sleep process to go away`,
      );
      const listed = await listedTimerCount(sessionId);
      expect(listed === 0, `${label}: list_timers has no timer for the deleted session`, `count=${listed}`);
      const rows = await timerRowCount(sessionId);
      expect(rows === 0, `${label}: no timer row is left in the database`, `count=${rows}`);
      // There is no list tool for wakeups: a delete that SUCCEEDS proves the wakeup was still there.
      const probe = await callMcpTool(baseUrl, mcpSessionId, 'delete_conditional_wakeup', { wakeupId: armed.wakeupId });
      expect(probe.isError, `${label}: the conditional wakeup is gone`, JSON.stringify(probe.data));
      expect(!isPidAlive(armed.pid), `${label}: the run_process sleep is dead`, `pid=${armed.pid}`);
      expect(!existsSync(armed.messagesDir), `${label}: the message directory is gone`, armed.messagesDir);
    }

    // C's agent-worker PTY starts a real login shell and only TYPES the
    // actual `claude` command into it asynchronously, once a sentinel
    // string echoed by shell startup is observed (worker-manager.ts's
    // sentinel-spawn mechanism). Wait out that startup window up front, as
    // the webhook smoke does, so the later pause observes a stable,
    // already-running `claude` process rather than racing its own startup
    // injection (pausing kills the PTY either way, but a stable baseline
    // makes the rest of this run's timing assumptions hold).
    console.log('==> waiting for C/P/U PTY startup (sentinel-triggered claude command injection) to settle');
    await Bun.sleep(8_000);

    // ===================================================================
    // SCENARIO 1: pause_session from U (unrelated) on C is refused; C
    // stays live.
    // ===================================================================
    console.log('\n==> SCENARIO 1: pause_session from U (unrelated) on C is refused');
    const pauseByURes = await callMcpTool(baseUrl, mcpSessionId, 'pause_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionU.id,
    });
    expect(pauseByURes.isError, 'SCENARIO 1: pause_session from U on C is refused (isError)', JSON.stringify(pauseByURes.data));

    const statusAfterRefusal = await callMcpTool(baseUrl, mcpSessionId, 'get_session_status', { sessionId: sessionC.id });
    expect(
      !statusAfterRefusal.isError,
      'SCENARIO 1 (positive control): get_session_status on C still succeeds (C is live)',
      JSON.stringify(statusAfterRefusal.data),
    );
    const statusAfterRefusalData = statusAfterRefusal.data as { paused?: boolean; workers?: unknown[] };
    expect(
      statusAfterRefusalData.paused === false && Array.isArray(statusAfterRefusalData.workers) && statusAfterRefusalData.workers.length > 0,
      'SCENARIO 1 (positive control): C reports paused:false with at least one worker',
      JSON.stringify(statusAfterRefusalData),
    );

    // ===================================================================
    // SCENARIO 2: pause_session from P (C's parent) on C succeeds.
    // ===================================================================
    console.log('\n==> SCENARIO 2: pause_session from P (C\'s parent) on C succeeds');
    const pauseByPRes = await callMcpTool(baseUrl, mcpSessionId, 'pause_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionP.id,
    });
    expect(!pauseByPRes.isError, 'SCENARIO 2: pause_session from P on C succeeds', JSON.stringify(pauseByPRes.data));
    const pauseByPData = pauseByPRes.data as { changed?: boolean; state?: string; pausedAt?: string };
    expect(pauseByPData.changed === true, 'SCENARIO 2: pause_session reports changed:true', JSON.stringify(pauseByPData));
    expect(pauseByPData.state === 'paused', 'SCENARIO 2: pause_session reports state:paused', JSON.stringify(pauseByPData));

    const rowAfterPause = readSessionRow(sessionC.id);
    expect(rowAfterPause.paused_at !== null, 'SCENARIO 2: C\'s row has paused_at set', JSON.stringify(rowAfterPause));
    expect(rowAfterPause.server_pid === null, 'SCENARIO 2: C\'s row has server_pid NULL', JSON.stringify(rowAfterPause));

    const listWithoutFlag = await callMcpTool(baseUrl, mcpSessionId, 'list_sessions', {});
    const listWithoutFlagData = listWithoutFlag.data as { sessions: Array<{ id: string }> };
    expect(
      !listWithoutFlagData.sessions.some((s) => s.id === sessionC.id),
      'SCENARIO 2: list_sessions without includePaused no longer lists C',
      JSON.stringify(listWithoutFlagData.sessions.map((s) => s.id)),
    );

    const listWithFlag = await callMcpTool(baseUrl, mcpSessionId, 'list_sessions', { includePaused: true });
    const listWithFlagData = listWithFlag.data as { sessions: Array<{ id: string; paused?: boolean; pausedAt?: string }> };
    const cInPausedList = listWithFlagData.sessions.find((s) => s.id === sessionC.id);
    expect(cInPausedList !== undefined && cInPausedList.paused === true && !!cInPausedList.pausedAt,
      'SCENARIO 2: list_sessions with includePaused:true lists C with paused:true and pausedAt present',
      JSON.stringify(cInPausedList));

    // CodeRabbit (check-mcp-pause-resume.ts:524-529): also check
    // get_session_status directly on the now-paused C, in addition to (not
    // instead of) the list_sessions checks above.
    const statusAfterPause = await callMcpTool(baseUrl, mcpSessionId, 'get_session_status', { sessionId: sessionC.id });
    const statusAfterPauseData = statusAfterPause.data as { paused?: boolean; pausedAt?: string };
    expect(
      !statusAfterPause.isError && statusAfterPauseData.paused === true && !!statusAfterPauseData.pausedAt,
      'SCENARIO 2: get_session_status on C directly reports paused:true with pausedAt present',
      JSON.stringify(statusAfterPauseData),
    );
    expect(
      statusAfterPauseData.pausedAt === rowAfterPause.paused_at,
      "SCENARIO 2: get_session_status's pausedAt matches the persisted row",
      `status=${statusAfterPauseData.pausedAt} row=${rowAfterPause.paused_at}`,
    );

    // ===================================================================
    // SCENARIO 3: send_session_message from P to the paused C succeeds
    // and defers exactly one new row.
    // ===================================================================
    console.log('\n==> SCENARIO 3: send_session_message from P to paused C defers exactly one row');
    const deferredBefore = countDeferredRows(sessionC.id, agentWorkerC.id);
    const sendRes = await callMcpTool(baseUrl, mcpSessionId, 'send_session_message', {
      toSessionId: sessionC.id,
      content: 'hello from P, while you are paused',
      fromSessionId: sessionP.id,
    });
    expect(!sendRes.isError, 'SCENARIO 3: send_session_message to paused C succeeds', JSON.stringify(sendRes.data));
    const deferredAfter = countDeferredRows(sessionC.id, agentWorkerC.id);
    expect(deferredAfter === deferredBefore + 1, 'SCENARIO 3: exactly one new deferred_worker_notifications row for C', `before=${deferredBefore} after=${deferredAfter}`);
    // Captured for SCENARIO 5's digest check (CodeRabbit check-mcp-pause-
    // resume.ts:607a): the digest must carry a reference to THIS message,
    // not merely the `[internal:paused-digest]` header tag with an empty
    // body.
    const sentMessagePath = (sendRes.data as { path?: string }).path;
    if (!sentMessagePath) bail('SCENARIO 3: send_session_message succeeded but returned no path');

    // ===================================================================
    // SCENARIO 4: resume_session from U (unrelated) on C is refused; C's
    // row is still paused.
    // ===================================================================
    console.log('\n==> SCENARIO 4: resume_session from U (unrelated) on C is refused');
    const resumeByURes = await callMcpTool(baseUrl, mcpSessionId, 'resume_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionU.id,
    });
    expect(resumeByURes.isError, 'SCENARIO 4: resume_session from U on C is refused (isError)', JSON.stringify(resumeByURes.data));
    const rowAfterRefusedResume = readSessionRow(sessionC.id);
    expect(rowAfterRefusedResume.paused_at !== null, 'SCENARIO 4: C\'s row is still paused (unchanged) after the refused resume', JSON.stringify(rowAfterRefusedResume));

    // ===================================================================
    // SCENARIO 5: resume_session from P on C succeeds; C's row clears
    // paused_at; C's worker output file gains the paused-digest text.
    //
    // Baseline-stability wait (per this smoke's own header comment and
    // `smoke-verification-server.md`'s Scenario 4b entry): wait longer
    // than WORKER_OUTPUT_FLUSH_INTERVAL since the pause's own kill (the
    // last known write to this file), then read the file twice with a
    // short gap and confirm the size is stable across both reads, so a
    // late flush of the PAUSE's own PTY-kill exit-time output cannot be
    // mistaken for the RESUME's digest.
    // ===================================================================
    console.log("\n==> SCENARIO 5: resume_session from P on C succeeds; C's output gains the paused-digest text");
    await Bun.sleep(WORKER_OUTPUT_FLUSH_INTERVAL * 3 + 500);
    let baselineOutputC = readOutputFileSafe(outputPathC);
    for (let i = 0; i < 10; i++) {
      await Bun.sleep(WORKER_OUTPUT_FLUSH_INTERVAL + 50);
      const secondRead = readOutputFileSafe(outputPathC);
      if (secondRead.length === baselineOutputC.length) break;
      baselineOutputC = secondRead;
      if (i === 9) bail("C's output file never stabilized before the baseline could be taken (SCENARIO 5)");
    }
    console.log(`==> baseline output length for C: ${baselineOutputC.length} bytes (stable)`);

    // Baseline for the diagnostic dump below: only stdout produced BY this
    // resume (and the flush it triggers) should be inspected on failure.
    const stdoutLenBeforeScenario5 = stdoutBuf.length;

    const resumeByPRes = await callMcpTool(baseUrl, mcpSessionId, 'resume_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionP.id,
    });
    expect(!resumeByPRes.isError, 'SCENARIO 5: resume_session from P on C succeeds', JSON.stringify(resumeByPRes.data));
    const resumeByPData = resumeByPRes.data as { changed?: boolean; state?: string };
    expect(resumeByPData.changed === true, 'SCENARIO 5: resume_session reports changed:true', JSON.stringify(resumeByPData));
    expect(resumeByPData.state === 'active', 'SCENARIO 5: resume_session reports state:active', JSON.stringify(resumeByPData));

    const rowAfterResume = readSessionRow(sessionC.id);
    expect(rowAfterResume.paused_at === null, 'SCENARIO 5: C\'s row has paused_at NULL after resume', JSON.stringify(rowAfterResume));

    // The digest is delivered only after `SessionManager.waitForWorkerReady`
    // resolves for the revived PTY worker, which has its own cap at
    // `WORKER_READY_CAP_MS` (60s) if the agent-agnostic output-quiet
    // heuristic never settles (e.g. `claude --resume` against a
    // conversation id with no actual local history, in this environment).
    // Wait comfortably past that cap (plus PTY write time and the output
    // flush interval) rather than guessing a shorter bound (N3, Issue
    // #2315 follow-up: raised from 75s to 150s -- the readiness gate will
    // very likely always hit its full 60s cap for this fixture, since no
    // real agent TUI frame ever arrives to satisfy the byte-floor+settle-
    // window path; that is expected, not a bug, and is exactly why the
    // margin matters).
    //
    // CodeRabbit (check-mcp-pause-resume.ts:607b): search the FULL output
    // after resume here, not a `baselineOutputC.length`-sliced region -- if
    // the worker's output file is ever rotated mid-wait
    // (WORKER_OUTPUT_FILE_MAX_SIZE), text written before the cut shifts to
    // a LOWER byte offset, and a pre-resume-length slice can miss or
    // misread it. This is safe here specifically because nothing earlier
    // in this run could have produced the exact `[internal:paused-digest]`
    // tag (it is written only by the resume flush, and this is the run's
    // first and only resume).
    const digestFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathC);
      return content.includes('[internal:paused-digest]');
    }, 150_000, "C's output file gaining the [internal:paused-digest] tag");
    const afterDigest = readOutputFileSafe(outputPathC);
    expect(digestFound, 'SCENARIO 5: C\'s worker output file gains the [internal:paused-digest] notification text', afterDigest.slice(baselineOutputC.length).slice(0, 500));

    // CodeRabbit (check-mcp-pause-resume.ts:607a): the header tag alone
    // would also pass if the digest's BODY were empty (the queued
    // send_session_message entry missing entirely). Require the sent
    // message's own file reference to appear within an `[internal:message]`
    // entry, not merely the header.
    //
    // This reads the read-more file (`composeDeferredReadMore`'s output,
    // same renderEntry format as the digest body -- docs/design/session-
    // pause-resume.md's "Notifications ... are deferred, not dropped"
    // section), whose path this run's own header carries (`path=...`),
    // rather than searching C's PTY output for the digest's BODY text.
    // Measured on this fixture: `claude --resume` finds no local
    // conversation history (expected here -- SCENARIO 5's own comment
    // above), so the agent-worker PTY falls back to a bare login shell,
    // and that shell's canonical-mode line discipline consumes the
    // digest's internal soft-newlines (LF, meant for a real TUI's
    // multi-line input box) as line-submits before the delayed CR ever
    // arrives -- the body text never reaches the output file at all, even
    // though the real production flush composed and delivered it
    // correctly (confirmed directly against the read-more file below).
    // The header tag's own `path=` field is produced by the SAME
    // composePausedDigest call as the body this is standing in for, so an
    // empty-entries bug would still show up here (as `count: 0` with no
    // entries), just not through the PTY echo.
    const readMorePathMatch = /\[internal:paused-digest\][^\n]*\bpath=(\S+)/.exec(afterDigest);
    const readMorePath = readMorePathMatch?.[1];
    const readMoreContent = readMorePath ? readOutputFileSafe(readMorePath) : '';
    const digestCarriesTheMessage =
      digestFound && !!readMorePath && readMoreContent.includes('[internal:message]') && readMoreContent.includes(sentMessagePath);
    expect(
      digestCarriesTheMessage,
      "SCENARIO 5: the digest's read-more file contains an [internal:message] entry referencing SCENARIO 3's own message, not just the header tag",
      `readMorePath=${readMorePath} sentMessagePath=${sentMessagePath}`,
    );

    if (!digestFound || !digestCarriesTheMessage) {
      // Diagnostic-only output -- not a new assertion, does not affect
      // pass/fail or the exit code. Distinguishes three failure shapes: the
      // flush never ran, the readiness gate capped out but the flush still
      // ran (or failed) afterward, or the write landed but late/elsewhere.
      scenario5DigestFailed = true;
      const stdoutSinceScenario5 = stdoutBuf.slice(stdoutLenBeforeScenario5);
      const markers: Array<{ name: string; text: string }> = [
        { name: 'readiness gate capped out', text: 'Agent worker was not ready before a waiting notification or the deferred digest; proceeding' },
        { name: 'flush completed', text: 'Flushed deferred notifications' },
        { name: 'digest delivery failed', text: 'Failed to deliver the paused-session digest' },
        { name: 'read-more file write failed (flush aborted)', text: 'Failed to write the deferred read-more file' },
      ];
      console.log('\n==> SCENARIO 5 DIAGNOSTIC DUMP (digest never appeared within the wait window)');
      // CodeRabbit (check-mcp-pause-resume.ts:634): under NODE_ENV=test the
      // production logger is disabled entirely (Issue #1289), so an absent
      // marker line would misreport "NO" for a marker that may well have
      // fired. This smoke pins its own LOG_LEVEL (above) but NODE_ENV is
      // whatever the invoker set, and NODE_ENV=test is a documented way to
      // run it (see node-env-discipline.test.ts); report "unavailable"
      // rather than a bare "NO" in that one, structurally-detectable case.
      const loggingStructurallyUnavailable = childEnv.NODE_ENV === 'test';
      for (const marker of markers) {
        if (loggingStructurallyUnavailable) {
          console.log(`  [${marker.name}] UNAVAILABLE (server logger is disabled under NODE_ENV=test)`);
          continue;
        }
        const matchingLines = stdoutSinceScenario5
          .split('\n')
          .filter((line) => line.includes(marker.text));
        if (matchingLines.length > 0) {
          console.log(`  [${marker.name}] YES:`);
          for (const line of matchingLines) console.log(`    ${line}`);
        } else {
          console.log(`  [${marker.name}] NO (not found in server stdout since the resume call)`);
        }
      }
      // CodeRabbit (check-mcp-pause-resume.ts:637): this diagnostic read is
      // allowed to fail on its own (e.g. a concurrent writer locking the
      // SQLite file) without changing the smoke's exit code -- it is
      // diagnostic-only, same as the rest of this block.
      try {
        const remainingDeferredRows = countDeferredRows(sessionC.id, agentWorkerC.id);
        console.log(`  [deferred_worker_notifications rows remaining for C] ${remainingDeferredRows}`);
      } catch (err) {
        console.log(`  [deferred_worker_notifications rows remaining for C] row count unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.log(`  [C's worker output file, last 1000 chars]\n${afterDigest.slice(-1000)}`);
      if (stderrBuf.length > 0) {
        console.log(`  [server stderr, last 1000 chars]\n${stderrBuf.slice(-1000)}`);
      }
      console.log('==> END SCENARIO 5 DIAGNOSTIC DUMP');
    }

    // ===================================================================
    // SCENARIO 6: a second resume_session from P returns changed:false (C
    // is already active).
    // ===================================================================
    console.log('\n==> SCENARIO 6: a second resume_session from P returns changed:false');
    const secondResumeRes = await callMcpTool(baseUrl, mcpSessionId, 'resume_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionP.id,
    });
    expect(!secondResumeRes.isError, 'SCENARIO 6: the second resume_session call still succeeds', JSON.stringify(secondResumeRes.data));
    const secondResumeData = secondResumeRes.data as { changed?: boolean };
    expect(secondResumeData.changed === false, 'SCENARIO 6: the second resume_session reports changed:false', JSON.stringify(secondResumeData));

    // ===================================================================
    // SCENARIO 7: remove_worktree reaches a paused session (Issue #2316):
    // C is paused again, then removed with force:true -- the row and the
    // worktree directory are both gone, without ever resuming C.
    // ===================================================================
    console.log('\n==> SCENARIO 7: remove_worktree on a paused session (force:true) removes both the worktree and the row');
    const armedC = await armResources(sessionC.id, agentWorkerC.id, 'SCENARIO 7');
    const pauseAgainRes = await callMcpTool(baseUrl, mcpSessionId, 'pause_session', {
      sessionId: sessionC.id,
      fromSessionId: sessionP.id,
    });
    expect(!pauseAgainRes.isError, 'SCENARIO 7 (setup): pause_session on C succeeds again', JSON.stringify(pauseAgainRes.data));
    const rowBeforeRemove = readSessionRow(sessionC.id);
    expect(
      rowBeforeRemove.paused_at !== null,
      'SCENARIO 7 (positive control): C is paused before remove_worktree is called',
      JSON.stringify(rowBeforeRemove),
    );

    await expectArmed(sessionC.id, armedC, 'SCENARIO 7');

    const removeRes = await callMcpTool(baseUrl, mcpSessionId, 'remove_worktree', {
      sessionId: sessionC.id,
      force: true,
    });
    expect(!removeRes.isError, 'SCENARIO 7: remove_worktree on paused C succeeds', JSON.stringify(removeRes.data));
    const removeData = removeRes.data as { removed?: boolean };
    expect(removeData.removed === true, 'SCENARIO 7: remove_worktree reports removed:true', JSON.stringify(removeData));

    expect(!(await sessionRowExists(sessionC.id)), 'SCENARIO 7: C\'s sessions row is gone', `sessionId=${sessionC.id}`);
    expect(!existsSync(worktreeCDir), 'SCENARIO 7: C\'s worktree directory no longer exists on disk', worktreeCDir);

    const statusAfterRemove = await callMcpTool(baseUrl, mcpSessionId, 'get_session_status', { sessionId: sessionC.id });
    expect(statusAfterRemove.isError, 'SCENARIO 7: get_session_status on C afterward answers not found (isError)', JSON.stringify(statusAfterRemove.data));
    await expectCleanedUp(sessionC.id, armedC, 'SCENARIO 7');

    // ===================================================================
    // SCENARIO 8: close_session reaches a paused session (Issue #2316): U
    // is paused via the REST route, then closed via MCP -- the row is
    // gone, but the worktree directory is left untouched.
    // ===================================================================
    console.log('\n==> SCENARIO 8: close_session on a paused session deletes the row and keeps the worktree directory');
    const agentWorkerU = sessionU.workers.find((w) => w.type === 'agent');
    if (!agentWorkerU) bail('session U has no agent worker');
    const armedU = await armResources(sessionU.id, agentWorkerU.id, 'SCENARIO 8');
    const restPauseRes = await fetch(`${baseUrl}/api/sessions/${sessionU.id}/pause`, { method: 'POST' });
    expect(restPauseRes.ok, 'SCENARIO 8 (setup): REST POST /api/sessions/:id/pause on U succeeds', `status=${restPauseRes.status}`);
    const rowBeforeClose = readSessionRow(sessionU.id);
    expect(
      rowBeforeClose.paused_at !== null,
      'SCENARIO 8 (positive control): U is paused before close_session is called',
      JSON.stringify(rowBeforeClose),
    );

    await expectArmed(sessionU.id, armedU, 'SCENARIO 8');

    const closeRes = await callMcpTool(baseUrl, mcpSessionId, 'close_session', { sessionId: sessionU.id });
    expect(!closeRes.isError, 'SCENARIO 8: close_session on paused U succeeds', JSON.stringify(closeRes.data));
    const closeData = closeRes.data as { deleted?: boolean };
    expect(closeData.deleted === true, 'SCENARIO 8: close_session reports deleted:true', JSON.stringify(closeData));

    expect(!(await sessionRowExists(sessionU.id)), 'SCENARIO 8: U\'s sessions row is gone', `sessionId=${sessionU.id}`);
    expect(existsSync(worktreeUDir), 'SCENARIO 8: U\'s worktree directory still exists on disk', worktreeUDir);
    await expectCleanedUp(sessionU.id, armedU, 'SCENARIO 8');
  } finally {
    if (proc) {
      proc.kill();
      await proc.exited;
    }
    for (const pid of armedPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone, which is the expected outcome.
      }
    }
    if (scenario5DigestFailed) {
      console.log(`\n==> KEEPING scratch root for inspection (SCENARIO 5 digest failure): ${scratchRoot}`);
    } else {
      try {
        rmSync(scratchRoot, { recursive: true, force: true });
        console.log(`\n==> cleaned up scratch root: ${scratchRoot}`);
      } catch (err) {
        console.error(`==> WARNING: failed to clean up ${scratchRoot}: ${String(err)}`);
      }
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
    console.error(`E2E FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
