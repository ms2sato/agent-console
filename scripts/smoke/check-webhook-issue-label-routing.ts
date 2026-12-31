#!/usr/bin/env bun
/**
 * Shipping-path E2E for labeled-Issue webhook routing (Issue #1643 PR-1):
 * `POST /webhooks/github` (real Hono route) -> enqueue -> async job queue ->
 * `createInboundEventJobHandler` -> `resolveTargets` -> handlers.
 *
 * NOTHING IS BILLED. The PTY agent workers run the real `claude` CLI against a
 * stand-in for the Anthropic API on loopback (`stub-anthropic-api.ts`), and the
 * notices typed into them are turns that stub answers. See "ISOLATION" below.
 *
 * ============================================================================
 * ISOLATION
 * ============================================================================
 *
 * The CLI and the server get an environment built from an allowlist, a scratch
 * `HOME` and a `CLAUDE_CONFIG_DIR` seeded from a minimal base, so no person's
 * file is read and no credential variable is passed on. Before any server
 * starts, the run exits 2 if a credential is reachable or if `claude -p` does
 * not reach the stub. Host-wide managed settings still apply to the CLI.
 *
 * ============================================================================
 * WHY A REAL CHILD PROCESS, NOT AN IN-PROCESS `import()`
 * ============================================================================
 *
 * Every other "disposable server" smoke in this repo boots via
 * `await import('../../packages/server/src/index.ts')` in the SAME process
 * as the script. That pattern does not work here: this smoke needs to
 * capture an actual pino log line as proof that the "non-matching label ->
 * zero targets" path really executed (not silence indistinguishable from a
 * broken harness -- `workflow.md`'s sub-pattern 9/5 discipline). Pino's
 * default destination (`sonic-boom`, writing directly to fd 1 via
 * `fs.writeSync`) and pino-pretty's dev-mode worker thread (which also
 * writes directly to fd 1) BYPASS `process.stdout.write` at the JS level
 * entirely -- monkey-patching `process.stdout.write` in an in-process boot
 * cannot intercept it. The only reliable capture mechanism is a real OS
 * pipe, which means spawning the server as a genuine child process with
 * `stdout: 'pipe'` and reading its stream.
 *
 * ============================================================================
 * WHAT THIS SCRIPT VERIFIES
 * ============================================================================
 *
 * Four webhook scenarios against the SAME registered repository, all in one
 * run:
 *
 *   1. POSITIVE CONTROL: `issues` `closed` action. Unaffected by this PR --
 *      fans out via the OLD per-session loop to every worktree session of
 *      the repository (D and T), never to the `quick` delegate session.
 *      Confirmed via a direct read of the disposable server's own SQLite
 *      file for `inbound_event_notifications` rows.
 *
 *   2. NEGATIVE CONTROL: `issues` `labeled` action, a label that does NOT
 *      match the repository's configured trigger label. Zero notification
 *      rows for this event, and the server's own stdout contains the exact
 *      log message `resolveIssueLabeledTargets` (resolve-targets.ts) emits
 *      when the labels do not match -- proof the code path executed rather
 *      than merely produced no observable effect.
 *
 *   3. POSITIVE: `issues` `labeled` action, a matching label (deliberately
 *      cased differently than the repository's configured trigger-label
 *      config, exercising `matchesAnyTriggerLabel`'s case-insensitive
 *      compare rather than an exact-string match a naive `===` would also
 *      pass). Routes exclusively to the repository's DESIGNATED SET -- D
 *      and D2, both designated via real `set_orchestrator_session` calls
 *      (Issue #1716: a Repository row holds a set of designated sessions,
 *      and delivery goes to every live one) -- confirmed by reading both
 *      D's and D2's real worker output files for the
 *      `[inbound:issue:labeled]` PTY-notification tag. T (a plain worktree
 *      session of the same repository) and the delegate (a `quick` child
 *      session of D) must NOT receive it -- this is the whole point of R2's
 *      early-return replacing the old per-session fan-out for this event
 *      type.
 *
 *   4. POSITIVE: `issues` `opened` action with a label set (not `labeled`'s
 *      single added-label shape) that includes the matching trigger label
 *      among others -- exercises `parseIssueOpened`'s full-label-set
 *      matching path, distinct from scenario 3's added-label-only path.
 *      Same D-and-D2-not-T assertion shape as scenario 3, on a different
 *      issue number so the two are distinguishable if debugging is needed.
 *
 *   4b. POSITIVE (Issue #1716 + Issue #2204, a PAUSED designated session is
 *      a DEFERRED target, never skipped, never auto-removed): D2 is PAUSED
 *      via `POST /:id/pause` (absent from the live session manager, DB row
 *      preserved) and the scenario 3 shape is posted again. D receives the
 *      PTY tag; D2 gets no PTY write of the notification (no `[inbound:` text appended to its output file) AND exactly
 *      one new `kind = 'inbound-event'` row exists in
 *      `deferred_worker_notifications` for D2's agent worker (read through
 *      a read-only SQLite handle, baseline-relative, scoped by session and
 *      worker id); T's output file is unchanged; the server's own stdout
 *      contains the paused-selection record `resolveIssueLabeledTargets`
 *      logs ("... routed to a paused designated orchestrator session;
 *      delivery will be deferred to its resume digest") naming D2; and
 *      `GET /api/repositories/:id` still lists D2 in
 *      `orchestratorSessionIds`. D2 stays paused for scenarios 5-7, which
 *      therefore also exercise "a paused designated session is a deferred
 *      fallback target".
 *
 *   4c. POSITIVE (Issue #1739, inbound delivery to an EMBEDDED-agent
 *      worker): an `openai-api` embedded-agent definition is created
 *      through the real `POST /api/embedded-agents`, pointed at a stub
 *      OpenAI-compatible provider hosted in this process (`Bun.serve`,
 *      scripted final answer, no tool calls, every request recorded); a
 *      fourth worktree session E is created with that definition as its
 *      initial worker (`embeddedAgentId`; no PTY `agent` worker at all)
 *      and designated through a real `set_orchestrator_session` call, so
 *      the set reads {D, D2, E}. The scenario 3 shape is posted again:
 *      D receives the PTY tag as before; E's worker -- created dormant,
 *      never activated by the smoke -- is woken by the event itself
 *      (`deliverWorkerNotification` -> `sendSystemNotification` ->
 *      `deliverUserTurn` -> `ensureDeliverable`) and its NDJSON output
 *      file gains, after the baseline captured before the POST, a
 *      `user-message` event with `notification.kind === 'inbound-event'`
 *      whose text carries `[inbound:issue:labeled]` (read only after the
 *      turn settles: stub answered + `state: 'idle'`); the stub saw
 *      exactly one chat request since the POST, carrying that tag text
 *      (the activation-on-delivery proof); T does not receive; and the
 *      server's stdout since the POST does NOT contain the "no agent
 *      worker to deliver to" skip reason naming E. On the pre-fix tree
 *      every E assertion fails and that skip line IS present naming E.
 *
 *   5. POSITIVE (Issue #1661, main-push fallback): a `workflow_run`
 *      `completed`/`success` event on `head_branch: 'main'`, matching zero
 *      registered sessions (neither D's nor T's worktreeId). Routes to D
 *      (the live designated Orchestrator session) via `resolveTargets`'s
 *      designated-session fallback -- confirmed by reading D's real worker
 *      output file for the `[inbound:ci:completed]` tag. T must NOT receive
   *      it. The paused D2 (designated) gets NO PTY write (output file
 *      unchanged) but exactly one new `inbound-event` deferred row for the
 *      fallback event (baseline-relative). E (the
 *      embedded-designated session from 4c) MUST receive it too, as the
 *      same NDJSON `inbound-event` user-message shape on the
 *      `[inbound:ci:completed]` tag with exactly one more stub request
 *      (Issue #1739: the fallback path for an embedded designated
 *      session). `head_sha` is omitted so `job-handler.ts`'s `ciCompletionChecker`
 *      gate never runs (it only fires when `commitSha` is present), avoiding
 *      a pointless real `gh api` call against a nonexistent repo.
 *
 *   6. POSITIVE (Issue #1661 + Issue #2204, a PAUSED parent is a deferred
 *      target; no fallback): a third worktree session O is created with
 *      `parentSessionId` pointing at a real session P, which is then PAUSED
 *      via `POST /:id/pause` (P leaves the live session manager, DB row
 *      preserved). The same `workflow_run` shape as scenario 5, with
 *      `head_branch` matching O's worktreeId, routes to O (direct branch
 *      match, PTY tag) and to P as a deferred target (exactly one new
 *      `inbound-event` row for P's agent worker, baseline-relative).
 *      Because the paused parent counts as the parent target, the
 *      designated-session fallback does NOT fire: D's output file is
 *      unchanged, read after O's tag and P's deferred row were seen plus a
 *      short settle (an absence read too early passes falsely). T receives
 *      nothing. The dead-parent fallback itself is scenario 7.
 *
   *   7. POSITIVE (Issue #1677, deleted-parent fallback + no job retry; the
 *      only dead-parent fallback case now that a paused parent is a target): a
 *      fourth worktree session Q is created with `parentSessionId` pointing
 *      at a real session R, which is then genuinely DELETED via
 *      `DELETE /api/sessions/:id` -- unlike scenario 6's pause, this removes
 *      R's row from the `sessions` table entirely, reproducing the exact
 *      FOREIGN KEY-constraint shape Issue #1677 fixed (a resolved target
 *      whose `sessionId` has no corresponding `sessions` row at all). The
 *      same `workflow_run` shape as scenarios 5-6, with `head_branch`
 *      matching Q's worktreeId, routes to BOTH Q (direct branch match) and D
 *      (fallback, since Q's parent R no longer exists) -- confirmed by
 *      reading both Q's and D's real worker output files; T must receive
 *      neither. This scenario additionally opens a read-only handle on the
 *      disposable server's own `jobs` table and asserts the job that
 *      processed this webhook has `status = 'completed'` and `attempts = 0`
 *      -- direct proof that Issue #1677's per-target failure isolation
 *      stopped this defect from crashing and retrying the whole job.
 *
 * ============================================================================
 * WHAT IS REAL HERE
 * ============================================================================
 *
 *   - a real disposable server process (`bun packages/server/src/index.ts`),
 *     booted exactly as `bun run dev` would, under a disposable
 *     `AGENT_CONSOLE_HOME`;
 *   - a real, signed GitHub webhook payload (HMAC-SHA256, matching
 *     `GitHubServiceParser.authenticate` byte-for-byte) posted over real
 *     HTTP to the real `/webhooks/github` route;
 *   - the real async job queue (`appContext.jobQueue.enqueue`), the real
 *     `createInboundEventJobHandler`, the real `resolveTargets`, and the
 *     real `AgentWorkerHandler` / `UINotificationHandler`;
 *   - a real disposable git repository with a real `origin` remote, real
 *     `git worktree add` worktrees for D, D2, T, (scenario 6) O and P, and
 *     (scenario 7) Q and R, and real `getOrgRepoFromPath` remote-URL
 *     resolution (local-only, no network);
 *   - real sessions and real PTY-backed `agent` workers created via the
 *     real `POST /api/sessions` route (the default `claude-code-builtin`
 *     agent, spawned interactively with no prompt sent -- no LLM API call);
 *   - two real `set_orchestrator_session` MCP calls (D, then D2) over real
 *     `/mcp` JSON-RPC, and a real `GET /api/repositories/:id` read of the
 *     resulting designated set;
 *   - real `POST /:id/pause` calls (scenario 4b: D2; scenario 6: P) to
 *     remove a session from the live session manager while preserving its
 *     DB row;
 *   - a real `DELETE /api/sessions/:id` call (scenario 7) to remove session
 *     R's row from the `sessions` table entirely;
 *   - (scenario 4c / 5-E) a real `POST /api/embedded-agents` definition, a
 *     real worktree session E whose initial worker is that embedded agent
 *     (`embeddedAgentId`), a third real `set_orchestrator_session` call, a
 *     real embedded-agent loop subprocess spawned by the disposable server
 *     on delivery (the real `openai-api` engine, talking to the in-process
 *     stub provider over real HTTP), and E's real NDJSON worker output
 *     file. The ONLY substitution is the provider behind the definition's
 *     `baseUrl` -- upstream of and outside the delivery chain under test.
 *
 * Needs `git` and a `claude` binary on `PATH`. The scratch folder is kept, and
 * its path printed, when the run does not pass.
 *
 * Usage:
 *   NODE_ENV=development bun scripts/smoke/check-webhook-issue-label-routing.ts
 *   (NODE_ENV must be set explicitly; the smoke refuses to guess.)
 *
 * Exit codes:
 *   0  all assertions passed
 *   1  one or more assertions failed (a real regression)
 *   2  bad usage / the smoke could not run (server failed to boot, git
 *      commands failed, etc.)
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createScratchGitRepo, type ScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { assertNoClaudeAuth, seedIsolatedClaudeConfig } from './isolated-claude-config.js';
import { startStubAnthropicApi, STUB_REPLY, type StubAnthropicApi } from './stub-anthropic-api.js';

const REPO_ROOT = new URL('../..', import.meta.url).pathname;

// ---------------------------------------------------------------------------
// Mini assertion harness -- same shape as this repo's other server-story
// smokes (e.g. `check-artifact-server-story-e2e.mjs`).
// ---------------------------------------------------------------------------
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

function signWebhookPayload(payload: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

/**
 * Terminal output without escape sequences and whitespace: the CLI places words
 * with cursor moves and wraps the line.
 */
function squash(output: string): string {
  return output
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b./g, '')
    .replace(/\s/g, '');
}

/** Each notice in a terminal output delta, from its tag to the next one. */
function notices(delta: string): string[] {
  return squash(delta).split('[inbound:').slice(1);
}

/**
 * A scenario looks for its own notice, never for a tag alone: an older notice can
 * still be waiting, and the CLI writes earlier ones again when it redraws.
 *
 * Every absence check below uses one of these two, and the same run shows that
 * the matcher can find that scenario's notice, on the session that must get it.
 * Measured for the paused session in scenario 4b: with the pause left out, its
 * "got NO PTY write" assertion fails.
 */
function hasIssueNotice(delta: string, issueNumber: number): boolean {
  return notices(delta).some(
    (n) => n.startsWith('issue:labeled]') && n.includes(`summary='Issue#${issueNumber}labeled`),
  );
}

/** The CI scenarios share one summary; the branch tells them apart. */
function hasCiNotice(delta: string, branch: string): boolean {
  return notices(delta).some((n) => n.startsWith('ci:completed]') && n.includes(`branch=${branch}url=`));
}

/** Where each tag sits in a delta, for a failed absence check. */
function describeNotices(delta: string): string {
  const found = notices(delta).map((n) => `[inbound:${n.slice(0, 220)}`);
  return `raw '[inbound:' at ${delta.indexOf('[inbound:')} of ${delta.length}; ${found.length} notice(s): ${JSON.stringify(found)}`;
}

async function postWebhook(baseUrl: string, githubEvent: string, bodyObj: unknown, secret: string): Promise<Response> {
  const bodyString = JSON.stringify(bodyObj);
  return fetch(`${baseUrl}/webhooks/github`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-github-event': githubEvent,
      'x-hub-signature-256': signWebhookPayload(bodyString, secret),
    },
    body: bodyString,
  });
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
// /mcp endpoint, same pattern as `check-artifact-server-story-e2e.mjs`.
// ---------------------------------------------------------------------------
async function initializeMcp(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'webhook-issue-label-routing-smoke', version: '1.0.0' } },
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

async function callMcpTool(baseUrl: string, mcpSessionId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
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
  if (json.result?.isError) {
    bail(`MCP tool ${name} returned an error result: ${text}`);
  }
  if (!text) {
    bail(`MCP tool ${name} returned no text content: ${JSON.stringify(json)}`);
  }
  return JSON.parse(text);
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

async function main(): Promise<void> {
  // NODE_ENV-sensitive (Issue #1289): this smoke boots the real
  // `packages/server/src/index.ts` as a child process, inheriting the
  // parent's `NODE_ENV` via `...process.env`. `index.ts` (L186) gates
  // static-file serving on `NODE_ENV === 'production'`, which caches
  // `packages/server/src/public/index.html` at startup -- a path that
  // does not exist on an unbuilt dev tree. Silently defaulting `NODE_ENV`
  // the way `./_env.ts` does for neutral smokes would crash the child's
  // boot with an ENOENT, rather than exercising the behaviour this smoke
  // verifies. Listed in `NODE_ENV_SENSITIVE_SMOKES`
  // (scripts/smoke/__tests__/node-env-discipline.test.ts).
  if (!process.env.NODE_ENV) {
    console.error(
      'check-webhook-issue-label-routing.ts: NODE_ENV must be set explicitly (production|development|test) -- this smoke verifies behaviour that depends on it; refusing to guess.',
    );
    process.exit(2);
  }

  process.chdir(REPO_ROOT);

  const runId = `${process.pid}-${Date.now()}`;
  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), 'agent-console-webhook-label-smoke-'));
  const disposableHome = path.join(scratchRoot, 'home');
  const worktreeDDir = path.join(scratchRoot, 'worktree-d');
  const worktreeD2Dir = path.join(scratchRoot, 'worktree-d2');
  const worktreeTDir = path.join(scratchRoot, 'worktree-t');
  mkdirSync(disposableHome, { recursive: true });
  console.log(`==> scratch root: ${scratchRoot}`);

  const port = getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const webhookSecret = `smoke-webhook-secret-${runId}`;
  const nonceOrg = `smoke-org-${process.pid}`;
  const nonceRepo = `smoke-repo-${process.pid}`;
  const configuredTriggerLabel = `Smoke-Trigger-${process.pid}`; // deliberately mixed case
  const webhookTriggerLabel = `smoke-trigger-${process.pid}`; // different case than config

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let stdoutBuf = '';
  let stderrBuf = '';
  // Scenario 4c / 5-E state that the `finally` block needs: the in-process
  // stub provider (stopped AFTER the child server has exited, so no loop
  // request is ever cut off mid-flight), the embedded-designated session E
  // (deleted through the real route BEFORE the server is killed, so its
  // embedded worker is deactivated gracefully and its output flushed
  // before the disposable home is removed), and the stub's request log,
  // printed on failure so a red E assertion can be attributed.
  let stubServer: ReturnType<typeof Bun.serve> | undefined;
  let sessionEId: string | undefined;
  let printStubStateOnFailure: (() => void) | undefined;
  let anthropicStub: StubAnthropicApi | undefined;
  let completed = false;

  try {
    // -----------------------------------------------------------------
    // Disposable git repository with a real `origin` remote.
    // -----------------------------------------------------------------
    console.log('==> setting up disposable git repository with a fake origin remote');
    // `scratchRoot` is already under os.tmpdir() -- it doubles as `parentDir`
    // here, and the scratch repo is removed along with the rest of
    // `scratchRoot` in the `finally` block below, no separate cleanup().
    scratchRepo = await createScratchGitRepo({ parentDir: scratchRoot, name: 'repo-' });
    const repoDir = scratchRepo.dir;
    await git(['remote', 'add', 'origin', `https://github.com/${nonceOrg}/${nonceRepo}.git`], repoDir);
    await git(['worktree', 'add', worktreeDDir, '-b', 'smoke-branch-d'], repoDir);
    await git(['worktree', 'add', worktreeD2Dir, '-b', 'smoke-branch-d2'], repoDir);
    await git(['worktree', 'add', worktreeTDir, '-b', 'smoke-branch-t'], repoDir);

    // -----------------------------------------------------------------
    // An isolated `CLAUDE_CONFIG_DIR` with the scratch folders pre-trusted:
    // a folder the CLI has never seen stops at "Do you trust the files in
    // this folder?". The minimal base also marks onboarding done.
    // -----------------------------------------------------------------
    console.log('==> seeding an isolated CLAUDE_CONFIG_DIR with pre-trusted worktree paths');
    const claudeConfigDir = path.join(scratchRoot, 'claude-config');
    const claudeConfigPath = path.join(claudeConfigDir, '.claude.json');
    // The repository root too: the CLI can ask about the repository of a worktree it was opened in.
    seedIsolatedClaudeConfig(claudeConfigDir, [repoDir, worktreeDDir, worktreeD2Dir, worktreeTDir], { base: 'minimal' });

    /**
     * Merge one more pre-trusted project path into the in-memory config and
     * re-write it to disk. Extracted (Issue #1661, scenario 6) so a
     * worktree created AFTER the disposable server has already started
     * (session O, added for the paused-parent scenario) can still be
     * pre-trusted -- the config file is read by the `claude` CLI process at
     * its own PTY-spawn time, not just once at server bring-up, so
     * appending to the same on-disk file the running server's
     * `CLAUDE_CONFIG_DIR` already points at is sufficient; no server
     * restart is needed.
     */
    function addTrustedProject(projectPath: string): void {
      const config = JSON.parse(readFileSync(claudeConfigPath, 'utf-8')) as { projects?: Record<string, unknown> };
      config.projects = { ...config.projects, [projectPath]: { hasTrustDialogAccepted: true } };
      writeFileSync(claudeConfigPath, JSON.stringify(config), { mode: 0o600 });
    }

    // -----------------------------------------------------------------
    // Server bring-up: real child process (see header comment for why).
    // -----------------------------------------------------------------
    console.log(`==> disposable AGENT_CONSOLE_HOME: ${disposableHome}`);
    console.log(`==> disposable server target: ${baseUrl}`);

    const claudePath = Bun.which('claude');
    if (!claudePath) bail('no `claude` on PATH');
    const claudeBinary = realpathSync(claudePath);
    const userHome = path.join(scratchRoot, 'user-home');
    const binDir = path.join(scratchRoot, 'bin');
    mkdirSync(userHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    symlinkSync(claudeBinary, path.join(binDir, 'claude'));

    const quiet = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
    /** Everything the CLI and the server inherit: nothing of this process's environment beyond these. */
    const cleanEnv = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: userHome,
      // Not the caller's shell: zsh and fish do not read the `.profile` written below.
      SHELL: '/bin/bash',
      USER: os.userInfo().username,
      LOGNAME: os.userInfo().username,
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      NODE_ENV: process.env.NODE_ENV,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_SSH_COMMAND: 'false',
      GIT_TERMINAL_PROMPT: '0',
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      ...quiet,
    };
    assertNoClaudeAuth(claudeConfigDir, cleanEnv);

    anthropicStub = startStubAnthropicApi();
    const stubKey = 'sk-ant-stub-not-a-key';
    const stubEnv = { ANTHROPIC_BASE_URL: anthropicStub.baseUrl, ANTHROPIC_API_KEY: stubKey };
    // Approve the made-up key, so the CLI does not ask about it. After the
    // credential check, which takes any "ApiKey" field for a credential.
    const seeded = JSON.parse(readFileSync(claudeConfigPath, 'utf-8')) as Record<string, unknown>;
    seeded.customApiKeyResponses = { approved: [stubKey.slice(-20)], rejected: [] };
    writeFileSync(claudeConfigPath, JSON.stringify(seeded), { mode: 0o600 });
    // `CLAUDE_CODE_*` is removed from a PTY's environment, so the login shell sets it.
    writeFileSync(
      path.join(userHome, '.profile'),
      [`export PATH='${binDir}':"$PATH"`, ...Object.entries({ ...quiet, ...stubEnv }).map(([k, v]) => `export ${k}='${v}'`), ''].join('\n'),
    );

    console.log('==> preflight: `claude -p` must reach the stub before any server starts');
    const preflight = Bun.spawn({
      cmd: [claudeBinary, '-p', 'preflight-ping'],
      cwd: worktreeDDir,
      env: { ...cleanEnv, ...stubEnv },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const preflightTimer = setTimeout(() => preflight.kill(), 90_000);
    const [preflightOut, preflightErr, preflightCode] = await Promise.all([
      new Response(preflight.stdout).text(),
      new Response(preflight.stderr).text(),
      preflight.exited,
    ]);
    clearTimeout(preflightTimer);
    const reached = anthropicStub.requests.some((r) => r.path.endsWith('/v1/messages'));
    if (preflightCode !== 0 || !reached || !preflightOut.includes(STUB_REPLY)) {
      bail(`the CLI did not use the stub (exit=${preflightCode}, reached=${reached}): ${(preflightOut + preflightErr).slice(0, 500)}`);
    }

    proc = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: {
        ...cleanEnv,
        ...stubEnv,
        AGENT_CONSOLE_HOME: disposableHome,
        AUTH_MODE: 'none',
        PORT: String(port),
        HOST: '127.0.0.1',
        GITHUB_WEBHOOK_SECRET: webhookSecret,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const decoder = new TextDecoder();
    const readStdout = (async () => {
      for await (const chunk of proc!.stdout as ReadableStream<Uint8Array>) {
        stdoutBuf += decoder.decode(chunk);
      }
    })();
    const readStderr = (async () => {
      for await (const chunk of proc!.stderr as ReadableStream<Uint8Array>) {
        stderrBuf += decoder.decode(chunk);
      }
    })();
    void readStdout;
    void readStderr;

    await waitForServerReady(baseUrl);
    console.log('==> disposable server is ready');

    // getDbPath() imported live (env already set for THIS process too) so
    // this script's own DB-path resolution can never drift from
    // `lib/config.ts`'s actual logic. Also used below for
    // `computeSessionDataBaseDir` (worker output file path derivation).
    process.env.AGENT_CONSOLE_HOME = disposableHome;
    const configModule = await import('../../packages/server/src/lib/config.ts');
    const { computeSessionDataBaseDir } = await import('../../packages/server/src/lib/session-data-path.ts');
    const { SessionDataPathResolver } = await import('../../packages/server/src/lib/session-data-path-resolver.ts');
    const dbPath = configModule.getDbPath();

    // `@agent-console/shared` is not resolvable as a bare specifier from a
    // root-level script (only workspace packages get a `node_modules/
    // @agent-console/shared` symlink from `bun install`) -- imported here by
    // its actual source path instead, same convention as the server-module
    // imports directly above (scenario 7's job-status assertions need the
    // real `JOB_TYPES` / `JOB_STATUS` constants, not re-typed string literals).
    const { JOB_TYPES, JOB_STATUS } = await import('../../packages/shared/src/types/job.ts');

    // -----------------------------------------------------------------
    // Repository registration + trigger-label configuration.
    // -----------------------------------------------------------------
    console.log('\n==> registering repository + configuring trigger label');
    const registerRes = await fetch(`${baseUrl}/api/repositories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir, description: 'webhook-issue-label-routing smoke' }),
    });
    if (!registerRes.ok) bail(`Repository registration failed (status ${registerRes.status}): ${await registerRes.text()}`);
    const { repository } = (await registerRes.json()) as { repository: { id: string } };
    console.log(`==> repository registered: ${repository.id}`);

    const patchRes = await fetch(`${baseUrl}/api/repositories/${repository.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueTriggerLabels: configuredTriggerLabel }),
    });
    if (!patchRes.ok) bail(`Repository trigger-label PATCH failed (status ${patchRes.status}): ${await patchRes.text()}`);
    console.log(`==> trigger label configured: '${configuredTriggerLabel}' (webhook will use differently-cased '${webhookTriggerLabel}')`);

    // -----------------------------------------------------------------
    // Sessions D, T (real worktree sessions), and a delegate (quick child
    // of D). No agentId is passed -- session-manager.ts's createSession
    // defaults `request.agentId ?? CLAUDE_CODE_AGENT_ID` unconditionally
    // for worktree sessions, so every worktree session gets a real
    // interactive `claude` PTY worker with no prompt ever sent (no LLM
    // API call, no cost).
    // -----------------------------------------------------------------
    console.log('\n==> creating sessions D and D2 (both to be designated orchestrators) and T (plain worktree)');
    const sessionD = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-d',
      locationPath: worktreeDDir,
    });
    console.log(`==> session D created: ${sessionD.id} (workers: ${JSON.stringify(sessionD.workers.map((w) => w.type))})`);

    const sessionD2 = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-d2',
      locationPath: worktreeD2Dir,
    });
    console.log(`==> session D2 created: ${sessionD2.id} (workers: ${JSON.stringify(sessionD2.workers.map((w) => w.type))})`);

    const sessionT = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-t',
      locationPath: worktreeTDir,
    });
    console.log(`==> session T created: ${sessionT.id} (workers: ${JSON.stringify(sessionT.workers.map((w) => w.type))})`);

    const delegateSession = await createSession(baseUrl, {
      type: 'quick',
      locationPath: repoDir,
      parentSessionId: sessionD.id,
    });
    console.log(`==> delegate session created: ${delegateSession.id} (parentSessionId=${sessionD.id})`);

    const agentWorkerD = sessionD.workers.find((w) => w.type === 'agent');
    const agentWorkerD2 = sessionD2.workers.find((w) => w.type === 'agent');
    const agentWorkerT = sessionT.workers.find((w) => w.type === 'agent');
    if (!agentWorkerD) bail('session D has no agent worker');
    if (!agentWorkerD2) bail('session D2 has no agent worker');
    if (!agentWorkerT) bail('session T has no agent worker');

    // -----------------------------------------------------------------
    // Designate D AND D2 as the repository's Orchestrators via real MCP
    // calls (Issue #1716: each call adds the calling session to the row's
    // designated SET; D2's add must leave D's designation in place).
    // -----------------------------------------------------------------
    console.log('\n==> designating D and D2 as repository Orchestrators via set_orchestrator_session');
    const mcpSessionId = await initializeMcp(baseUrl);
    const designateResultD = (await callMcpTool(baseUrl, mcpSessionId, 'set_orchestrator_session', {
      sessionId: sessionD.id,
    })) as { repositoryId: string; orchestratorSessionIds: string[] };
    expect(
      Array.isArray(designateResultD.orchestratorSessionIds) && designateResultD.orchestratorSessionIds.includes(sessionD.id),
      'set_orchestrator_session adds D to the designated set',
      JSON.stringify(designateResultD),
    );
    const designateResultD2 = (await callMcpTool(baseUrl, mcpSessionId, 'set_orchestrator_session', {
      sessionId: sessionD2.id,
    })) as { repositoryId: string; orchestratorSessionIds: string[] };
    expect(
      Array.isArray(designateResultD2.orchestratorSessionIds) &&
        designateResultD2.orchestratorSessionIds.includes(sessionD.id) &&
        designateResultD2.orchestratorSessionIds.includes(sessionD2.id) &&
        designateResultD2.orchestratorSessionIds.length === 2,
      "set_orchestrator_session adds D2 WITHOUT displacing D (set is exactly {D, D2})",
      JSON.stringify(designateResultD2),
    );

    /** Read the designated set back through the real REST route (the same row the routing reads). */
    async function readDesignatedSet(): Promise<string[]> {
      const res = await fetch(`${baseUrl}/api/repositories/${repository.id}`);
      if (!res.ok) bail(`GET /api/repositories/:id failed (status ${res.status}): ${await res.text()}`);
      const body = (await res.json()) as { repository: { orchestratorSessionIds: string[] } };
      return body.repository.orchestratorSessionIds;
    }

    // -----------------------------------------------------------------
    // Worker output file path derivation -- read `data_scope` /
    // `data_scope_slug` directly from the disposable server's own SQLite
    // file (the same source of truth `SessionManager.getPathResolverForSessionId`
    // reads from in-process) and feed them into the SAME pure path-resolution
    // helpers the server uses, rather than re-deriving the org/repo slug
    // ourselves -- this can never drift from what the server actually wrote.
    // -----------------------------------------------------------------
    const { Database: BunDatabase } = await import('bun:sqlite');
    // Loaded here, not at the top: it pulls in the server's logger, which must not load before the NODE_ENV check.
    const { DATABASE_BUSY_TIMEOUT_MS } = await import('../../packages/server/src/database/sqlite-lock-handling.js');
    /** A read that meets the server's write lock waits for it instead of failing with SQLITE_BUSY. */
    function openReadOnly() {
      const handle = new BunDatabase(dbPath, { readonly: true });
      handle.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
      return handle;
    }

    async function resolveWorkerOutputPath(sessionId: string, workerId: string): Promise<string> {
      const sqliteHandle = openReadOnly();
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

    const outputPathD = await resolveWorkerOutputPath(sessionD.id, agentWorkerD.id);
    const outputPathD2 = await resolveWorkerOutputPath(sessionD2.id, agentWorkerD2.id);
    const outputPathT = await resolveWorkerOutputPath(sessionT.id, agentWorkerT.id);
    console.log(`==> D's worker output file: ${outputPathD}`);
    console.log(`==> D2's worker output file: ${outputPathD2}`);
    console.log(`==> T's worker output file: ${outputPathT}`);

    function readOutputFileSafe(p: string): string {
      try {
        return existsSync(p) ? readFileSync(p, 'utf-8') : '';
      } catch {
        return '';
      }
    }

    // D and T's agent-worker PTYs start a real login shell and only TYPE
    // the actual `claude` command into it asynchronously, once a
    // sentinel string echoed by shell startup is observed in the PTY's own
    // output (see worker-manager.ts's sentinel-spawn mechanism). Firing a
    // webhook notification (which itself types into the SAME PTY stdin)
    // before that sentinel-triggered injection has completed races with
    // it: the notification's bytes can land ahead of the auto-typed
    // `claude` command in the shell's input queue, corrupting the command
    // line and leaving a plain interactive shell behind instead of a
    // running `claude` TUI. Wait out that startup window up front so every
    // scenario below observes a stable, already-running `claude` process.
    // Measured empirically in this environment; not a documented contract.
    console.log('==> waiting for D/D2/T PTY startup (sentinel-triggered claude command injection) to settle');
    await Bun.sleep(8_000);

    async function countNotificationRows(eventType: string, sessionIds: string[]): Promise<Record<string, number>> {
      const sqliteHandle = openReadOnly();
      try {
        const counts: Record<string, number> = {};
        for (const sessionId of sessionIds) {
          const row = sqliteHandle
            .query('SELECT COUNT(*) as c FROM inbound_event_notifications WHERE event_type = ? AND session_id = ?')
            .get(eventType, sessionId) as { c: number };
          counts[sessionId] = row.c;
        }
        return counts;
      } finally {
        sqliteHandle.close();
      }
    }

    /**
     * Rows in `deferred_worker_notifications` for one worker, optionally
     * narrowed to a kind. A paused session is a deferred TARGET: the delivery
     * seam stores the notification here for the resume digest instead of
     * writing to a PTY. Scoped by session AND worker id so another session's
     * rows can never satisfy an assertion; callers compare against a baseline
     * captured before the POST.
     */
    function countDeferredRows(sessionId: string, workerId: string, kind: string): number {
      const sqliteHandle = openReadOnly();
      try {
        const row = sqliteHandle
          .query('SELECT COUNT(*) as c FROM deferred_worker_notifications WHERE session_id = ? AND worker_id = ? AND kind = ?')
          .get(sessionId, workerId, kind) as { c: number };
        return row.c;
      } finally {
        sqliteHandle.close();
      }
    }

    /**
     * Whether `stdoutSince` holds a record with `msg` that names `sessionId`
     * within the same log record (a +/-800-char window around each occurrence
     * of the message: pino-pretty prints message and fields on adjacent
     * lines, JSON mode prints the fields before `msg`).
     */
    function recordNaming(stdoutSince: string, msg: string, sessionId: string): boolean {
      let idx = stdoutSince.indexOf(msg);
      while (idx !== -1) {
        if (stdoutSince.slice(Math.max(0, idx - 800), idx + msg.length + 800).includes(sessionId)) return true;
        idx = stdoutSince.indexOf(msg, idx + msg.length);
      }
      return false;
    }

    // ===================================================================
    // SCENARIO 1: positive control -- `issues` `closed` fans out via the
    // OLD per-session loop to every worktree session (D and T), never to
    // the `quick` delegate.
    // ===================================================================
    console.log('\n==> SCENARIO 1: issues/closed (positive control, unaffected by this PR)');
    const closedRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'closed',
        issue: { number: 1001, title: 'Scenario 1 closed issue', html_url: null, updated_at: null },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(closedRes.status === 200, 'SCENARIO 1: POST /webhooks/github returns 200', `status=${closedRes.status}`);
    await closedRes.text();

    const scenario1Found = await waitFor(async () => {
      const counts = await countNotificationRows('issue:closed', [sessionD.id, sessionT.id, delegateSession.id]);
      return counts[sessionD.id] > 0 && counts[sessionT.id] > 0;
    }, 10_000, 'issue:closed notification rows for D and T');
    const scenario1Counts = await countNotificationRows('issue:closed', [sessionD.id, sessionT.id, delegateSession.id]);
    expect(scenario1Found, 'SCENARIO 1: D and T both received issue:closed notifications', JSON.stringify(scenario1Counts));
    expect(scenario1Counts[delegateSession.id] === 0, 'SCENARIO 1: the quick delegate session received no issue:closed notification', JSON.stringify(scenario1Counts));

    // ===================================================================
    // SCENARIO 2: negative control -- a non-matching label.
    // ===================================================================
    console.log('\n==> SCENARIO 2: issues/labeled, non-matching label (negative control)');
    const beforeScenario2Counts = await countNotificationRows('issue:labeled', [sessionD.id, sessionT.id, delegateSession.id]);
    const labeledMismatchRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'labeled',
        label: { name: 'totally-unrelated-label' },
        issue: { number: 1002, title: 'Scenario 2 non-matching label', html_url: null, updated_at: null },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(labeledMismatchRes.status === 200, 'SCENARIO 2: POST /webhooks/github returns 200', `status=${labeledMismatchRes.status}`);
    await labeledMismatchRes.text();

    // No positive event to poll FOR here -- settle on a fixed generous
    // window, then check once (steady-state negative assertion).
    await Bun.sleep(2000);
    const afterScenario2Counts = await countNotificationRows('issue:labeled', [sessionD.id, sessionT.id, delegateSession.id]);
    expect(
      afterScenario2Counts[sessionD.id] === beforeScenario2Counts[sessionD.id] &&
        afterScenario2Counts[sessionT.id] === beforeScenario2Counts[sessionT.id] &&
        afterScenario2Counts[delegateSession.id] === beforeScenario2Counts[delegateSession.id],
      'SCENARIO 2: zero new issue:labeled notification rows for the non-matching label',
      `before=${JSON.stringify(beforeScenario2Counts)} after=${JSON.stringify(afterScenario2Counts)}`,
    );
    // Exact wording confirmed by reading resolve-targets.ts's
    // resolveIssueLabeledTargets log call directly (see this smoke's
    // registration entry in smoke-verification-server.md for the citation).
    expect(
      stdoutBuf.includes("issue:labeled event did not match repository's configured trigger labels"),
      "SCENARIO 2: server stdout contains resolve-targets.ts's non-match log message",
      `stdout tail: ${stdoutBuf.slice(-2000)}`,
    );

    // ===================================================================
    // SCENARIO 3: matching label, `labeled` action -- D and D2 (the
    // designated set), never T.
    // ===================================================================
    console.log('\n==> SCENARIO 3: issues/labeled, matching label (D and D2, not T)');
    const beforeD3 = readOutputFileSafe(outputPathD);
    const beforeD23 = readOutputFileSafe(outputPathD2);
    const beforeT3 = readOutputFileSafe(outputPathT);
    const labeledMatchRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'labeled',
        label: { name: webhookTriggerLabel },
        issue: { number: 1003, title: 'Scenario 3 matching label', html_url: null, updated_at: null },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(labeledMatchRes.status === 200, 'SCENARIO 3: POST /webhooks/github returns 200', `status=${labeledMatchRes.status}`);
    await labeledMatchRes.text();

    // The generous timeout accounts for the real interactive `claude` CLI's
    // own cold-start latency inside the PTY (auth/session/MCP-config
    // checks) -- the notification's bytes are written to the PTY's stdin
    // immediately, but the TUI may not render (and therefore echo) them
    // into the captured output stream until it has finished initializing.
    // Measured empirically: an earlier 10s budget was too tight in this
    // environment.
    const scenario3TagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasIssueNotice(content.slice(beforeD3.length), 1003);
    }, 45_000, "D's output file to contain [inbound:issue:labeled]");
    expect(scenario3TagFound, 'SCENARIO 3: D received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD).slice(beforeD3.length).slice(-500));

    const scenario3D2TagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD2);
      return hasIssueNotice(content.slice(beforeD23.length), 1003);
    }, 45_000, "D2's output file to contain [inbound:issue:labeled]");
    expect(scenario3D2TagFound, 'SCENARIO 3: D2 (second designated session) ALSO received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD2).slice(beforeD23.length).slice(-500));

    const afterT3 = readOutputFileSafe(outputPathT);
    expect(
      !hasIssueNotice(afterT3.slice(beforeT3.length), 1003),
      'SCENARIO 3: T did NOT receive the [inbound:issue:labeled] PTY notification',
      describeNotices(afterT3.slice(beforeT3.length)),
    );
    const afterScenario3DelegateNotif = await countNotificationRows('issue:labeled', [delegateSession.id]);
    expect(
      afterScenario3DelegateNotif[delegateSession.id] === beforeScenario2Counts[delegateSession.id],
      'SCENARIO 3: the delegate session received no issue:labeled notification row',
      JSON.stringify(afterScenario3DelegateNotif),
    );

    // ===================================================================
    // SCENARIO 4: matching label, `opened` action (full label set) -- D and
    // D2, never T.
    // ===================================================================
    console.log('\n==> SCENARIO 4: issues/opened, full label set including the matching label (D and D2, not T)');
    const beforeD4 = readOutputFileSafe(outputPathD);
    const beforeD24 = readOutputFileSafe(outputPathD2);
    const beforeT4 = readOutputFileSafe(outputPathT);
    const openedRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'opened',
        issue: {
          number: 1004,
          title: 'Scenario 4 opened with full label set',
          html_url: null,
          updated_at: null,
          labels: [{ name: 'unrelated' }, { name: webhookTriggerLabel }],
        },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(openedRes.status === 200, 'SCENARIO 4: POST /webhooks/github returns 200', `status=${openedRes.status}`);
    await openedRes.text();

    const scenario4TagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasIssueNotice(content.slice(beforeD4.length), 1004);
    }, 45_000, "D's output file to contain [inbound:issue:labeled] (scenario 4)");
    expect(scenario4TagFound, 'SCENARIO 4: D received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD).slice(beforeD4.length).slice(-500));

    const scenario4D2TagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD2);
      return hasIssueNotice(content.slice(beforeD24.length), 1004);
    }, 45_000, "D2's output file to contain [inbound:issue:labeled] (scenario 4)");
    expect(scenario4D2TagFound, 'SCENARIO 4: D2 (second designated session) ALSO received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD2).slice(beforeD24.length).slice(-500));

    const afterT4 = readOutputFileSafe(outputPathT);
    expect(
      !hasIssueNotice(afterT4.slice(beforeT4.length), 1004),
      'SCENARIO 4: T did NOT receive the [inbound:issue:labeled] PTY notification',
      describeNotices(afterT4.slice(beforeT4.length)),
    );

    // ===================================================================
    // SCENARIO 4b (Issue #1716, paused-session deferral of Issue #2204): a
    // designated session that is PAUSED is a deferred TARGET, never skipped
    // and never auto-removed. Pause D2 (its DB row survives; it leaves the
    // live session manager), post the scenario 3 shape again, and assert: D
    // still receives over the PTY; the paused D2 gets NO PTY write (its
    // no `[inbound:` text in its output file) but exactly one new `inbound-event` row in
    // `deferred_worker_notifications` for its agent worker (baseline-relative,
    // scoped by session and worker id); T does not receive; the server logged
    // the paused-selection record naming D2 (the routing decision is
    // attributed to the code path, not to silence); and the row STILL lists
    // D2 as designated.
    // ===================================================================
    console.log('\n==> SCENARIO 4b: issues/labeled, matching label, with D2 PAUSED (D over PTY; D2 deferred, still designated)');
    const pauseD2Res = await fetch(`${baseUrl}/api/sessions/${sessionD2.id}/pause`, { method: 'POST' });
    expect(pauseD2Res.status === 200, 'SCENARIO 4b: session D2 paused successfully (absent from the live session manager, DB row preserved)', `status=${pauseD2Res.status} body=${await pauseD2Res.text().catch(() => '')}`);

    const beforeD4b = readOutputFileSafe(outputPathD);
    const beforeD24b = readOutputFileSafe(outputPathD2);
    const beforeT4b = readOutputFileSafe(outputPathT);
    const deferredD2Before4b = countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event');
    const stdoutLenBefore4b = stdoutBuf.length;
    const pausedRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'labeled',
        label: { name: webhookTriggerLabel },
        issue: { number: 1005, title: 'Scenario 4b matching label with D2 paused', html_url: null, updated_at: null },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(pausedRes.status === 200, 'SCENARIO 4b: POST /webhooks/github returns 200', `status=${pausedRes.status}`);
    await pausedRes.text();

    const scenario4bTagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasIssueNotice(content.slice(beforeD4b.length), 1005);
    }, 45_000, "D's output file to contain [inbound:issue:labeled] (scenario 4b)");
    expect(scenario4bTagFound, 'SCENARIO 4b: D (the live designated session) received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD).slice(beforeD4b.length).slice(-500));

    // The deferral is written by the same routing pass that wrote D's PTY
    // tag; poll for the row, then read the exact delta once it has landed.
    const scenario4bDeferredLanded = await waitFor(
      () => countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event') > deferredD2Before4b,
      15_000,
      "a new inbound-event deferred_worker_notifications row for D2's agent worker (scenario 4b)",
    );
    const deferredD2Delta4b = countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event') - deferredD2Before4b;
    expect(
      scenario4bDeferredLanded && deferredD2Delta4b === 1,
      "SCENARIO 4b: the paused D2 is a deferred TARGET: exactly one new kind='inbound-event' deferred_worker_notifications row for D2's agent worker",
      `before=${deferredD2Before4b} delta=${deferredD2Delta4b}`,
    );
    const afterD24b = readOutputFileSafe(outputPathD2);
    expect(
      !hasIssueNotice(afterD24b.slice(beforeD24b.length), 1005),
      'SCENARIO 4b: the paused D2 got NO PTY write of the notification (no issue:labeled notice for this issue appended to its worker output file; deferred, not delivered)',
      describeNotices(afterD24b.slice(beforeD24b.length)),
    );
    // Not a byte-equality check: a paused session has no PTY or TUI (pause kills
    // every PTY), but the output file is written by a late flush. bufferOutput
    // schedules each write-out about WORKER_OUTPUT_FLUSH_INTERVAL (~100 ms) later
    // and killWorker does not flush before it returns, so the TUI's exit-time output
    // (the window-title reset it prints on SIGTERM) lands after the byte-length
    // baseline. That failed a strict "unchanged" assertion on a real run. The
    // exit-time output can also repaint an earlier notice, so the signal is this
    // scenario's own notice (its issue number), not any `[inbound:` tag.
    const afterT4b = readOutputFileSafe(outputPathT);
    expect(
      !hasIssueNotice(afterT4b.slice(beforeT4b.length), 1005),
      'SCENARIO 4b: T did NOT receive the [inbound:issue:labeled] PTY notification',
      describeNotices(afterT4b.slice(beforeT4b.length)),
    );
    // Exact wording confirmed by reading resolve-targets.ts's
    // resolveIssueLabeledTargets paused-selection log call directly.
    //
    // Polled rather than read once: the child's pino-pretty transport
    // flushes to the pipe asynchronously, so the record can land in
    // `stdoutBuf` a moment after D's PTY notification is already visible
    // (observed once as an empty `stdoutSince4b` on an otherwise green run).
    const PAUSED_SELECTED_MSG = 'issue:labeled event routed to a paused designated orchestrator session; delivery will be deferred to its resume digest';
    const scenario4bSelectionLogged = await waitFor(
      () => recordNaming(stdoutBuf.slice(stdoutLenBefore4b), PAUSED_SELECTED_MSG, sessionD2.id),
      15_000,
      'server stdout to contain the paused-selection record naming D2 (scenario 4b)',
    );
    expect(
      scenario4bSelectionLogged,
      "SCENARIO 4b: server stdout contains resolve-targets.ts's paused-selection record naming D2",
      `stdout tail: ${stdoutBuf.slice(stdoutLenBefore4b).slice(-2000)}`,
    );
    const designatedAfterPause = await readDesignatedSet();
    expect(
      designatedAfterPause.includes(sessionD2.id) && designatedAfterPause.includes(sessionD.id),
      'SCENARIO 4b: D2 is STILL in the designated set after being selected as a deferred target (routing never auto-removes a designation)',
      JSON.stringify(designatedAfterPause),
    );

    // ===================================================================
    // SETUP for scenarios 4c / 5-E: an EMBEDDED-designated session E.
    //
    // Inbound delivery to an embedded-agent worker (the Phase 6 blocker
    // this scenario exists for): `AgentWorkerHandler` routes through
    // `SessionManager.deliverWorkerNotification`, whose embedded branch is
    // `sendSystemNotification` -> `deliverUserTurn` -> `ensureDeliverable`
    // (activates a dormant worker before delivery). E's worker is created
    // DORMANT (an embedded-agent worker is never spawned at creation) and
    // is woken by the inbound event itself -- which is why "the stub saw
    // exactly one chat request since the POST" is the activation-on-
    // delivery proof, not merely a delivery proof.
    //
    // FREE AND DETERMINISTIC, like the rest of this smoke: the worker's
    // `openai-api` definition points at a stub OpenAI-compatible provider
    // hosted in THIS process (`Bun.serve`, port 0) that answers every
    // `POST /v1/chat/completions` with a scripted final assistant message
    // and no tool calls (same shape as `check-embedded-agent-bash-env.ts`'s
    // stub). No LLM, no provider key beyond a fake `apiKeyRef` entry in the
    // disposable home's `provider-keys.json`.
    // ===================================================================
    console.log('\n==> SETUP E: stub OpenAI-compatible provider + openai-api definition + embedded-designated worktree session E');
    interface StubChatRequest {
      at: number;
      body: unknown;
    }
    const stubRequests: StubChatRequest[] = [];
    const sseEvent = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
    const finalAnswerSse = (): string =>
      sseEvent({ choices: [{ delta: { content: 'Acknowledged.' }, finish_reason: null }] }) +
      sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n';
    stubServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          const body = (await req.json()) as unknown;
          stubRequests.push({ at: Date.now(), body });
          return new Response(finalAnswerSse(), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const stubBaseUrl = `http://127.0.0.1:${stubServer.port}`;
    console.log(`==> stub provider listening on ${stubBaseUrl}`);
    /** Stub requests recorded at or after `sinceMs` (the POST's wall-clock). */
    const stubRequestsSince = (sinceMs: number): StubChatRequest[] => stubRequests.filter((r) => r.at >= sinceMs);
    /** Whether a recorded chat request's messages carry `text` anywhere (string or content-part shape). */
    const stubRequestMentions = (r: StubChatRequest, text: string): boolean => JSON.stringify(r.body).includes(text);
    printStubStateOnFailure = () => {
      console.error(`==> stub provider port: ${stubServer?.port}; recorded chat requests (${stubRequests.length}):`);
      for (const r of stubRequests) {
        console.error(`  at=${new Date(r.at).toISOString()} body=${JSON.stringify(r.body).slice(0, 1500)}`);
      }
    };

    // The disposable server resolves `apiKeyRef` through
    // `<AGENT_CONSOLE_HOME>/provider-keys.json` at ACTIVATION time (not at
    // boot), so writing it now -- after the server is already up -- is
    // sufficient. The value is fake; the stub never checks it.
    const apiKeyRef = 'smoke-provider-key';
    writeFileSync(path.join(disposableHome, 'provider-keys.json'), JSON.stringify({ [apiKeyRef]: `smoke-fake-key-${runId}` }), { mode: 0o600 });

    const createDefinitionRes = await fetch(`${baseUrl}/api/embedded-agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Smoke inbound-delivery embedded Orchestrator',
        engine: 'openai-api',
        provider: { baseUrl: `${stubBaseUrl}/v1`, model: 'smoke-model', apiKeyRef },
      }),
    });
    if (createDefinitionRes.status !== 201) {
      bail(`POST /api/embedded-agents failed (status ${createDefinitionRes.status}): ${await createDefinitionRes.text()}`);
    }
    const { embeddedAgent } = (await createDefinitionRes.json()) as { embeddedAgent: { id: string } };
    console.log(`==> openai-api definition created: ${embeddedAgent.id}`);

    const worktreeEDir = path.join(scratchRoot, 'worktree-e');
    await git(['worktree', 'add', worktreeEDir, '-b', 'smoke-branch-e'], repoDir);
    // `embeddedAgentId` (not `agentId`) selects an embedded-agent initial
    // worker -- the two fields are mutually exclusive on the request schema
    // (`schemas/session.ts`), and no `initialPrompt` is passed, so nothing
    // is delivered at activation other than the inbound event itself.
    const sessionE = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-e',
      locationPath: worktreeEDir,
      embeddedAgentId: embeddedAgent.id,
    });
    sessionEId = sessionE.id;
    console.log(`==> session E created: ${sessionE.id} (workers: ${JSON.stringify(sessionE.workers.map((w) => w.type))})`);
    const embeddedWorkerE = sessionE.workers.find((w) => w.type === 'embedded-agent');
    if (!embeddedWorkerE) bail('session E has no embedded-agent worker');
    expect(
      !sessionE.workers.some((w) => w.type === 'agent'),
      'SETUP E: session E has NO PTY agent worker (embedded-only -- the shape the pre-fix predicate rejected)',
      JSON.stringify(sessionE.workers.map((w) => w.type)),
    );

    const designateResultE = (await callMcpTool(baseUrl, mcpSessionId, 'set_orchestrator_session', {
      sessionId: sessionE.id,
    })) as { repositoryId: string; orchestratorSessionIds: string[] };
    const designatedWithE = await readDesignatedSet();
    expect(
      designatedWithE.includes(sessionD.id) &&
        designatedWithE.includes(sessionD2.id) &&
        designatedWithE.includes(sessionE.id) &&
        designatedWithE.length === 3,
      'SETUP E: set_orchestrator_session adds E; GET /api/repositories/:id reads the set as exactly {D, D2, E}',
      `mcp=${JSON.stringify(designateResultE)} rest=${JSON.stringify(designatedWithE)}`,
    );

    const outputPathE = await resolveWorkerOutputPath(sessionE.id, embeddedWorkerE.id);
    console.log(`==> E's worker output file (NDJSON): ${outputPathE}`);

    interface EmbeddedNdjsonLine {
      type?: string;
      state?: string;
      text?: string;
      notification?: { kind?: string };
    }
    /** Parse the NDJSON appended to E's output file after `baseline` (unparseable lines are skipped). */
    function parseNdjsonSince(p: string, baseline: string): EmbeddedNdjsonLine[] {
      return readOutputFileSafe(p)
        .slice(baseline.length)
        .split('\n')
        .filter((line) => line.length > 0)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as EmbeddedNdjsonLine];
          } catch {
            return [];
          }
        });
    }
    /** `user-message` events persisted with `notification.kind === 'inbound-event'` whose text carries `tag`. */
    function inboundNotificationEvents(lines: EmbeddedNdjsonLine[], tag: string): EmbeddedNdjsonLine[] {
      return lines.filter(
        (e) => e.type === 'user-message' && e.notification?.kind === 'inbound-event' && typeof e.text === 'string' && e.text.includes(tag),
      );
    }
    const hasIdleState = (lines: EmbeddedNdjsonLine[]): boolean => lines.some((e) => e.type === 'state' && e.state === 'idle');

    /**
     * Whether the server's stdout since a given offset contains the
     * "no agent worker to deliver to" skip reason NAMING `sessionId` --
     * i.e. the two appear within the same log record. pino-pretty (dev
     * mode) prints the message and its fields on adjacent lines, and JSON
     * mode prints the fields BEFORE `msg` on one line, so "same record" is
     * approximated by a +/-800-char window around each occurrence of the
     * message rather than by a single-line match. Returns the matching
     * window (so a failure can print the offending record verbatim) or
     * null when no occurrence names the session.
     */
    const NO_AGENT_WORKER_SKIP_MSG = 'issue:labeled event matched repository but the designated orchestrator session has no agent worker to deliver to';
    function noAgentWorkerSkipNaming(stdoutSince: string, sessionId: string): string | null {
      let idx = stdoutSince.indexOf(NO_AGENT_WORKER_SKIP_MSG);
      while (idx !== -1) {
        const window = stdoutSince.slice(Math.max(0, idx - 800), idx + NO_AGENT_WORKER_SKIP_MSG.length + 800);
        if (window.includes(sessionId)) return window;
        idx = stdoutSince.indexOf(NO_AGENT_WORKER_SKIP_MSG, idx + NO_AGENT_WORKER_SKIP_MSG.length);
      }
      return null;
    }

    // ===================================================================
    // SCENARIO 4c (Issue #1739): `issue:labeled`, matching label, with an
    // EMBEDDED-designated session E in the set (D live PTY, D2 still
    // paused). D receives the PTY tag exactly as in scenario 3; E's worker
    // -- dormant until now -- is activated on delivery and its NDJSON
    // output file gains a `user-message` event with
    // `notification.kind === 'inbound-event'` carrying the same
    // `[inbound:issue:labeled]` tag text (presence scoped by the baseline
    // captured before the POST, read only after the turn settles: the
    // stub answered and a `state: 'idle'` event landed). The stub saw
    // exactly one chat request since the POST, and that request's
    // messages carry the tag text. T does not receive. Server stdout
    // since the POST does NOT contain the "no agent worker to deliver to"
    // skip reason naming E (attribution: on the pre-fix tree that line IS
    // present naming E and every E assertion here FAILS -- Q12).
    // ===================================================================
    console.log('\n==> SCENARIO 4c: issues/labeled, matching label, EMBEDDED-designated session E (D + E receive; T does not; E woken by the event)');
    const beforeD4c = readOutputFileSafe(outputPathD);
    const beforeE4c = readOutputFileSafe(outputPathE);
    const beforeT4c = readOutputFileSafe(outputPathT);
    const stdoutLenBefore4c = stdoutBuf.length;
    expect(stubRequests.length === 0, "SCENARIO 4c: E's worker is dormant before the event (the stub has seen zero chat requests)", `stubRequests=${stubRequests.length}`);
    const postedAt4c = Date.now();
    const embeddedRes = await postWebhook(
      baseUrl,
      'issues',
      {
        action: 'labeled',
        label: { name: webhookTriggerLabel },
        issue: { number: 1006, title: 'Scenario 4c matching label with embedded-designated E', html_url: null, updated_at: null },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(embeddedRes.status === 200, 'SCENARIO 4c: POST /webhooks/github returns 200', `status=${embeddedRes.status}`);
    await embeddedRes.text();

    const scenario4cDTagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasIssueNotice(content.slice(beforeD4c.length), 1006);
    }, 45_000, "D's output file to contain [inbound:issue:labeled] (scenario 4c)");
    expect(scenario4cDTagFound, 'SCENARIO 4c: D (PTY designated session) received the [inbound:issue:labeled] PTY notification', readOutputFileSafe(outputPathD).slice(beforeD4c.length).slice(-500));

    // Settle: the stub answered AND E's loop reported idle since the
    // baseline. Read every E assertion only after this point -- a
    // presence check read early would pass before activation completed
    // and an "exactly one request" count read early is meaningless.
    const scenario4cSettled = await waitFor(
      () => stubRequestsSince(postedAt4c).length >= 1 && hasIdleState(parseNdjsonSince(outputPathE, beforeE4c)),
      60_000,
      "E's embedded worker to be activated by the event, answered by the stub, and report state:idle (scenario 4c)",
    );
    expect(scenario4cSettled, "SCENARIO 4c: E's turn settled (stub answered + state:idle persisted since the baseline)", `stubSince=${stubRequestsSince(postedAt4c).length} ndjsonTail=${readOutputFileSafe(outputPathE).slice(beforeE4c.length).slice(-800)}`);

    const e4cLines = parseNdjsonSince(outputPathE, beforeE4c);
    const e4cInbound = inboundNotificationEvents(e4cLines, '[inbound:issue:labeled]');
    expect(
      e4cInbound.length === 1,
      "SCENARIO 4c: E's NDJSON gained exactly one user-message with notification.kind='inbound-event' carrying [inbound:issue:labeled] (since the baseline)",
      `matches=${e4cInbound.length} tail=${readOutputFileSafe(outputPathE).slice(beforeE4c.length).slice(-800)}`,
    );
    expect(
      e4cInbound.length === 1 && e4cInbound[0]!.text!.includes('type=issue:labeled') && e4cInbound[0]!.text!.includes('intent=triage'),
      "SCENARIO 4c: E's inbound-event text carries the same key=value fields as the PTY notification (type=issue:labeled, intent=triage)",
      e4cInbound[0]?.text,
    );
    const stub4c = stubRequestsSince(postedAt4c);
    expect(
      stub4c.length === 1,
      'SCENARIO 4c: the stub saw exactly ONE chat request since the POST (E was dormant and woken by this event; no other turn ran)',
      `count=${stub4c.length}`,
    );
    expect(
      stub4c.length >= 1 && stubRequestMentions(stub4c[0]!, '[inbound:issue:labeled]'),
      "SCENARIO 4c: that chat request's messages include the [inbound:issue:labeled] tag text (the notification reached the model as a turn)",
      stub4c[0] ? JSON.stringify(stub4c[0].body).slice(0, 1500) : 'no request',
    );
    const afterT4c = readOutputFileSafe(outputPathT);
    expect(
      !hasIssueNotice(afterT4c.slice(beforeT4c.length), 1006),
      'SCENARIO 4c: T did NOT receive the [inbound:issue:labeled] PTY notification',
      describeNotices(afterT4c.slice(beforeT4c.length)),
    );
    // Positive control for the absence assertion below: the SAME
    // `resolveIssueLabeledTargets` pass selects the still-paused D2 as a
    // deferred target and logs the paused-selection record, right before E
    // is evaluated.
    // Waiting for that record proves the instrument (the stdout pipe) has
    // caught up to this routing pass, so "no skip line naming E" is a fact
    // about the routing decision and not about pino's flush latency.
    const scenario4cControlLogged = await waitFor(() => {
      return recordNaming(stdoutBuf.slice(stdoutLenBefore4c), PAUSED_SELECTED_MSG, sessionD2.id);
    }, 15_000, 'server stdout to contain the paused-selection record naming D2 (scenario 4c positive control)');
    expect(scenario4cControlLogged, "SCENARIO 4c: positive control -- server stdout since the POST names D2 in the paused-selection record (the stdout instrument sees this routing pass)", stdoutBuf.slice(stdoutLenBefore4c).slice(-2000));
    const stdoutSince4c = stdoutBuf.slice(stdoutLenBefore4c);
    const skipRecordNamingE = noAgentWorkerSkipNaming(stdoutSince4c, sessionE.id);
    expect(
      skipRecordNamingE === null,
      "SCENARIO 4c: server stdout since the POST does NOT contain the 'no agent worker to deliver to' skip reason naming E (attribution: the pre-fix predicate rejected E here)",
      // JSON-escaped so the record prints on one line (pino-pretty output carries ANSI escapes and newlines).
      `offending record: ${JSON.stringify(skipRecordNamingE ?? '')}`,
    );

    // ===================================================================
    // SCENARIO 5 (Issue #1661): main-push fallback. A `workflow_run`
    // `completed`/`success` event on `head_branch: 'main'` matches zero
    // registered sessions (neither D's `smoke-branch-d` nor T's
    // `smoke-branch-t`) -- resolveTargets's designated-session fallback
    // routes it to D. `head_sha` is omitted so job-handler.ts's
    // `ciCompletionChecker` gate (only active when `commitSha` is present)
    // never runs, avoiding a pointless real `gh api` call.
    //
    // Issue #1739: the fallback also routes to E (embedded-designated, set
    // up above) -- the same NDJSON presence check as scenario 4c, on the
    // `[inbound:ci:completed]` tag, plus exactly one more stub request.
    // ===================================================================
    console.log('\n==> SCENARIO 5: workflow_run/completed on main, zero matching sessions (designated-session fallback; D and E receive)');
    const beforeD5 = readOutputFileSafe(outputPathD);
    const beforeD25 = readOutputFileSafe(outputPathD2);
    const beforeT5 = readOutputFileSafe(outputPathT);
    const beforeE5 = readOutputFileSafe(outputPathE);
    const deferredD2Before5 = countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event');
    const postedAt5 = Date.now();
    const mainPushRes = await postWebhook(
      baseUrl,
      'workflow_run',
      {
        action: 'completed',
        workflow_run: {
          conclusion: 'success',
          name: 'Scenario 5 CI',
          html_url: null,
          head_branch: 'main',
          head_sha: null,
          updated_at: null,
        },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(mainPushRes.status === 200, 'SCENARIO 5: POST /webhooks/github returns 200', `status=${mainPushRes.status}`);
    await mainPushRes.text();

    const scenario5TagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasCiNotice(content.slice(beforeD5.length), 'main');
    }, 45_000, "D's output file to contain [inbound:ci:completed] (scenario 5)");
    expect(scenario5TagFound, 'SCENARIO 5: D received the [inbound:ci:completed] PTY notification (fallback)', readOutputFileSafe(outputPathD).slice(beforeD5.length).slice(-500));

    const afterT5 = readOutputFileSafe(outputPathT);
    expect(
      !hasCiNotice(afterT5.slice(beforeT5.length), 'main'),
      'SCENARIO 5: T did NOT receive the [inbound:ci:completed] PTY notification',
      describeNotices(afterT5.slice(beforeT5.length)),
    );
    const afterD25 = readOutputFileSafe(outputPathD2);
    expect(
      !hasCiNotice(afterD25.slice(beforeD25.length), 'main'),
      'SCENARIO 5: the paused-but-still-designated D2 got NO PTY write of the fallback (no notice of this event appended to its output file)',
      describeNotices(afterD25.slice(beforeD25.length)),
    );
    const scenario5DeferredLanded = await waitFor(
      () => countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event') > deferredD2Before5,
      15_000,
      "a new inbound-event deferred row for D2's agent worker (scenario 5)",
    );
    const deferredD2Delta5 = countDeferredRows(sessionD2.id, agentWorkerD2.id, 'inbound-event') - deferredD2Before5;
    expect(
      scenario5DeferredLanded && deferredD2Delta5 === 1,
      "SCENARIO 5: the paused D2 got exactly one new kind='inbound-event' deferred row for the fallback event (deferred, not a PTY write)",
      `before=${deferredD2Before5} delta=${deferredD2Delta5}`,
    );

    // Issue #1739: E (embedded-designated) receives the SAME fallback
    // through the kind-aware seam. E's worker is already active after
    // scenario 4c, so this is a plain delivery (no wake); settle on the
    // stub having answered and state:idle since this scenario's baseline.
    const scenario5ESettled = await waitFor(
      () => stubRequestsSince(postedAt5).length >= 1 && hasIdleState(parseNdjsonSince(outputPathE, beforeE5)),
      60_000,
      "E's embedded worker to receive the fallback, be answered by the stub, and report state:idle (scenario 5)",
    );
    expect(scenario5ESettled, "SCENARIO 5: E's turn settled (stub answered + state:idle persisted since the baseline)", `stubSince=${stubRequestsSince(postedAt5).length} ndjsonTail=${readOutputFileSafe(outputPathE).slice(beforeE5.length).slice(-800)}`);
    const e5Inbound = inboundNotificationEvents(parseNdjsonSince(outputPathE, beforeE5), '[inbound:ci:completed]');
    expect(
      e5Inbound.length === 1,
      "SCENARIO 5: E (embedded-designated) received the fallback as exactly one user-message with notification.kind='inbound-event' carrying [inbound:ci:completed]",
      `matches=${e5Inbound.length} tail=${readOutputFileSafe(outputPathE).slice(beforeE5.length).slice(-800)}`,
    );
    const stub5 = stubRequestsSince(postedAt5);
    expect(
      stub5.length === 1 && stubRequestMentions(stub5[0]!, '[inbound:ci:completed]'),
      'SCENARIO 5: the stub saw exactly ONE chat request since the POST and it carries the [inbound:ci:completed] tag text',
      `count=${stub5.length} first=${stub5[0] ? JSON.stringify(stub5[0].body).slice(0, 1500) : 'none'}`,
    );

    // ===================================================================
    // SCENARIO 6 (Issue #1661, Issue #2204): paused parent is a deferred
    // target, so NO fallback. A third worktree session O is created whose
    // `parentSessionId` points at a REAL session (P) that is then PAUSED -- `POST /:id/pause` kills P's PTY workers,
    // persists its paused state, and REMOVES it from the in-memory session
    // manager (`session-pause-resume-service.ts`'s own header comment:
    // "Pause: kill PTY workers, persist paused state, remove from memory").
    // P is absent from `sessionManager.getAllSessions()` after pausing but is
    // returned by `getPausedSessions()`, so `resolveTargets` treats it as a
    // deferred delivery target and counts it as the live parent: the
    // designated-session fallback does not fire (before Issue #2204 it did,
    // because a paused parent was treated as dead).
    //
    // This is deliberately NOT a literal syntactically-valid-but-never-
    // persisted UUID (e.g. all-zeros), which was the first design tried
    // here. That version reproduces a SEPARATE defect: when a resolved
    // target's `sessionId` has no corresponding row in the `sessions` table
    // at all, `job-handler.ts`'s
    // `notificationRepository.createPendingNotification()` used to throw an
    // uncaught `FOREIGN KEY constraint failed` (the table's `session_id`
    // column references `sessions(id)`), which crashed and retried the
    // WHOLE job (all targets, not just the missing one) until it stalled
    // after 5 attempts -- so the designated-session fallback target
    // (appended LAST in `resolveTargets`'s target array, after the direct
    // match and the unconditionally-pushed parent-id target) never got
    // processed at all. That defect has since been fixed (Issue #1677,
    // per-target failure isolation in `job-handler.ts`) and is now
    // exercised directly by scenario 7 below, which genuinely deletes its
    // parent session's row instead of routing around the crash. The paused-
    // session construction here still exists because it tests a DIFFERENT
    // shape than scenario 7: a parent whose DB row is intact but which is
    // absent from the live session manager (`getSessions()`) -- e.g. a
    // paused session -- rather than a parent with no DB row at all. Both
    // shapes hit the same "parent absent from getSessions()" branch in
    // `resolveTargets`, but only the genuinely-deleted-row shape used to
    // trip the FK crash, which is why two separate scenarios exist.
    // ===================================================================
    console.log('\n==> SCENARIO 6: workflow_run/completed matching session O, whose parent P was paused (paused parent is a deferred target; no fallback)');
    const worktreePDir = path.join(scratchRoot, 'worktree-p');
    await git(['worktree', 'add', worktreePDir, '-b', 'smoke-branch-p'], repoDir);
    addTrustedProject(worktreePDir);

    const sessionP = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-p',
      locationPath: worktreePDir,
    });
    const agentWorkerP = sessionP.workers.find((w) => w.type === 'agent');
    if (!agentWorkerP) bail('session P has no agent worker');
    console.log(`==> session P created (will be paused to simulate a dead parent): ${sessionP.id}`);

    const worktreeODir = path.join(scratchRoot, 'worktree-o');
    await git(['worktree', 'add', worktreeODir, '-b', 'smoke-branch-o'], repoDir);
    addTrustedProject(worktreeODir);

    const sessionO = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-o',
      locationPath: worktreeODir,
      parentSessionId: sessionP.id,
    });
    console.log(`==> session O created: ${sessionO.id} (parentSessionId=${sessionP.id})`);
    const agentWorkerO = sessionO.workers.find((w) => w.type === 'agent');
    if (!agentWorkerO) bail('session O has no agent worker');
    const outputPathO = await resolveWorkerOutputPath(sessionO.id, agentWorkerO.id);
    console.log(`==> O's worker output file: ${outputPathO}`);

    const pauseRes = await fetch(`${baseUrl}/api/sessions/${sessionP.id}/pause`, { method: 'POST' });
    expect(pauseRes.status === 200, 'SCENARIO 6: session P paused successfully (now absent from the live session manager, DB row preserved)', `status=${pauseRes.status} body=${await pauseRes.text().catch(() => '')}`);

    // Same PTY-startup race as D/T above (see that comment for why this
    // wait exists at all), scoped to O since it was created well after
    // D/T's own window. A longer budget than D/T's 8s is used here: by the
    // time O is created, D, T, and the delegate's PTYs are already running
    // real `claude` processes, and O's own sentinel-triggered injection
    // measurably takes longer to settle under that additional load in this
    // environment (empirically, 8s was insufficient and raced the webhook
    // write against the still-in-flight `claude` command injection,
    // corrupting it into a plain shell prompt with no `claude` ever
    // started -- exactly the failure this wait exists to prevent).
    console.log('==> waiting for O PTY startup (sentinel-triggered claude command injection) to settle');
    await Bun.sleep(20_000);

    const beforeD6 = readOutputFileSafe(outputPathD);
    const beforeT6 = readOutputFileSafe(outputPathT);
    const beforeO6 = readOutputFileSafe(outputPathO);
    const deferredPBefore6 = countDeferredRows(sessionP.id, agentWorkerP.id, 'inbound-event');
    const deadParentRes = await postWebhook(
      baseUrl,
      'workflow_run',
      {
        action: 'completed',
        workflow_run: {
          conclusion: 'success',
          name: 'Scenario 6 CI',
          html_url: null,
          head_branch: 'smoke-branch-o',
          head_sha: null,
          updated_at: null,
        },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(deadParentRes.status === 200, 'SCENARIO 6: POST /webhooks/github returns 200', `status=${deadParentRes.status}`);
    await deadParentRes.text();

    const scenario6OTagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathO);
      return hasCiNotice(content.slice(beforeO6.length), 'smoke-branch-o');
    }, 45_000, "O's output file to contain [inbound:ci:completed] (scenario 6, direct match)");
    expect(scenario6OTagFound, 'SCENARIO 6: O received the [inbound:ci:completed] PTY notification (direct match)', readOutputFileSafe(outputPathO).slice(beforeO6.length).slice(-500));

    // P (O's PAUSED parent) is a deferred target (provenance 'parent'), so it
    // counts as the live parent and the designated-session fallback does NOT
    // fire. Read the absence on D only after the event has settled: O's PTY
    // tag (the direct match) is already seen above, and P's deferred row is
    // awaited here; a short fixed settle then covers a late fallback write.
    const scenario6PDeferredLanded = await waitFor(
      () => countDeferredRows(sessionP.id, agentWorkerP.id, 'inbound-event') > deferredPBefore6,
      15_000,
      "a new inbound-event deferred row for P's agent worker (scenario 6)",
    );
    const deferredPDelta6 = countDeferredRows(sessionP.id, agentWorkerP.id, 'inbound-event') - deferredPBefore6;
    expect(
      scenario6PDeferredLanded && deferredPDelta6 === 1,
      "SCENARIO 6: P (O's paused parent) received exactly one new kind='inbound-event' deferred row (a deferred target, baseline-relative)",
      `before=${deferredPBefore6} delta=${deferredPDelta6}`,
    );
    await Bun.sleep(3_000);
    const afterD6 = readOutputFileSafe(outputPathD);
    expect(
      !hasCiNotice(afterD6.slice(beforeD6.length), 'smoke-branch-o'),
      "SCENARIO 6: D did NOT receive the fallback (O's parent P is paused, a deferred target, so no designated-session fallback fires)",
      describeNotices(afterD6.slice(beforeD6.length)),
    );

    const afterT6 = readOutputFileSafe(outputPathT);
    expect(
      !hasCiNotice(afterT6.slice(beforeT6.length), 'smoke-branch-o'),
      'SCENARIO 6: T did NOT receive the [inbound:ci:completed] PTY notification',
      describeNotices(afterT6.slice(beforeT6.length)),
    );

    // ===================================================================
    // SCENARIO 7 (Issue #1677): deleted-parent fallback + no job retry. A
    // fourth worktree session Q is created whose `parentSessionId` points at
    // a REAL session (R) that is then genuinely DELETED via
    // `DELETE /api/sessions/:id` -- unlike scenario 6's pause, this removes
    // R's row from the `sessions` table entirely. `resolveTargets`
    // unconditionally pushes `{ sessionId: session.parentSessionId }` for
    // the fallback target regardless of whether that row still exists, so
    // this reproduces the exact shape `job-handler.ts`'s
    // `notificationRepository.createPendingNotification()` used to crash on
    // with an uncaught `FOREIGN KEY constraint failed` (Issue #1677, fixed
    // by wrapping each target/handler unit of work in its own try/catch so
    // one dangling target no longer fails -- and job-level-retries -- the
    // whole job).
    // ===================================================================
    console.log('\n==> SCENARIO 7: workflow_run/completed matching session Q, whose parent R was DELETED (deleted-parent fallback, no job retry)');
    const worktreeRDir = path.join(scratchRoot, 'worktree-r');
    await git(['worktree', 'add', worktreeRDir, '-b', 'smoke-branch-r'], repoDir);
    addTrustedProject(worktreeRDir);

    const sessionR = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-r',
      locationPath: worktreeRDir,
    });
    console.log(`==> session R created (will be DELETED to simulate a dead parent with no DB row): ${sessionR.id}`);

    const worktreeQDir = path.join(scratchRoot, 'worktree-q');
    await git(['worktree', 'add', worktreeQDir, '-b', 'smoke-branch-q'], repoDir);
    addTrustedProject(worktreeQDir);

    const sessionQ = await createSession(baseUrl, {
      type: 'worktree',
      repositoryId: repository.id,
      worktreeId: 'smoke-branch-q',
      locationPath: worktreeQDir,
      parentSessionId: sessionR.id,
    });
    console.log(`==> session Q created: ${sessionQ.id} (parentSessionId=${sessionR.id})`);
    const agentWorkerQ = sessionQ.workers.find((w) => w.type === 'agent');
    if (!agentWorkerQ) bail('session Q has no agent worker');
    const outputPathQ = await resolveWorkerOutputPath(sessionQ.id, agentWorkerQ.id);
    console.log(`==> Q's worker output file: ${outputPathQ}`);

    const deleteRes = await fetch(`${baseUrl}/api/sessions/${sessionR.id}`, { method: 'DELETE' });
    expect(deleteRes.status === 200, 'SCENARIO 7: session R deleted successfully (row removed from sessions table entirely)', `status=${deleteRes.status} body=${await deleteRes.text().catch(() => '')}`);

    // Same PTY-startup race as O above (see scenario 6's comment for why
    // this wait exists at all), scoped to Q since it was created well after
    // D/T/O's own windows and under the same additional load.
    console.log('==> waiting for Q PTY startup (sentinel-triggered claude command injection) to settle');
    await Bun.sleep(20_000);

    const beforeD7 = readOutputFileSafe(outputPathD);
    const beforeT7 = readOutputFileSafe(outputPathT);
    const beforeQ7 = readOutputFileSafe(outputPathQ);
    const deletedParentRes = await postWebhook(
      baseUrl,
      'workflow_run',
      {
        action: 'completed',
        workflow_run: {
          conclusion: 'success',
          name: 'Scenario 7 CI',
          html_url: null,
          head_branch: 'smoke-branch-q',
          head_sha: null,
          updated_at: null,
        },
        repository: { full_name: `${nonceOrg}/${nonceRepo}` },
      },
      webhookSecret,
    );
    expect(deletedParentRes.status === 200, 'SCENARIO 7: POST /webhooks/github returns 200', `status=${deletedParentRes.status}`);
    await deletedParentRes.text();

    const scenario7QTagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathQ);
      return hasCiNotice(content.slice(beforeQ7.length), 'smoke-branch-q');
    }, 45_000, "Q's output file to contain [inbound:ci:completed] (scenario 7, direct match)");
    expect(scenario7QTagFound, 'SCENARIO 7: Q received the [inbound:ci:completed] PTY notification (direct match)', readOutputFileSafe(outputPathQ).slice(beforeQ7.length).slice(-500));

    const scenario7DTagFound = await waitFor(() => {
      const content = readOutputFileSafe(outputPathD);
      return hasCiNotice(content.slice(beforeD7.length), 'smoke-branch-q');
    }, 45_000, "D's output file to contain [inbound:ci:completed] (scenario 7, deleted-parent fallback)");
    expect(scenario7DTagFound, 'SCENARIO 7: D received the [inbound:ci:completed] PTY notification (fallback, Q\'s parent R no longer exists)', readOutputFileSafe(outputPathD).slice(beforeD7.length).slice(-500));

    const afterT7 = readOutputFileSafe(outputPathT);
    expect(
      !hasCiNotice(afterT7.slice(beforeT7.length), 'smoke-branch-q'),
      'SCENARIO 7: T did NOT receive the [inbound:ci:completed] PTY notification',
      describeNotices(afterT7.slice(beforeT7.length)),
    );

    // The actual point of scenario 7: prove the job that processed this
    // webhook completed on its FIRST attempt, with no job-level retry.
    // Before Issue #1677's fix, the dangling target's FK-constraint crash
    // would have thrown out of the whole job, and the job queue would have
    // scheduled a retry (incrementing `attempts`) up to `max_attempts`
    // times. Reads the disposable server's own `jobs` table directly --
    // this is the LAST scenario to post a webhook, so "most recently
    // created inbound-event:process job" unambiguously identifies this
    // scenario's own job.
    //
    // WARNING FOR WHOEVER ADDS SCENARIO 8: this "most recent job of this
    // type" query is correct ONLY because scenario 7 is currently the LAST
    // scenario in this file to post a webhook (scenario 4c, Issue #1739,
    // was deliberately inserted BEFORE scenario 5 for this reason). If a scenario 8 is added
    // AFTER this point, this query will silently pick up scenario 8's job
    // instead of scenario 7's, and this assertion will start measuring the
    // wrong job with no error -- a false pass, not a loud failure. Before
    // adding scenario 8, either (a) move this whole job-status assertion
    // block to run immediately after scenario 8 instead, or (b) scope the
    // query more precisely (e.g. embed a per-scenario marker in the webhook
    // payload and match on it, or record the job id from the enqueue
    // response instead of inferring "most recent").
    const jobsHandle = openReadOnly();
    let scenario7Job: { status: string; attempts: number } | undefined;
    try {
      scenario7Job = jobsHandle
        .query('SELECT status, attempts FROM jobs WHERE type = ? ORDER BY created_at DESC LIMIT 1')
        .get(JOB_TYPES.INBOUND_EVENT_PROCESS) as { status: string; attempts: number } | undefined;
    } finally {
      jobsHandle.close();
    }
    expect(scenario7Job !== undefined, 'SCENARIO 7: an inbound-event:process job row exists', JSON.stringify(scenario7Job));
    expect(scenario7Job?.status === JOB_STATUS.COMPLETED, 'SCENARIO 7: the job completed (status=completed)', JSON.stringify(scenario7Job));
    expect(scenario7Job?.attempts === 0, 'SCENARIO 7: the job completed on its first attempt (attempts=0, no job-level retry)', JSON.stringify(scenario7Job));
    completed = true;
  } finally {
    if (failures.length > 0 && printStubStateOnFailure) {
      printStubStateOnFailure();
    }
    // Teardown order (Issue #1739): (1) delete E's session through the real
    // route while the server is still up, so its embedded worker is
    // deactivated gracefully (the loop subprocess exits and the output
    // file is flushed) rather than orphaned by the server kill below;
    // (2) kill the child server and await its exit, exactly as before;
    // (3) only THEN stop the stub -- a stub stopped while the server is
    // still alive could cut off an in-flight loop request; (4) remove the
    // disposable home. The scratch folder stays when the run did not pass.
    if (sessionEId && proc) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        const res = await fetch(`${baseUrl}/api/sessions/${sessionEId}`, { method: 'DELETE', signal: controller.signal });
        clearTimeout(timer);
        console.log(`\n==> teardown: DELETE /api/sessions/${sessionEId} (embedded-designated E) -> ${res.status}`);
      } catch (err) {
        console.error(`==> WARNING: teardown DELETE of session E failed: ${String(err)}`);
      }
    }
    if (proc) {
      proc.kill();
      await proc.exited;
    }
    if (stubServer) {
      stubServer.stop(true);
    }
    if (anthropicStub) {
      console.log(`\n==> anthropic stub: ${anthropicStub.requests.length} request(s), nothing billed`);
      await anthropicStub.stop();
    }
    if (completed && failures.length === 0) {
      try {
        rmSync(scratchRoot, { recursive: true, force: true });
        console.log(`\n==> cleaned up scratch root: ${scratchRoot}`);
      } catch (err) {
        console.error(`==> WARNING: failed to clean up ${scratchRoot}: ${String(err)}`);
      }
    } else {
      console.error(`\n==> scratch root kept for inspection: ${scratchRoot}`);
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
