#!/usr/bin/env bun
/**
 * Shipping-path E2E for the generic signed inbound webhook:
 * management REST (create an endpoint, capture its one-time secret) ->
 * a REAL signed `POST /webhooks/in/:endpointId` (real Hono route) -> dedupe + enqueue (real
 * SQLite) -> real job queue -> `inbound-webhook:process` handler -> the action for the
 * repository's designated Orchestrators -> the real inbound pipeline (target resolution, the
 * notification ledger, the handlers) -> the real delivery seam.
 *
 * FREE AND DETERMINISTIC -- no `claude` CLI, no provider key, no LLM turn anywhere. The live PTY
 * target runs a custom agent whose command is plain `cat`; the embedded target talks to a stub
 * OpenAI-compatible provider hosted by this script.
 *
 * WHY A REAL CHILD PROCESS: the route, the queue and the PTY layer run exactly as `bun run dev`
 * boots them, in their own process, so nothing in this script shares module state with the code
 * under test (the same choice as `check-webhook-issue-label-routing.ts`).
 *
 * WHAT IS ASSERTED, in one run, against one repository with three designated sessions:
 *
 *   SETUP   The endpoint is created through `POST /api/repositories/:id/inbound-webhook-endpoints`
 *           and its generated secret is captured from that one response; a later read never
 *           returns a secret.
 *   (1) LIVE PTY target L: its real worker output file gains the `[inbound:external:message]`
 *           tag with the fields-only text (type, source, the real remote slug, the excerpt, both
 *           paths, intent); neither the second line of the instruction nor any sender-only
 *           key or file URL appears there. `body.md` and `instruction.md` exist in L's own
 *           delivery directory before the notification, `instruction.md` equals the stored
 *           multi-line CRLF text byte for byte, and `body.md` carries no raw body key, no
 *           `hikyac.files` URL and no token-looking substring.
 *   (2) EMBEDDED target E (stub provider, the shape of scenario 4c in the issue-label smoke):
 *           the target's NDJSON gains exactly one `user-message` with
 *           `notification.kind === 'inbound-event'` carrying the tag, the stub saw exactly one
 *           chat request since the POST (baseline captured before the POST, read only after
 *           the turn settled with `state: 'idle'`), and E's delivery files exist.
 *   (3) PAUSED target P: no PTY write (its output file is unchanged), exactly one new
 *           `kind = 'inbound-event'` row in `deferred_worker_notifications` whose params carry
 *           `body_path` and `instruction_path`, and both files exist.
 *   (4) NEGATIVE ARMS, each with a positive control (the instrument demonstrably sees):
 *           a wrong signature is 401 and creates no deliveries row; an unknown endpoint id is
 *           404; a stale timestamp (301 s) is 401; an invalid webhook id (`../x`) is 400; a
 *           replay of the accepted webhook id is 200 and creates NO second job and NO second
 *           notification. The control for every arm is the first accepted delivery, which the
 *           same request helper and the same counters observed (a deliveries row, a job, a
 *           ledger row per target, tags in the output file).
 *
 *   (5) ATTACHMENT REFUSAL (offline negative arm, last so the baselines above are untouched): a
 *           second signed delivery whose `hikyac.files` entry points at a host outside the
 *           allowlist that can never resolve (an RFC 2606 `.invalid` name). Positive control in
 *           the same arm: the body reaches L (tag in its output, `body.md` on disk). Then
 *           `attachments_fetched=0 attachments_skipped=1` in L's notification, no attachment
 *           file in L's delivery directory, the child's own stdout carries the attachment
 *           module's refusal record (so the fetch provably never left the machine: a refusal is
 *           logged before any network call), the URL and token appear in no captured stdout, no
 *           output of L and no `body.md`, and the POST-to-tag time is far below the 10 s
 *           per-file timeout (a connect attempt to an unresolvable name would not return that
 *           fast). The SUCCESS path (a fetched file written per target) cannot run here: the host
 *           pin is hardcoded and forbids a fake host, so it is covered in process by an injected
 *           fetch (a recorded proxy for the real Firebase host).
 *
 *   (6) SIGNED REPLY (last again): the `reply_to_inbound_webhook` MCP tool through the real `/mcp`
 *           endpoint. Endpoint E1 is created through the real REST route WITH a reply URL that points
 *           at a plain TCP listener (no TLS, no certificate) hosted by this script; endpoint E2 has no
 *           reply URL. One signed delivery each, both routed to L (S1); S2 is a fresh session that is a
 *           target of neither. The listener counts connections, so a request made and a request not made
 *           are both observed on the wire (it cannot see headers or the signature; the signed request
 *           content is verified in process by the unit tests). The server's real outbound call connects,
 *           the TLS handshake fails, and the tool answers `no-response` / `connection-failed`.
 *           POSITIVE CONTROL: each delivery's notification in L carries `delivery_id=<delivery id>`.
 *             A1  S1 replies to E1's delivery: no-response/connection-failed, attempt 1, a reply id,
 *                 listener +1 connection, a reply row with attempt_count 1 and last_status NULL (read
 *                 from the child's SQLite file with a read-only handle). The control for B and C.
 *             A2  S1 resends with that reply id and the same body: same id, attempt 2, listener +1,
 *                 attempt_count 2, no new row.
 *             A3  Over A1/A2 and the refusals: no tool result and none of the child's captured output
 *                 carries either secret, the reply URL's query marker or the listener's address;
 *                 control: that output does carry the reply id and the delivery id.
 *             B   S2 replies to E1's delivery: "Unknown delivery", no connection, no new row.
 *             C   S1 replies to E2's delivery: "Replies are not enabled for this endpoint", no
 *                 connection, no new row.
 *             A4  Endpoint E3's reply URL is the listener address with the `{{in_reply_to}}` placeholder
 *                 as its last path segment and the query marker after it. S1 replies to E3's delivery:
 *                 no-response/connection-failed, attempt 1, listener +1 connection (the real outbound
 *                 call accepted the expanded URL); the placeholder literal and the query marker are
 *                 absent from every tool result. The listener cannot see the request path, so the path
 *                 itself is NOT observed here (the unit tests pin it) and no polarity is claimed.
 *           Not covered here: a completed TLS exchange, response handling over a real socket and the
 *           real timeout (those run in process with an injected fetch, a recorded proxy for the
 *           transport only).
 *
 *   (7) BODY VERSIONS (after every arm above, so their baselines are untouched): a signed
 *           `schema_version: 2` delivery routed to L. Its `body.md` shows the Permalink, Channel,
 *           Timestamp and App ID lines and the block marker under `## Content`; the reply address
 *           the body carries (a marker) is absent from `body.md`, from L's output file and from
 *           everything the child printed (also in the final secrecy scan); the child's projection
 *           record names `schemaVersion: 2` for that delivery. Then a signed `schema_version: 3`
 *           body is answered 400 with no new deliveries row and no job, against the positive control
 *           that the version 2 delivery moved both counters, and the child logs the
 *           `unsupported-schema-version` reason. (7d) A signed, otherwise valid `schema_version: 1`
 *           body is refused the same way: 400, no deliveries row, no job, the same reason logged.
 *           Every other delivery in this run is a `schema_version: 2` body.
 *
 * The request signature is computed HERE from the Standard Webhooks specification (HMAC-SHA256
 * over `{id}.{timestamp}.{body}`, keyed by the base64-decoded part of the secret after `whsec_`),
 * never by importing the production verifier, so a production signer or verifier that drifted
 * from the specification fails this smoke.
 *
 * Usage:
 *   NODE_ENV=development bun scripts/smoke/check-inbound-webhook-routing.ts
 *   (NODE_ENV must be set explicitly; the smoke refuses to guess.)
 *
 * Exit codes:
 *   0  all assertions passed
 *   1  one or more assertions failed (a real regression)
 *   2  bad usage / the smoke could not run (server failed to boot, git commands failed, etc.)
 */
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createScratchGitRepo, type ScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
// Dependency-free constant module (no logger, no NODE_ENV read), so a static import is safe before the NODE_ENV check.
import { EXTERNAL_MESSAGE_NEXT_STEP } from '../../packages/server/src/lib/inbound-instruction-excerpt.js';
import { formatFieldValue } from '../../packages/server/src/lib/pty-notification.js';

const REPO_ROOT = new URL('../..', import.meta.url).pathname;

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

async function waitForServerReady(baseUrl: string, timeoutMs = 30_000): Promise<void> {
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

/** Poll `cond` until it returns true or the timeout elapses; breaks as soon as it holds. */
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await Bun.sleep(150);
  }
  console.error(`  (timed out after ${timeoutMs}ms waiting for: ${what})`);
  return false;
}

/**
 * Standard Webhooks signature, from the specification: HMAC-SHA256 over `{id}.{timestamp}.{body}`
 * keyed by the base64-decoded bytes of the secret after its `whsec_` prefix, base64-encoded and
 * prefixed `v1,`. Deliberately independent of the production verifier.
 */
function standardWebhookSignature(secret: string, webhookId: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${webhookId}.${timestamp}.${body}`).digest('base64')}`;
}

let scratchRepo: ScratchGitRepo | undefined;

async function git(args: string[], cwd: string): Promise<void> {
  if (!scratchRepo) bail('git() called before the scratch repository was created');
  if (path.resolve(cwd) !== path.resolve(scratchRepo.dir)) {
    bail(`git() called with an unexpected cwd (expected ${scratchRepo.dir}, got ${cwd})`);
  }
  try {
    await scratchRepo.git(args);
  } catch (err) {
    bail(`git ${args.join(' ')} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function initializeMcp(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'inbound-webhook-routing-smoke', version: '1.0.0' } },
      id: 1,
    }),
  });
  const sessionId = res.headers.get('mcp-session-id') ?? '';
  await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return sessionId;
}

async function designate(baseUrl: string, mcpSessionId: string, sessionId: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': mcpSessionId },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_orchestrator_session', arguments: { sessionId } }, id: 2 }),
  });
  const json = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  const text = json.result?.content?.[0]?.text;
  if (json.result?.isError || !text) bail(`set_orchestrator_session failed: ${JSON.stringify(json)}`);
  return (JSON.parse(text) as { orchestratorSessionIds: string[] }).orchestratorSessionIds;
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
  if (!res.ok) bail(`Session creation failed (status ${res.status}): ${await res.text()}`);
  return ((await res.json()) as { session: CreatedSession }).session;
}

// The stored instruction: multi-line, CRLF, blank line, trailing newline. Only its first line may
// ever reach a notification field.
const INSTRUCTION = 'Triage the message\r\nSECOND-LINE-MARKER must stay out of the notification\r\n\r\nlast line\n';
const EXCERPT = 'Triage the message';
// The sender's attachment host, matched as a pattern: these are absence checks on session-visible text, not URL validation.
const FILE_HOST_PATTERN = /files\.slack\.com/;
const TOKEN_LOOKING = 'tok-SMOKE-TOKENLIKE-SUBSTRING';
const RAW_EVENT_TEXT = 'RAW-SLACK-EVENT-TEXT';
// A Block Kit section's text: it must reach body.md under `## Content` and nothing else; its block_id is a non-content key.
const BLOCK_MARKER = 'SMOKE-BLOCK-CONTENT-MARKER';
const BLOCK_ID_MARKER = 'SMOKE-BLOCK-ID';
// Arm (5): a host outside the allowlist that can never resolve (RFC 2606 `.invalid`), matched as a pattern.
const REFUSED_FILE_HOST_PATTERN = /attachments-NEUTRAL\.invalid/;
const REFUSED_FILE_TOKEN = 'tok-NEUTRAL-0001';
const REFUSAL_LOG_MESSAGE = 'Inbound webhook attachment skipped';
const REFUSAL_LOG_REASON = 'url-refused';
const REFUSED_BODY = {
  schema_version: 2,
  message: 'Second delivery, attachment host not allowed',
  hikyac: {
    v: 1,
    permalink: null,
    files: [{ name: 'b.png', url: `https://attachments-NEUTRAL.invalid/files/b.png?token=${REFUSED_FILE_TOKEN}` }],
  },
  source: { type: 'slack', ids: { channel: 'C123', ts: '1700000001.000100' }, event: null, truncated: false },
};
/** The POST-to-tag time must stay far below the 10 s attachment timeout; generous for a loaded runner. */
const REFUSAL_ARM_MAX_ELAPSED_MS = 5_000;
const TAG = '[inbound:external:message]';
// A made-up poster app id (well-formed), and a bot id that fails the id shape so no `Bot ID` line may appear.
const POSTER_APP_ID = 'A0123ABCD';
const SENDER_BODY = {
  schema_version: 2,
  message: 'Deploy finished\nsecond sender line',
  hikyac: {
    v: 1,
    permalink: 'https://example.slack.com/archives/C123/p1700000000000100',
    files: [{ name: 'a.png', url: `https://files.slack.com/files-pri/T1-F1/a.png?t=${TOKEN_LOOKING}` }],
  },
  source: {
    type: 'slack',
    ids: { channel: 'C123', ts: '1700000000.000100' },
    event: {
      text: RAW_EVENT_TEXT,
      user: 'U1',
      app_id: POSTER_APP_ID,
      bot_id: 'b-1',
      blocks: [{ type: 'section', block_id: BLOCK_ID_MARKER, text: { type: 'mrkdwn', text: BLOCK_MARKER } }],
    },
    truncated: false,
  },
};

// Arm (7): a body whose every key a reader must NOT surface carries a marker: the reply address (never read) and
// the raw event's other keys.
const V2_REPLY_URL_MARKER = 'SMOKE-V2-REPLY-URL-MARKER';
const V2_BLOCK_MARKER = 'SMOKE-V2-BLOCK-CONTENT-MARKER';
const V2_APP_ID = 'A0V2SMOKE1';
const V2_PERMALINK = 'https://example.slack.com/archives/C777/p1700000002000100';
const V2_BODY = {
  schema_version: 2,
  message: 'Version two delivery',
  hikyac: {
    v: 1,
    reply: { url: `https://sender.example.com/webhook/reply/${V2_REPLY_URL_MARKER}` },
    triggers: ['mention'],
    permalink: V2_PERMALINK,
    thread_key: 'th_smoke',
    files: [],
  },
  source: {
    type: 'slack',
    ids: { team_id: 'T1', channel: 'C777', ts: '1700000002.000100', thread_ts: null, event_id: 'Ev-V2' },
    event: {
      app_id: V2_APP_ID,
      blocks: [{ type: 'section', block_id: BLOCK_ID_MARKER, text: { type: 'mrkdwn', text: V2_BLOCK_MARKER } }],
    },
    truncated: false,
  },
};
/** Arm (7b): a version this receiver does not read. */
const UNSUPPORTED_VERSION_BODY = { ...V2_BODY, schema_version: 3 };
/** Arm (7d): a complete version 1 body, refused like any other unread version. */
const VERSION_1_BODY = { schema_version: 1, message: 'Version one delivery' };

/** Upper bound on waiting for the child's output readers to reach end of stream after the child exited. */
const DRAIN_DEADLINE_MS = 5_000;

async function main(): Promise<void> {
  // NODE_ENV-sensitive: this smoke boots the real `packages/server/src/index.ts` as a child
  // process inheriting NODE_ENV, whose static-file-serving branch is gated on it (see
  // `check-webhook-issue-label-routing.ts`). Listed in `NODE_ENV_SENSITIVE_SMOKES`.
  if (!process.env.NODE_ENV) {
    console.error(
      'check-inbound-webhook-routing.ts: NODE_ENV must be set explicitly (production|development|test) -- this smoke verifies behaviour that depends on it; refusing to guess.',
    );
    process.exit(2);
  }

  process.chdir(REPO_ROOT);
  const startedAt = Date.now();
  const runId = `${process.pid}-${Date.now()}`;
  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), 'agent-console-inbound-webhook-smoke-'));
  const disposableHome = path.join(scratchRoot, 'home');
  mkdirSync(disposableHome, { recursive: true });
  console.log(`==> scratch root: ${scratchRoot}`);

  const port = getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const nonceOrg = `smoke-org-${process.pid}`;
  const nonceRepo = `smoke-repo-${process.pid}`;
  const expectedSlug = `${nonceOrg}/${nonceRepo}`;

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let stdoutBuf = '';
  let stderrBuf = '';
  // Each resolves true when the reader reached end of stream, false when it errored.
  let stdoutDrained: Promise<boolean> = Promise.resolve(true);
  let stderrDrained: Promise<boolean> = Promise.resolve(true);
  // Set by the reply arm; scanned in `finally` once the child has exited and both readers have drained.
  let finalSecrecyScan: { secrets: string[]; toolTexts: string[] } | undefined;
  let stubServer: ReturnType<typeof Bun.serve> | undefined;
  let replyListener: Bun.TCPSocketListener<undefined> | undefined;
  const sessionsToDelete: string[] = [];
  let printStubStateOnFailure: (() => void) | undefined;

  try {
    console.log('==> setting up disposable git repository with a fake origin remote');
    scratchRepo = await createScratchGitRepo({ parentDir: scratchRoot, name: 'repo-' });
    const repoDir = scratchRepo.dir;
    await git(['remote', 'add', 'origin', `https://github.com/${expectedSlug}.git`], repoDir);
    const worktreeDirs = { l: path.join(scratchRoot, 'worktree-l'), p: path.join(scratchRoot, 'worktree-p'), e: path.join(scratchRoot, 'worktree-e') };
    await git(['worktree', 'add', worktreeDirs.l, '-b', 'smoke-branch-l'], repoDir);
    await git(['worktree', 'add', worktreeDirs.p, '-b', 'smoke-branch-p'], repoDir);
    await git(['worktree', 'add', worktreeDirs.e, '-b', 'smoke-branch-e'], repoDir);

    console.log(`==> disposable AGENT_CONSOLE_HOME: ${disposableHome}`);
    console.log(`==> disposable server target: ${baseUrl}`);
    proc = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: { ...process.env, AGENT_CONSOLE_HOME: disposableHome, AUTH_MODE: 'none', PORT: String(port), HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const decoder = new TextDecoder();
    stdoutDrained = (async () => {
      for await (const chunk of proc!.stdout as ReadableStream<Uint8Array>) stdoutBuf += decoder.decode(chunk);
      return true;
    })().catch(() => false);
    stderrDrained = (async () => {
      for await (const chunk of proc!.stderr as ReadableStream<Uint8Array>) stderrBuf += decoder.decode(chunk);
      return true;
    })().catch(() => false);
    await waitForServerReady(baseUrl);
    console.log('==> disposable server is ready');

    process.env.AGENT_CONSOLE_HOME = disposableHome;
    const configModule = await import('../../packages/server/src/lib/config.ts');
    const { computeSessionDataBaseDir } = await import('../../packages/server/src/lib/session-data-path.ts');
    const { SessionDataPathResolver } = await import('../../packages/server/src/lib/session-data-path-resolver.ts');
    const { JOB_TYPES, JOB_STATUS } = await import('../../packages/shared/src/types/job.ts');
    const { Database: BunDatabase } = await import('bun:sqlite');
    const dbPath = configModule.getDbPath();

    /** Run one read-only query against the disposable server's own SQLite file. */
    function queryOne<T>(sql: string, ...params: string[]): T | undefined {
      const handle = new BunDatabase(dbPath, { readonly: true });
      try {
        return handle.query(sql).get(...params) as T | undefined;
      } finally {
        handle.close();
      }
    }
    const countOf = (sql: string, ...params: string[]): number => queryOne<{ c: number }>(sql, ...params)?.c ?? 0;

    function resolverFor(sessionId: string) {
      const row = queryOne<{ data_scope: string | null; data_scope_slug: string | null }>(
        'SELECT data_scope, data_scope_slug FROM sessions WHERE id = ?',
        sessionId,
      );
      if (!row || !row.data_scope) bail(`session ${sessionId} has no data_scope row`);
      const baseDir = computeSessionDataBaseDir(disposableHome, row.data_scope as 'quick' | 'repository', row.data_scope_slug);
      return new SessionDataPathResolver(baseDir, disposableHome);
    }
    const readSafe = (p: string): string => {
      try {
        return existsSync(p) ? readFileSync(p, 'utf-8') : '';
      } catch {
        return '';
      }
    };

    // -----------------------------------------------------------------
    // Repository, a plain `cat` agent (no claude, no billing), the stub provider, sessions.
    // -----------------------------------------------------------------
    console.log('\n==> registering the repository');
    const registerRes = await fetch(`${baseUrl}/api/repositories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir, description: 'inbound-webhook-routing smoke' }),
    });
    if (!registerRes.ok) bail(`Repository registration failed (status ${registerRes.status}): ${await registerRes.text()}`);
    const { repository } = (await registerRes.json()) as { repository: { id: string } };

    const agentRes = await fetch(`${baseUrl}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The banner stands in for an agent's first screen, so the terminal takes the readiness fast path (over the
      // byte floor, then the settle time). Plain `cat` prints almost nothing and would wait the longer quiet time.
      body: JSON.stringify({ name: 'Smoke cat agent', commandTemplate: "yes 'smoke agent first screen' | head -n 200; cat # {{prompt}}" }),
    });
    if (agentRes.status !== 201) bail(`POST /api/agents failed (status ${agentRes.status}): ${await agentRes.text()}`);
    const { agent } = (await agentRes.json()) as { agent: { id: string } };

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
          stubRequests.push({ at: Date.now(), body: (await req.json()) as unknown });
          return new Response(finalAnswerSse(), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const stubBaseUrl = `http://127.0.0.1:${stubServer.port}`;
    printStubStateOnFailure = () => {
      console.error(`==> stub provider port: ${stubServer?.port}; recorded chat requests (${stubRequests.length}):`);
      for (const r of stubRequests) console.error(`  at=${new Date(r.at).toISOString()} body=${JSON.stringify(r.body).slice(0, 1500)}`);
    };
    const apiKeyRef = 'smoke-provider-key';
    writeFileSync(path.join(disposableHome, 'provider-keys.json'), JSON.stringify({ [apiKeyRef]: `smoke-fake-key-${runId}` }), { mode: 0o600 });
    const definitionRes = await fetch(`${baseUrl}/api/embedded-agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Smoke inbound-webhook embedded Orchestrator',
        engine: 'openai-api',
        provider: { baseUrl: `${stubBaseUrl}/v1`, model: 'smoke-model', apiKeyRef },
      }),
    });
    if (definitionRes.status !== 201) bail(`POST /api/embedded-agents failed (status ${definitionRes.status}): ${await definitionRes.text()}`);
    const { embeddedAgent } = (await definitionRes.json()) as { embeddedAgent: { id: string } };

    console.log('==> creating sessions L (live PTY), P (to be paused) and E (embedded)');
    const sessionL = await createSession(baseUrl, {
      type: 'worktree', repositoryId: repository.id, worktreeId: 'smoke-branch-l', locationPath: worktreeDirs.l, agentId: agent.id,
    });
    sessionsToDelete.push(sessionL.id);
    const sessionP = await createSession(baseUrl, {
      type: 'worktree', repositoryId: repository.id, worktreeId: 'smoke-branch-p', locationPath: worktreeDirs.p, agentId: agent.id,
    });
    const sessionE = await createSession(baseUrl, {
      type: 'worktree', repositoryId: repository.id, worktreeId: 'smoke-branch-e', locationPath: worktreeDirs.e, embeddedAgentId: embeddedAgent.id,
    });
    sessionsToDelete.unshift(sessionE.id);
    const workerL = sessionL.workers.find((w) => w.type === 'agent');
    const workerP = sessionP.workers.find((w) => w.type === 'agent');
    const workerE = sessionE.workers.find((w) => w.type === 'embedded-agent');
    if (!workerL || !workerP || !workerE) bail('a session is missing its deliverable worker');

    const mcpSessionId = await initializeMcp(baseUrl);
    await designate(baseUrl, mcpSessionId, sessionL.id);
    await designate(baseUrl, mcpSessionId, sessionP.id);
    const designated = await designate(baseUrl, mcpSessionId, sessionE.id);
    expect(
      designated.length === 3 && [sessionL.id, sessionP.id, sessionE.id].every((id) => designated.includes(id)),
      'SETUP: the designated set is exactly {L, P, E}',
      JSON.stringify(designated),
    );

    const pauseRes = await fetch(`${baseUrl}/api/sessions/${sessionP.id}/pause`, { method: 'POST' });
    expect(pauseRes.status === 200, 'SETUP: session P is paused (absent from the live session manager, row preserved)', `status=${pauseRes.status}`);

    const outputPathL = resolverFor(sessionL.id).getOutputFilePath(sessionL.id, workerL.id);
    const outputPathP = resolverFor(sessionP.id).getOutputFilePath(sessionP.id, workerP.id);
    const outputPathE = resolverFor(sessionE.id).getOutputFilePath(sessionE.id, workerE.id);

    // L's PTY starts a login shell and types the agent command only after a startup sentinel;
    // a notification written before that races with the injection. Wait for the shell's own
    // output, then a short settle.
    console.log('==> waiting for the live PTY to start its agent command');
    await waitFor(() => readSafe(outputPathL).length > 0, 30_000, "L's PTY to produce output");
    await Bun.sleep(4_000);

    // -----------------------------------------------------------------
    // SETUP: the endpoint through the real management REST.
    // -----------------------------------------------------------------
    console.log('\n==> creating the endpoint through the management REST');
    const createEndpointRes = await fetch(`${baseUrl}/api/repositories/${repository.id}/inbound-webhook-endpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Smoke Slack', instructionText: INSTRUCTION }),
    });
    expect(createEndpointRes.status === 201, 'SETUP: POST /api/repositories/:id/inbound-webhook-endpoints returns 201', `status=${createEndpointRes.status}`);
    const created = (await createEndpointRes.json()) as { endpoint?: { id: string }; secret?: string; secretSource?: string };
    const endpointId = created.endpoint?.id ?? '';
    const secret = created.secret ?? '';
    expect(
      endpointId.length > 0 && created.secretSource === 'generated' && secret.startsWith('whsec_'),
      'SETUP: the response carries the endpoint id and a generated whsec_ secret (the one-time reveal)',
      `secretSource=${created.secretSource}`,
    );
    if (!endpointId || !secret) bail('endpoint creation returned no id or secret');
    const readBackRes = await fetch(`${baseUrl}/api/repositories/${repository.id}/inbound-webhook-endpoints/${endpointId}`);
    const readBackText = await readBackRes.text();
    expect(
      readBackRes.status === 200 && !readBackText.includes(secret),
      'SETUP: a later read of the endpoint succeeds and never returns the secret',
      `status=${readBackRes.status}`,
    );

    const body = JSON.stringify(SENDER_BODY);
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    interface PostOptions {
      endpoint?: string;
      webhookId: string;
      timestamp?: number;
      secretToSign?: string;
      signature?: string;
      /** Raw request text; defaults to the first delivery's body. */
      rawBody?: string;
    }
    /** One request through the real route; every arm and the control use this same helper. */
    const post = (o: PostOptions): Promise<Response> => {
      const timestamp = String(o.timestamp ?? nowSeconds());
      const rawBody = o.rawBody ?? body;
      return fetch(`${baseUrl}/webhooks/in/${o.endpoint ?? endpointId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': o.webhookId,
          'webhook-timestamp': timestamp,
          'webhook-signature': o.signature ?? standardWebhookSignature(o.secretToSign ?? secret, o.webhookId, timestamp, rawBody),
        },
        body: rawBody,
      });
    };

    const WEBHOOK_ID = `Ev${process.pid}`;
    const deliveryId = `inbound-webhook:${endpointId}:${WEBHOOK_ID}`;
    const pathsFor = (sessionId: string, workerId: string) =>
      resolverFor(sessionId).getInboundWebhookDeliveryPaths(sessionId, workerId, deliveryId);
    const countDeferred = (): number =>
      countOf(
        "SELECT COUNT(*) as c FROM deferred_worker_notifications WHERE session_id = ? AND worker_id = ? AND kind = 'inbound-event'",
        sessionP.id,
        workerP.id,
      );
    const countDeliveries = (): number => countOf('SELECT COUNT(*) as c FROM inbound_webhook_deliveries WHERE endpoint_id = ?', endpointId);
    const countJobs = (): number => countOf('SELECT COUNT(*) as c FROM jobs WHERE type = ?', JOB_TYPES.INBOUND_WEBHOOK_PROCESS);
    const countLedger = (): number =>
      countOf("SELECT COUNT(*) as c FROM inbound_event_notifications WHERE event_type = 'external:message'");
    /** Whether the file holds exactly the stored instruction bytes; a missing file is simply false. */
    const holdsStoredInstruction = (file: string): boolean => {
      try {
        return Buffer.from(readFileSync(file)).equals(Buffer.from(INSTRUCTION, 'utf-8'));
      } catch {
        return false;
      }
    };
    const tagCount = (text: string): number => text.split(TAG).length - 1;
    /**
     * The whole notification line of one delivery (its tag through its intent field), or '' until all of it is
     * written, so an older notice in the same output cannot answer for it. Line breaks are removed first.
     */
    const noticeOf = (text: string, id: string): string => {
      const flat = text.replace(/\r?\n/g, '');
      const at = flat.indexOf(`delivery_id=${id} `);
      if (at < 0) return '';
      const start = flat.lastIndexOf(TAG, at);
      const end = flat.indexOf('intent=triage', at);
      return start < 0 || end < 0 ? '' : flat.slice(start, end + 'intent=triage'.length);
    };

    // ===================================================================
    // (1) + (2) + (3): one accepted delivery to the live, embedded and paused targets.
    // ===================================================================
    console.log('\n==> DELIVERY: a signed POST reaches L (live PTY), E (embedded) and P (paused)');
    const beforeL = readSafe(outputPathL);
    const beforeP = readSafe(outputPathP);
    const beforeE = readSafe(outputPathE);
    const deferredBefore = countDeferred();
    expect(stubRequests.length === 0, "DELIVERY: E's worker is dormant before the event (the stub has seen no chat request)", `stubRequests=${stubRequests.length}`);
    const postedAt = Date.now();
    const accepted = await post({ webhookId: WEBHOOK_ID });
    const acceptedBody = (await accepted.json().catch(() => null)) as { ok?: boolean; duplicate?: boolean } | null;
    expect(accepted.status === 200 && acceptedBody?.ok === true && acceptedBody.duplicate !== true, 'DELIVERY: the signed POST is accepted (200, not a duplicate)', `status=${accepted.status} body=${JSON.stringify(acceptedBody)}`);
    expect(countDeliveries() === 1 && countJobs() === 1, 'DELIVERY: exactly one deliveries row and one inbound-webhook:process job were created', `deliveries=${countDeliveries()} jobs=${countJobs()}`);

    const tagFoundInL = await waitFor(() => { const since = readSafe(outputPathL).slice(beforeL.length); const flat = since.replace(/\r?\n/g, ''); return flat.includes(TAG) && flat.includes('intent=triage'); }, 45_000, "L's output file to contain the external:message tag");
    const newL = readSafe(outputPathL).slice(beforeL.length);
    expect(tagFoundInL, `(1) L's real worker output file gained ${TAG}`, newL.slice(-600));

    const pathsL = pathsFor(sessionL.id, workerL.id);
    expect(
      pathsL.bodyPath.endsWith(`/messages/${sessionL.id}/${workerL.id}/inbound-webhook/${deliveryId}/body.md`) &&
        pathsL.instructionPath.endsWith(`/messages/${sessionL.id}/${workerL.id}/inbound-webhook/${deliveryId}/instruction.md`),
      "(1) L's delivery files live under messages/<session>/<worker>/inbound-webhook/<deliveryId>/",
      pathsL.dir,
    );
    // The terminal can break a long notification line at an arbitrary column, so field text is matched with line breaks removed.
    for (const [needle, what] of [
      ['type=external:message', 'type'],
      ['source=webhook', 'source'],
      [`repo=${expectedSlug}`, 'the real remote slug'],
      ['branch=N/A', 'branch N/A'],
      [`next_step=${formatFieldValue(EXTERNAL_MESSAGE_NEXT_STEP)}`, 'the fixed next_step directive'],
      [`instruction_excerpt=${formatFieldValue(EXCERPT)}`, 'the one-line instruction excerpt'],
      [`instruction_path=${pathsL.instructionPath}`, 'the instruction path'],
      [`body_path=${pathsL.bodyPath}`, 'the body path'],
      ['intent=triage', 'intent'],
    ] as const) {
      expect(newL.replace(/\r?\n/g, '').includes(needle), `(1) L's notification carries ${what}`, needle);
    }
    {
      const flatL = newL.replace(/\r?\n/g, '');
      expect(
        flatL.includes("next_step='Read the file at instruction_path in full") && flatL.indexOf('next_step=') < flatL.indexOf('instruction_excerpt='),
        "(1) L's notification carries next_step='Read the file at instruction_path in full ...' before instruction_excerpt=",
        flatL.slice(-700),
      );
    }
    expect(
      !newL.includes('SECOND-LINE-MARKER') && !newL.includes(TOKEN_LOOKING) && !FILE_HOST_PATTERN.test(newL) && !newL.includes(RAW_EVENT_TEXT) && !newL.includes('hikyac') && !newL.includes('source.event') && !newL.includes(BLOCK_MARKER),
      "(1) L's output carries neither the instruction's second line nor any sender-only key, raw event text, block content, file URL or token",
      newL.slice(-600),
    );
    expect(existsSync(pathsL.bodyPath) && existsSync(pathsL.instructionPath), '(1) body.md and instruction.md exist in L\'s delivery directory');
    expect(
      holdsStoredInstruction(pathsL.instructionPath),
      '(1) instruction.md equals the stored instruction byte for byte (multi-line, CRLF, trailing newline)',
    );
    const bodyL = readSafe(pathsL.bodyPath);
    expect(bodyL.includes('Deploy finished'), '(1) body.md carries the sender message (positive control for the absence checks below)', bodyL.slice(0, 300));
    expect(
      bodyL.includes('## Content') && bodyL.includes(BLOCK_MARKER),
      '(1) body.md carries the block text under `## Content` (the projection of source.event.blocks)',
      bodyL.slice(0, 600),
    );
    expect(
      !bodyL.includes('hikyac') && !bodyL.includes(BLOCK_ID_MARKER) && !bodyL.includes('source.event') && !FILE_HOST_PATTERN.test(bodyL) && !bodyL.includes(TOKEN_LOOKING) && !bodyL.includes(RAW_EVENT_TEXT),
      '(1) body.md carries no raw body key, no hikyac.files URL and no token-looking substring',
      bodyL.slice(0, 600),
    );

    expect(
      bodyL.includes(`- App ID: ${POSTER_APP_ID}`) && !bodyL.includes('Bot ID') && bodyL.indexOf('- Timestamp:') < bodyL.indexOf('- App ID:'),
      '(1) body.md carries the poster `- App ID:` line after `- Timestamp:` and no `Bot ID` line (the malformed bot_id is omitted)',
      bodyL.slice(0, 800),
    );
    expect(!newL.replace(/\r?\n/g, '').includes(POSTER_APP_ID), "(1) the poster app id value is absent from L's output file (it is in body.md only)", newL.slice(-600));

    // (2) embedded: read only after the turn settles.
    interface NdjsonLine { type?: string; state?: string; text?: string; notification?: { kind?: string } }
    const parseNdjsonSince = (baseline: string): NdjsonLine[] =>
      readSafe(outputPathE).slice(baseline.length).split('\n').filter((l) => l.length > 0).flatMap((l) => {
        try { return [JSON.parse(l) as NdjsonLine]; } catch { return []; }
      });
    const settledE = await waitFor(
      () => stubRequests.filter((r) => r.at >= postedAt).length >= 1 && parseNdjsonSince(beforeE).some((e) => e.type === 'state' && e.state === 'idle'),
      60_000,
      "E's embedded worker to be activated by the event, answered by the stub, and report state:idle",
    );
    expect(settledE, "(2) E's turn settled (stub answered + state:idle persisted since the baseline)", readSafe(outputPathE).slice(beforeE.length).slice(-600));
    const inboundE = parseNdjsonSince(beforeE).filter(
      (e) => e.type === 'user-message' && e.notification?.kind === 'inbound-event' && typeof e.text === 'string' && e.text.includes(TAG),
    );
    expect(inboundE.length === 1, `(2) E's NDJSON gained exactly one user-message with notification.kind='inbound-event' carrying ${TAG}`, `matches=${inboundE.length}`);
    const pathsE = pathsFor(sessionE.id, workerE.id);
    expect(
      inboundE.length === 1 && inboundE[0]!.text!.includes(`body_path=${pathsE.bodyPath}`) && inboundE[0]!.text!.includes(`instruction_path=${pathsE.instructionPath}`) && !inboundE[0]!.text!.includes('SECOND-LINE-MARKER'),
      "(2) E's notification names E's own two paths and carries no second instruction line",
      inboundE[0]?.text,
    );
    expect(
      inboundE.length === 1 && inboundE[0]!.text!.includes(`next_step=${formatFieldValue(EXTERNAL_MESSAGE_NEXT_STEP)}`),
      "(2) E's user-message text carries the same next_step directive",
      inboundE[0]?.text,
    );
    const stubSince = stubRequests.filter((r) => r.at >= postedAt);
    expect(stubSince.length === 1, '(2) the stub saw exactly ONE chat request since the POST (E was dormant and woken by this event)', `count=${stubSince.length}`);
    expect(existsSync(pathsE.bodyPath) && existsSync(pathsE.instructionPath), "(2) body.md and instruction.md exist in E's delivery directory");
    expect(
      holdsStoredInstruction(pathsE.instructionPath),
      "(2) E's instruction.md equals the stored instruction byte for byte",
    );

    // (3) paused: the deferred row, no PTY write.
    const deferredLanded = await waitFor(() => countDeferred() > deferredBefore, 30_000, "a new inbound-event deferred row for P's agent worker");
    expect(deferredLanded && countDeferred() - deferredBefore === 1, "(3) P (paused) is a deferred TARGET: exactly one new kind='inbound-event' deferred_worker_notifications row", `before=${deferredBefore} after=${countDeferred()}`);
    const row = queryOne<{ params_json: string }>(
      "SELECT params_json FROM deferred_worker_notifications WHERE session_id = ? AND worker_id = ? AND kind = 'inbound-event' ORDER BY created_at DESC LIMIT 1",
      sessionP.id,
      workerP.id,
    );
    const deferredFields = (row ? (JSON.parse(row.params_json) as { fields?: Record<string, string> }).fields : undefined) ?? {};
    const pathsP = pathsFor(sessionP.id, workerP.id);
    expect(
      deferredFields.body_path === pathsP.bodyPath && deferredFields.instruction_path === pathsP.instructionPath,
      "(3) the stored params carry P's body_path and instruction_path",
      JSON.stringify(deferredFields),
    );
    expect(
      deferredFields.next_step === EXTERNAL_MESSAGE_NEXT_STEP,
      "(3) the stored params carry the next_step directive",
      JSON.stringify(deferredFields),
    );
    expect(existsSync(pathsP.bodyPath) && existsSync(pathsP.instructionPath), "(3) body.md and instruction.md exist in P's delivery directory");
    expect(
      holdsStoredInstruction(pathsP.instructionPath),
      "(3) P's instruction.md equals the stored instruction byte for byte",
    );

    const jobDone = await waitFor(
      () => queryOne<{ status: string }>('SELECT status FROM jobs WHERE id = ?', deliveryId)?.status === JOB_STATUS.COMPLETED,
      30_000,
      'the delivery job to complete',
    );
    const job = queryOne<{ status: string; attempts: number }>('SELECT status, attempts FROM jobs WHERE id = ?', deliveryId);
    expect(jobDone && job?.attempts === 0, 'DELIVERY: the job id is the delivery id and it completed on its first attempt', JSON.stringify(job));
    await Bun.sleep(1_000);
    expect(readSafe(outputPathP) === beforeP, '(3) P received NO PTY write (its output file is unchanged)', readSafe(outputPathP).slice(beforeP.length).slice(-300));
    const ledgerAfterFirst = countLedger();
    expect(ledgerAfterFirst >= 3, 'DELIVERY: the notification ledger has a row per target (L, E, P)', `rows=${ledgerAfterFirst}`);

    // ===================================================================
    // (4) negative arms. Control: the accepted delivery above was seen by these very counters.
    // ===================================================================
    console.log('\n==> NEGATIVE ARMS (control: the accepted delivery above moved every counter used here)');
    const baseline = { deliveries: countDeliveries(), jobs: countJobs(), ledger: countLedger(), tagsL: tagCount(readSafe(outputPathL)), stub: stubRequests.length, deferred: countDeferred() };
    expect(baseline.deliveries === 1 && baseline.jobs === 1 && baseline.tagsL >= 1, 'ARMS: positive control -- the counters saw the accepted delivery (1 deliveries row, 1 job, the tag in L\'s output)', JSON.stringify(baseline));

    const wrongSignature = await post({ webhookId: `${WEBHOOK_ID}-bad`, secretToSign: 'whsec_' + Buffer.from('another-secret-another-secret!!').toString('base64') });
    expect(wrongSignature.status === 401, 'ARMS: a wrong signature is 401', `status=${wrongSignature.status}`);
    expect(countDeliveries() === baseline.deliveries, 'ARMS: the wrong signature created no deliveries row', `deliveries=${countDeliveries()}`);

    const unknownEndpoint = await post({ endpoint: 'no-such-endpoint-id', webhookId: `${WEBHOOK_ID}-404` });
    expect(unknownEndpoint.status === 404, 'ARMS: an unknown endpoint id is 404', `status=${unknownEndpoint.status}`);

    const stale = await post({ webhookId: `${WEBHOOK_ID}-stale`, timestamp: nowSeconds() - 301 });
    expect(stale.status === 401, 'ARMS: a timestamp 301 s old is 401', `status=${stale.status}`);

    const invalidId = await post({ webhookId: '../x' });
    expect(invalidId.status === 400, "ARMS: an invalid webhook id ('../x') is 400", `status=${invalidId.status}`);
    expect(countDeliveries() === baseline.deliveries && countJobs() === baseline.jobs, 'ARMS: no refused request created a deliveries row or a job', `deliveries=${countDeliveries()} jobs=${countJobs()}`);

    const replay = await post({ webhookId: WEBHOOK_ID, timestamp: nowSeconds() + 1 });
    const replayBody = (await replay.json().catch(() => null)) as { duplicate?: boolean } | null;
    expect(replay.status === 200 && replayBody?.duplicate === true, 'ARMS: a replay of the accepted webhook id is 200 and reported as a duplicate', `status=${replay.status} body=${JSON.stringify(replayBody)}`);
    await Bun.sleep(3_000);
    expect(
      countDeliveries() === baseline.deliveries && countJobs() === baseline.jobs && countLedger() === baseline.ledger,
      'ARMS: the replay created NO second deliveries row, NO second job and NO second ledger row',
      `deliveries=${countDeliveries()} jobs=${countJobs()} ledger=${countLedger()} baseline=${JSON.stringify(baseline)}`,
    );
    expect(
      tagCount(readSafe(outputPathL)) === baseline.tagsL && stubRequests.length === baseline.stub && countDeferred() === baseline.deferred,
      'ARMS: the replay produced NO second notification (L\'s output, the stub and P\'s deferred rows are unchanged)',
      `tagsL=${tagCount(readSafe(outputPathL))} stub=${stubRequests.length} deferred=${countDeferred()}`,
    );

    // ===================================================================
    // (5) ATTACHMENT REFUSAL: last, so the replay and counter assertions above read what they read.
    // ===================================================================
    console.log('\n==> ATTACHMENT REFUSAL: a signed POST whose file host is outside the allowlist');
    const refusedWebhookId = `${WEBHOOK_ID}-files`;
    const refusedDeliveryId = `inbound-webhook:${endpointId}:${refusedWebhookId}`;
    const beforeL2 = readSafe(outputPathL);
    const stdoutBefore = stdoutBuf.length;
    const stubBefore = stubRequests.length;
    const postedAt2 = Date.now();
    const refusedRes = await post({ webhookId: refusedWebhookId, rawBody: JSON.stringify(REFUSED_BODY) });
    expect(refusedRes.status === 200, '(5) the signed POST with a refused file host is accepted (200)', `status=${refusedRes.status}`);
    const tagFoundL2 = await waitFor(
      () => noticeOf(readSafe(outputPathL).slice(beforeL2.length), refusedDeliveryId) !== '',
      45_000,
      "L's output file to contain the tag of the second delivery",
    );
    const elapsedMs = Date.now() - postedAt2;
    const newL2 = readSafe(outputPathL).slice(beforeL2.length);
    const noticeL2 = noticeOf(newL2, refusedDeliveryId);
    // (i) positive control: the body was delivered, so a silent harness cannot pass the checks below.
    expect(tagFoundL2, `(5) POSITIVE CONTROL: L's output gained ${TAG} for the second delivery`, newL2.slice(-600));
    const resolverL = resolverFor(sessionL.id);
    const pathsL2 = resolverL.getInboundWebhookDeliveryPaths(sessionL.id, workerL.id, refusedDeliveryId);
    const bodyL2 = readSafe(pathsL2.bodyPath);
    expect(
      existsSync(pathsL2.bodyPath) && bodyL2.includes(REFUSED_BODY.message),
      "(5) POSITIVE CONTROL: body.md exists in L's delivery directory and carries the sender message",
      bodyL2.slice(0, 300),
    );
    // (ii) the counts.
    expect(
      noticeL2.includes('attachments_fetched=0') && noticeL2.includes('attachments_skipped=1'),
      "(5) L's notification carries attachments_fetched=0 and attachments_skipped=1",
      newL2.slice(-600),
    );
    expect(
      noticeL2.includes(`body_path=${pathsL2.bodyPath} delivery_id=${refusedDeliveryId} attachments_fetched=0 attachments_skipped=1 intent=triage`),
      "(5) the count fields sit after body_path and delivery_id and before intent",
      newL2.slice(-600),
    );
    // (iii) nothing was written as an attachment.
    const attachmentEntries = existsSync(pathsL2.attachmentsDir) ? readdirSync(pathsL2.attachmentsDir) : [];
    expect(attachmentEntries.length === 0, "(5) L's delivery directory has no attachment file (attachments/ absent or empty)", JSON.stringify(attachmentEntries));
    // (iv) the fetch never left the machine, observed: the server's own refusal record, and speed.
    const refusalLogged = await waitFor(
      () => {
        const since = stdoutBuf.slice(stdoutBefore);
        return since.includes(REFUSAL_LOG_MESSAGE) && since.includes(REFUSAL_LOG_REASON);
      },
      15_000,
      "the child server's stdout to carry the attachment refusal record",
    );
    const stdoutSince = stdoutBuf.slice(stdoutBefore);
    expect(
      refusalLogged,
      `(5) the child server's stdout carries the attachment module's refusal record ("${REFUSAL_LOG_MESSAGE}", reason ${REFUSAL_LOG_REASON})`,
      stdoutSince.slice(-600),
    );
    expect(
      !REFUSED_FILE_HOST_PATTERN.test(stdoutBuf) && !stdoutBuf.includes(REFUSED_FILE_TOKEN) &&
        !REFUSED_FILE_HOST_PATTERN.test(stderrBuf) && !stderrBuf.includes(REFUSED_FILE_TOKEN),
      '(5) the attachment URL and token appear nowhere in the captured server stdout or stderr',
      stdoutSince.slice(-600),
    );
    expect(
      !REFUSED_FILE_HOST_PATTERN.test(newL2) && !newL2.includes(REFUSED_FILE_TOKEN) && !REFUSED_FILE_HOST_PATTERN.test(bodyL2) && !bodyL2.includes(REFUSED_FILE_TOKEN),
      "(5) the attachment URL and token appear in neither L's output nor body.md",
      bodyL2.slice(0, 300),
    );
    expect(
      elapsedMs < REFUSAL_ARM_MAX_ELAPSED_MS,
      `(5) the delivery was observed in ${elapsedMs} ms, well under the 10 s attachment timeout (bound ${REFUSAL_ARM_MAX_ELAPSED_MS} ms): no connect attempt was waited on`,
      `elapsedMs=${elapsedMs}`,
    );
    const refusedJobDone = await waitFor(
      () => queryOne<{ status: string }>('SELECT status FROM jobs WHERE id = ?', refusedDeliveryId)?.status === JOB_STATUS.COMPLETED,
      30_000,
      'the second delivery job to complete',
    );
    const refusedJob = queryOne<{ status: string; attempts: number }>('SELECT status, attempts FROM jobs WHERE id = ?', refusedDeliveryId);
    expect(refusedJobDone && refusedJob?.attempts === 0, '(5) the second delivery job completed on its first attempt (the refused file did not fail the job)', JSON.stringify(refusedJob));
    // Let E's turn for this event finish before teardown deletes its session (not an assertion).
    await waitFor(() => stubRequests.length > stubBefore, 30_000, "E's turn for the second delivery");
    await Bun.sleep(1_000);

    // ===================================================================
    // (6) SIGNED REPLY: the tool, its ownership and reply-URL refusals, and the real outbound attempt up to
    // the TLS handshake. Last, so every earlier baseline is untouched. No certificate is involved: the reply
    // URL points at a plain TCP listener, so the server's real outbound call connects, the handshake fails and
    // the tool reports `connection-failed`. The listener counts connections, so a request made and a request
    // not made are both observed on the wire; it cannot see headers or the signature.
    // ===================================================================
    console.log('\n==> SIGNED REPLY: reply tool arms against a plain TCP listener (no TLS)');
    let listenerConnections = 0;
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          listenerConnections++;
          socket.end();
        },
        data() {},
      },
    });
    replyListener = listener;
    const listenerPort = listener.port;
    const urlMarker = `REPLYURLMARKER${process.pid}`;
    const replyUrl = `https://127.0.0.1:${listenerPort}/replies?token=${urlMarker}`;
    const listenerHostPort = `127.0.0.1:${listenerPort}`;

    const createEndpoint = async (label: string, extra: Record<string, unknown>): Promise<{ id: string; secret: string }> => {
      const res = await fetch(`${baseUrl}/api/repositories/${repository.id}/inbound-webhook-endpoints`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, instructionText: INSTRUCTION, ...extra }),
      });
      if (res.status !== 201) bail(`creating endpoint '${label}' failed (status ${res.status})`);
      const json = (await res.json()) as { endpoint?: { id: string }; secret?: string };
      if (!json.endpoint?.id || !json.secret) bail(`endpoint '${label}' creation returned no id or secret`);
      return { id: json.endpoint.id, secret: json.secret };
    };
    const e1 = await createEndpoint('Smoke reply enabled', { replyUrl });
    const e2 = await createEndpoint('Smoke reply disabled', {});
    // E3: the reply URL carries the {{in_reply_to}} placeholder as its last path segment, query marker after it.
    const e3 = await createEndpoint('Smoke reply placeholder', {
      replyUrl: `https://127.0.0.1:${listenerPort}/reply/{{in_reply_to}}?token=${urlMarker}`,
    });

    // S1 = L (a target of both deliveries). S2 = a fresh session that is a target of neither.
    const sessionS2 = await createSession(baseUrl, { type: 'quick', locationPath: repoDir, agentId: agent.id });
    sessionsToDelete.unshift(sessionS2.id);

    const REPLY_DELIVERY_BODY = JSON.stringify({
      schema_version: 2,
      message: 'Reply arm delivery',
      hikyac: { v: 1, permalink: null, files: [] },
      source: { type: 'slack', ids: { channel: 'C123', ts: '1700000002.000100' }, event: null, truncated: false },
    });
    const deliverTo = async (endpoint: { id: string; secret: string }, webhookId: string): Promise<string> => {
      const dId = `inbound-webhook:${endpoint.id}:${webhookId}`;
      const beforeDelivery = readSafe(outputPathL);
      const res = await post({ endpoint: endpoint.id, secretToSign: endpoint.secret, webhookId, rawBody: REPLY_DELIVERY_BODY });
      expect(res.status === 200, `(6) the signed delivery ${webhookId} is accepted (200)`, `status=${res.status}`);
      const noted = await waitFor(
        () => readSafe(outputPathL).slice(beforeDelivery.length).replace(/\r?\n/g, '').includes(`delivery_id=${dId}`),
        45_000,
        `L's output to carry delivery_id=${dId}`,
      );
      expect(noted, `(6) POSITIVE CONTROL: L's notification for ${webhookId} carries delivery_id=<the delivery id>`, readSafe(outputPathL).slice(beforeDelivery.length).slice(-500));
      return dId;
    };
    const stubBeforeReply = stubRequests.length;
    const deliveryE1 = await deliverTo(e1, `${WEBHOOK_ID}-reply-on`);
    const deliveryE2 = await deliverTo(e2, `${WEBHOOK_ID}-reply-off`);
    const deliveryE3 = await deliverTo(e3, `${WEBHOOK_ID}-reply-placeholder`);

    let toolCallId = 100;
    const callTool = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': mcpSessionId },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: toolCallId++ }),
      });
      const json = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
      return { isError: json.result?.isError === true, text: json.result?.content?.[0]?.text ?? '' };
    };
    interface ReplyResult { replyId?: string; attempt?: number; outcome?: string; reason?: string }
    const REPLY_BODY = { text: 'Reply arm answer', n: 1 };
    const replyRow = (id: string) =>
      queryOne<{ attempt_count: number; last_status: number | null }>('SELECT attempt_count, last_status FROM inbound_webhook_replies WHERE id = ?', id);
    const countReplyRows = (): number => countOf('SELECT COUNT(*) as c FROM inbound_webhook_replies');
    const toolTexts: string[] = [];
    /** A tool error arrives as `{ "error": "<message>" }` text. */
    const errorMessageOf = (r: { isError: boolean; text: string }): string | null => {
      if (!r.isError) return null;
      try {
        return (JSON.parse(r.text) as { error?: string }).error ?? null;
      } catch {
        return r.text;
      }
    };

    // A1: the outbound attempt (the control for B and C).
    const connectionsBeforeA1 = listenerConnections;
    const rowsBeforeA1 = countReplyRows();
    const a1 = await callTool('reply_to_inbound_webhook', { sessionId: sessionL.id, deliveryId: deliveryE1, body: REPLY_BODY });
    toolTexts.push(a1.text);
    const a1Result = (a1.isError ? {} : JSON.parse(a1.text || '{}')) as ReplyResult;
    const replyId = a1Result.replyId ?? '';
    expect(
      !a1.isError && a1Result.outcome === 'no-response' && a1Result.reason === 'connection-failed' && a1Result.attempt === 1 && /^reply_[0-9a-f-]{36}$/.test(replyId),
      '(6) A1: S1 replying to E1\'s delivery returns no-response / connection-failed, attempt 1, a reply_<uuid> id',
      a1.text.slice(0, 300),
    );
    expect(listenerConnections === connectionsBeforeA1 + 1, '(6) A1: the listener saw exactly one new connection (the real outbound attempt)', `before=${connectionsBeforeA1} after=${listenerConnections}`);
    const rowA1 = replyRow(replyId);
    expect(
      rowA1?.attempt_count === 1 && rowA1.last_status === null && countReplyRows() === rowsBeforeA1 + 1,
      '(6) A1: one new reply row with attempt_count 1 and last_status NULL',
      JSON.stringify(rowA1),
    );

    // A2: a resend with the returned id and the same body.
    const connectionsBeforeA2 = listenerConnections;
    const a2 = await callTool('reply_to_inbound_webhook', { sessionId: sessionL.id, deliveryId: deliveryE1, body: REPLY_BODY, replyId });
    toolTexts.push(a2.text);
    const a2Result = (a2.isError ? {} : JSON.parse(a2.text || '{}')) as ReplyResult;
    expect(
      !a2.isError && a2Result.replyId === replyId && a2Result.attempt === 2 && a2Result.reason === 'connection-failed',
      '(6) A2: the resend keeps the same reply id and is attempt 2',
      a2.text.slice(0, 300),
    );
    expect(listenerConnections === connectionsBeforeA2 + 1, '(6) A2: the listener saw exactly one more connection', `before=${connectionsBeforeA2} after=${listenerConnections}`);
    expect(replyRow(replyId)?.attempt_count === 2 && countReplyRows() === rowsBeforeA1 + 1, '(6) A2: the same row now has attempt_count 2 and no row was added', JSON.stringify(replyRow(replyId)));

    // B: a session that was not a target of the delivery. Read after the call returns, next to A1/A2 above.
    const connectionsBeforeB = listenerConnections;
    const rowsBeforeB = countReplyRows();
    const b = await callTool('reply_to_inbound_webhook', { sessionId: sessionS2.id, deliveryId: deliveryE1, body: REPLY_BODY });
    toolTexts.push(b.text);
    expect(errorMessageOf(b) === 'Unknown delivery', '(6) B: S2 (not a target) replying to E1\'s delivery is the error "Unknown delivery"', b.text.slice(0, 300));
    expect(listenerConnections === connectionsBeforeB, '(6) B: the listener saw no new connection', `before=${connectionsBeforeB} after=${listenerConnections}`);
    expect(countReplyRows() === rowsBeforeB, '(6) B: no reply row was created', `rows=${countReplyRows()} before=${rowsBeforeB}`);

    // C: an endpoint without a reply URL.
    const connectionsBeforeC = listenerConnections;
    const rowsBeforeC = countReplyRows();
    const c = await callTool('reply_to_inbound_webhook', { sessionId: sessionL.id, deliveryId: deliveryE2, body: REPLY_BODY });
    toolTexts.push(c.text);
    expect(errorMessageOf(c) === 'Replies are not enabled for this endpoint', '(6) C: S1 replying to E2\'s delivery is the error "Replies are not enabled for this endpoint"', c.text.slice(0, 300));
    expect(listenerConnections === connectionsBeforeC, '(6) C: the listener saw no new connection', `before=${connectionsBeforeC} after=${listenerConnections}`);
    expect(countReplyRows() === rowsBeforeC, '(6) C: no reply row was created', `rows=${countReplyRows()} before=${rowsBeforeC}`);

    // A4: an endpoint whose reply URL carries the placeholder. The real outbound call must accept the expanded
    // URL (one new connection, then the handshake fails). The listener cannot see the request path, so what the
    // path carried is proven in process by the unit tests, not here (no polarity is claimed for this arm).
    const connectionsBeforeA4 = listenerConnections;
    const a4 = await callTool('reply_to_inbound_webhook', { sessionId: sessionL.id, deliveryId: deliveryE3, body: REPLY_BODY });
    toolTexts.push(a4.text);
    const a4Result = (a4.isError ? {} : JSON.parse(a4.text || '{}')) as ReplyResult;
    expect(
      !a4.isError && a4Result.outcome === 'no-response' && a4Result.reason === 'connection-failed' && a4Result.attempt === 1,
      '(6) A4: a reply to the placeholder endpoint\'s delivery returns no-response / connection-failed, attempt 1',
      a4.text.slice(0, 300),
    );
    expect(listenerConnections === connectionsBeforeA4 + 1, '(6) A4: the listener saw exactly one new connection (the expanded URL was accepted by the real outbound call)', `before=${connectionsBeforeA4} after=${listenerConnections}`);
    console.log(`    A4 tool result (truncated): ${a4.text.slice(0, 200)}`);
    expect(
      toolTexts.every((t) => !t.includes('{{in_reply_to}}') && !t.includes(urlMarker)),
      '(6) A4: the placeholder literal and the query marker appear in no tool result',
    );

    // A3: nothing secret leaves, over A1 and A2 (and the refusals). Control: the captured output is non-empty
    // and carries the reply's own ids, so the scan below is looking at a stream that demonstrably sees them.
    const idsLogged = await waitFor(() => stdoutBuf.includes(replyId) && stdoutBuf.includes(deliveryE1), 15_000, "the child's stdout to carry the reply's ids");
    expect(idsLogged && stdoutBuf.length > 0, '(6) A3: POSITIVE CONTROL: the child\'s captured stdout carries the reply id and the delivery id', stdoutBuf.slice(-300));
    // The scan itself runs in `finally`, after the child exited and both output readers drained, so output
    // that arrives after this point (a resend's late log chunk) is inside what is scanned.
    finalSecrecyScan = { secrets: [e1.secret, e2.secret, e3.secret, urlMarker, listenerHostPort], toolTexts };

    // Let E's turns for these deliveries finish before teardown deletes its session (not an assertion).
    await waitFor(() => stubRequests.length >= stubBeforeReply + 3, 30_000, "E's turns for the three reply-arm deliveries");
    await Bun.sleep(1_000);

    // ===================================================================
    // (7) BODY VERSIONS: last, so every baseline above is untouched. Every part uses the main endpoint's counters.
    // ===================================================================
    console.log('\n==> BODY VERSIONS: a signed schema_version 2 delivery, then a schema_version 3 one and a version 1 one');
    const v2WebhookId = `${WEBHOOK_ID}-v2`;
    const v2DeliveryId = `inbound-webhook:${endpointId}:${v2WebhookId}`;
    const beforeL3 = readSafe(outputPathL);
    const stdoutBeforeV2 = stdoutBuf.length;
    const stubBeforeV2 = stubRequests.length;
    const deliveriesBeforeV2 = countDeliveries();
    const jobsBeforeV2 = countJobs();
    const v2Res = await post({ webhookId: v2WebhookId, rawBody: JSON.stringify(V2_BODY) });
    expect(v2Res.status === 200, '(7a) the signed schema_version 2 POST is accepted (200)', `status=${v2Res.status}`);
    const tagFoundL3 = await waitFor(
      () => noticeOf(readSafe(outputPathL).slice(beforeL3.length), v2DeliveryId) !== '',
      45_000,
      "L's output file to contain the tag of the version 2 delivery",
    );
    const newL3 = readSafe(outputPathL).slice(beforeL3.length);
    expect(tagFoundL3, `(7a) POSITIVE CONTROL: L's output gained ${TAG} for the version 2 delivery`, newL3.slice(-600));
    const countersMovedByV2 = countDeliveries() === deliveriesBeforeV2 + 1 && countJobs() === jobsBeforeV2 + 1;
    expect(countersMovedByV2, '(7a) POSITIVE CONTROL: the version 2 delivery moved the deliveries and jobs counters by one each', `deliveries=${countDeliveries()} jobs=${countJobs()}`);
    const pathsL3 = resolverFor(sessionL.id).getInboundWebhookDeliveryPaths(sessionL.id, workerL.id, v2DeliveryId);
    const bodyL3 = readSafe(pathsL3.bodyPath);
    expect(existsSync(pathsL3.bodyPath) && bodyL3.includes('Version two delivery'), "(7a) body.md exists in L's delivery directory and carries the sender message", bodyL3.slice(0, 300));
    expect(
      bodyL3.includes(`- Permalink: ${V2_PERMALINK}`) &&
        bodyL3.includes('- Channel: C777') &&
        bodyL3.includes('- Timestamp: 1700000002.000100') &&
        bodyL3.includes(`- App ID: ${V2_APP_ID}`),
      '(7a) body.md shows the Permalink, Channel, Timestamp and App ID lines read from the version 2 body',
      bodyL3.slice(0, 500),
    );
    const contentAt = bodyL3.indexOf('## Content');
    expect(
      contentAt > bodyL3.indexOf('## Message') && bodyL3.indexOf(V2_BLOCK_MARKER) > contentAt && bodyL3.indexOf(V2_BLOCK_MARKER) < bodyL3.indexOf('## Details'),
      '(7a) body.md carries the block marker under ## Content, between ## Message and ## Details',
      bodyL3.slice(0, 500),
    );
    // The reply address is never read: absent from body.md, L's output and everything the child printed.
    const v2ChildOutputDrained = await waitFor(() => stdoutBuf.slice(stdoutBeforeV2).includes('Slack content projected'), 15_000, "the child's stdout to carry the projection record of the version 2 delivery");
    expect(
      !bodyL3.includes(V2_REPLY_URL_MARKER) && !newL3.includes(V2_REPLY_URL_MARKER) && !stdoutBuf.includes(V2_REPLY_URL_MARKER) && !stderrBuf.includes(V2_REPLY_URL_MARKER),
      "(7a) the reply address marker is absent from body.md, from L's output file and from the child's captured stdout and stderr",
      bodyL3.slice(0, 300),
    );
    // (7c) the child's own record names the version it read, for this delivery.
    // The dev logger colours values with ANSI escapes; strip them so a number is matched as printed text.
    const stdoutSinceV2 = stdoutBuf.slice(stdoutBeforeV2).replace(/\u001b\[[0-9;]*m/g, '');
    let projectedWithVersion2 = false;
    for (let at = stdoutSinceV2.indexOf('Slack content projected'); at !== -1; at = stdoutSinceV2.indexOf('Slack content projected', at + 1)) {
      const window = stdoutSinceV2.slice(Math.max(0, at - 700), at + 700);
      if (window.includes(v2DeliveryId) && /schemaVersion"?:\s*2\b/.test(window)) projectedWithVersion2 = true;
    }
    expect(
      v2ChildOutputDrained && projectedWithVersion2,
      '(7c) the child server\'s stdout carries the projection record of the version 2 delivery with schemaVersion 2',
      stdoutSinceV2.slice(-800),
    );
    const v2JobDone = await waitFor(
      () => queryOne<{ status: string }>('SELECT status FROM jobs WHERE id = ?', v2DeliveryId)?.status === JOB_STATUS.COMPLETED,
      30_000,
      'the version 2 delivery job to complete',
    );
    expect(v2JobDone && queryOne<{ attempts: number }>('SELECT attempts FROM jobs WHERE id = ?', v2DeliveryId)?.attempts === 0, '(7a) the version 2 delivery job completed on its first attempt', '');

    // (7b) a version this receiver does not read is a permanent 400 and leaves no row, against the positive control above.
    const stdoutBeforeV3 = stdoutBuf.length;
    const deliveriesBeforeV3 = countDeliveries();
    const jobsBeforeV3 = countJobs();
    const v3Res = await post({ webhookId: `${WEBHOOK_ID}-v3`, rawBody: JSON.stringify(UNSUPPORTED_VERSION_BODY) });
    expect(v3Res.status === 400, '(7b) a signed schema_version 3 POST is answered 400', `status=${v3Res.status}`);
    expect(
      countersMovedByV2 && countDeliveries() === deliveriesBeforeV3 && countJobs() === jobsBeforeV3 && deliveriesBeforeV3 === deliveriesBeforeV2 + 1,
      '(7b) the schema_version 3 POST created no deliveries row and no job (the control above shows those counters do move)',
      `deliveries=${countDeliveries()} jobs=${countJobs()} before=${deliveriesBeforeV3}/${jobsBeforeV3}`,
    );
    const refusalReasonLogged = await waitFor(
      () => {
        const since = stdoutBuf.slice(stdoutBeforeV3);
        return since.includes('Inbound webhook refused') && since.includes('unsupported-schema-version');
      },
      15_000,
      "the child's stdout to carry the unsupported-schema-version refusal record",
    );
    expect(refusalReasonLogged, '(7b) the child server\'s stdout carries the refusal record with reason unsupported-schema-version', stdoutBuf.slice(stdoutBeforeV3).slice(-600));

    // (7d) an otherwise valid version 1 body is refused the same way, against the same positive control.
    const stdoutBeforeV1 = stdoutBuf.length;
    const deliveriesBeforeV1 = countDeliveries();
    const jobsBeforeV1 = countJobs();
    const v1Res = await post({ webhookId: `${WEBHOOK_ID}-v1`, rawBody: JSON.stringify(VERSION_1_BODY) });
    expect(v1Res.status === 400, '(7d) a signed schema_version 1 POST is answered 400', `status=${v1Res.status}`);
    expect(
      countersMovedByV2 && countDeliveries() === deliveriesBeforeV1 && countJobs() === jobsBeforeV1,
      '(7d) the schema_version 1 POST created no deliveries row and no job (the control above shows those counters do move)',
      `deliveries=${countDeliveries()} jobs=${countJobs()} before=${deliveriesBeforeV1}/${jobsBeforeV1}`,
    );
    const v1RefusalLogged = await waitFor(
      () => {
        const since = stdoutBuf.slice(stdoutBeforeV1);
        return since.includes('Inbound webhook refused') && since.includes('unsupported-schema-version');
      },
      15_000,
      "the child's stdout to carry the refusal record of the schema_version 1 POST",
    );
    expect(v1RefusalLogged, '(7d) the child server\'s stdout carries the refusal record with reason unsupported-schema-version', stdoutBuf.slice(stdoutBeforeV1).slice(-600));
    // The reply address marker is also part of the final secrecy scan, after the child exited and both readers drained.
    if (finalSecrecyScan) finalSecrecyScan.secrets.push(V2_REPLY_URL_MARKER);
    // Let E's turn for the version 2 delivery finish before teardown deletes its session (not an assertion).
    await waitFor(() => stubRequests.length > stubBeforeV2, 30_000, "E's turn for the version 2 delivery");
    await Bun.sleep(1_000);
    void stdoutBuf;
    void stderrBuf;
  } finally {
    if (failures.length > 0 && printStubStateOnFailure) printStubStateOnFailure();
    if (failures.length > 0) {
      console.error(`==> server stdout tail:\n${stdoutBuf.slice(-1500)}\n==> server stderr tail:\n${stderrBuf.slice(-800)}`);
    }
    // Delete the sessions through the real route while the server is up so the PTY shell and the
    // embedded worker are torn down by the server itself (SIGHUP for the PTY), then stop the server,
    // then the stub, then remove the disposable home.
    if (proc) {
      for (const id of sessionsToDelete) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          await fetch(`${baseUrl}/api/sessions/${id}`, { method: 'DELETE', signal: controller.signal });
          clearTimeout(timer);
        } catch (err) {
          console.error(`==> WARNING: teardown DELETE of session ${id} failed: ${String(err)}`);
        }
      }
      proc.kill();
      await proc.exited;
      const drainTimer = { id: undefined as ReturnType<typeof setTimeout> | undefined };
      const drainDeadline = new Promise<'deadline'>((resolve) => {
        drainTimer.id = setTimeout(() => resolve('deadline'), DRAIN_DEADLINE_MS);
      });
      const drain = await Promise.race([Promise.all([stdoutDrained, stderrDrained]), drainDeadline]);
      clearTimeout(drainTimer.id);
      const drainedCleanly = drain !== 'deadline' && drain[0] && drain[1];
      if (finalSecrecyScan && !drainedCleanly) {
        expect(
          false,
          '(6) A3: the child output readers finished cleanly before the final secrecy scan',
          drain === 'deadline' ? `drain deadline of ${DRAIN_DEADLINE_MS} ms expired` : `stdout reader ok=${drain[0]}, stderr reader ok=${drain[1]}; the scan was not run`,
        );
      } else if (finalSecrecyScan) {
        const everything = [stdoutBuf, stderrBuf, ...finalSecrecyScan.toolTexts].join('\n');
        expect(
          finalSecrecyScan.secrets.every((secret) => !everything.includes(secret)),
          '(6) A3: neither endpoint secret, the reply URL query marker nor the listener address appears in any tool result or captured server output (scanned after the child exited and both readers drained)',
        );
      }
    }
    if (stubServer) stubServer.stop(true);
    if (replyListener) replyListener.stop(true);
    try {
      rmSync(scratchRoot, { recursive: true, force: true });
      console.log(`\n==> cleaned up scratch root: ${scratchRoot}`);
    } catch (err) {
      console.error(`==> WARNING: failed to clean up ${scratchRoot}: ${String(err)}`);
    }
  }

  console.log(`\n==> wall-clock: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log(`PASSED: ${passes} assertion(s) passed`);
  process.exit(0);
}

// Guarded: importing this module must not fire a run as a side effect.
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
