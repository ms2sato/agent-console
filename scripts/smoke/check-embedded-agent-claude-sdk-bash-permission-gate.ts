#!/usr/bin/env bun
import './_env.js';
/**
 * Shipping-path smoke for Issue #2373 (Layer 2 F3b): drives a REAL
 * `claude-sdk` embedded-agent worker's native `Bash` tool through the real
 * `PreToolUse` hook (`sdk-engine.ts`'s `buildOptions()`) that enforces
 * `bashRules`, against a local, zero-cost stub Anthropic Messages API. Two
 * cases -- sandbox OFF and sandbox ON -- each with a same-run positive
 * control, all through the real `EmbeddedAgentWorkerService.activate`: the
 * real spawn, the real `sh -> bun -> claude` tree, the real installed
 * `@anthropic-ai/claude-agent-sdk` and the account's installed `claude` CLI.
 *
 * WHAT IS REAL: a real `AppContext` (real SQLite via `createTestContext`), a
 * real `/mcp` on a real port, two real `claude-sdk` embedded-agent workers
 * spawned by the real `EmbeddedAgentWorkerService`, the real
 * `resolveEmbeddedAgentSandboxConfig` reading real on-disk
 * `.claude/settings.json` fixtures, and the real installed SDK/CLI.
 *
 * THE STUB PROVIDER (zero cost -- the same technique
 * `probe-sdk-sandbox-settings-interaction.ts` and this PR's own Step 0 probe,
 * `probe-sdk-pretooluse-bash-permission-gate.ts`, use): a local `Bun.serve`
 * answering the Anthropic Messages SSE wire shape, with `ANTHROPIC_BASE_URL`
 * pointed at it and a fixed, fake `ANTHROPIC_API_KEY`. Not reimplemented from
 * either precedent (`workflow.md`'s duplication check): the Step 0 probe's
 * stub is a single mutable `currentScript` queue driving ONE case at a time,
 * sequentially; this smoke needs TWO workers' conversations distinguishable
 * on ONE shared server, so it is keyed by `body.model` instead -- the same
 * keying shape `check-embedded-agent-openai-api-srt-wrap.ts` uses for its
 * own (OpenAI-shaped) stub, adapted here to the Anthropic Messages SSE event
 * shapes the Step 0 probe's stub already established for this wire format.
 *
 * ENV-ISOLATION / FAIL-CLOSED CREDENTIAL CONTRACT (Orchestrator directive):
 * pointing a real, authenticated-by-default CLI at a stub must not risk a
 * real, billed call if the stub is somehow bypassed. Three layers, all
 * checked BEFORE any worker is activated:
 *
 *   1. `seedIsolatedClaudeConfig` builds an isolated `CLAUDE_CONFIG_DIR`
 *      (credential-shaped fields stripped, `.ssh`/real `~/.claude.json`
 *      never touched) pre-trusting both fixture cwds.
 *   2. `assertNoClaudeAuth(isolatedClaudeConfigDir, {})` verifies the
 *      FILE-based checks (no `.credentials.json`, no apiKey-shaped field in
 *      `.claude.json`, no `apiKeyHelper`/env leak in a `settings.json` --
 *      none is ever written here, so this is vacuously satisfied, verified
 *      rather than assumed). The empty `childEnv` argument is deliberate:
 *      this call's own env-check would otherwise reject the two stub values
 *      this script intentionally sets (see 3).
 *   3. Three explicit assertions on `getCleanChildProcessEnv()` -- the EXACT
 *      production function `EmbeddedAgentWorkerService` composes the
 *      subprocess env from -- read at the moment just before the first
 *      activation: `ANTHROPIC_API_KEY` strictly equals the fixed stub
 *      sentinel, `ANTHROPIC_BASE_URL` strictly equals this run's own stub
 *      server URL, and every OTHER `CLAUDE_AUTH_ENV_VARS` entry (OAuth
 *      tokens, AWS/Bedrock/Vertex credentials, etc.) is absent. A failure in
 *      any of 2/3 THROWS and aborts before any worker is ever activated --
 *      these are harness preconditions, not measurement targets (mapped to
 *      exit 2, like `isolated-claude-config.ts`'s own documented contract).
 *
 * `enabledTools` has no `Bash` on either the only production `claude-sdk`
 * definition (`claude-sdk-builtin.ts`) or on `DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS`,
 * and is not representable at all on `createEmbeddedAgent`'s claude-sdk arm
 * (`embedded-agent-manager.ts`'s own doc comment: "MINIMAL create -- `{
 * name, provider: { model } }` only"). This script therefore creates each
 * definition with `createEmbeddedAgent` and then `updateEmbeddedAgent(id, {
 * enabledTools: ['Bash'] })` -- both ordinary production manager calls, no
 * direct repository/map manipulation -- to reach a definition the hook can
 * actually be exercised against.
 *
 * TWO CASES, EACH ITS OWN QUICK SESSION / WORKER / DEFINITION, SHARING THE
 * ONE STUB SERVER (keyed by `body.model`):
 *
 *   OFF (`sandbox.enabled: false`, real settings.json at `offDir`): the
 *     resolved config carries `enabled: false` (no `Options.sandbox` is
 *     built at all -- `buildSandboxOptions` returns `undefined`), but a real
 *     `permissions.deny` rule still blocks a matching `Bash` call via the
 *     `PreToolUse` hook alone, proving the hook runs unconditionally,
 *     independent of the OS-level sandbox.
 *   ON (`sandbox.enabled: true`, real settings.json at `onDir`, no git
 *     fixture needed -- `resolveSandboxContext`'s own fail-closed rule
 *     tolerates "not a git repository" as "no git overlay", confirmed by
 *     reading that function directly rather than assumed): the identical
 *     deny/control pair, now with the OS-level SDK native sandbox genuinely
 *     enabled around it, proving the gate coexists with an active
 *     `Options.sandbox`. No explicit `filesystem.allowWrite` grant is
 *     needed for the control command: `probe-sdk-sandbox-settings-interaction.ts`'s
 *     `runM2DefaultFsScope` measurement found the SDK's native sandbox
 *     denies writes OUTSIDE `cwd` by default but allows them INSIDE it with
 *     no explicit `filesystem` config at all, and both marker files live
 *     inside the worker's own cwd.
 *
 * Both cases resolve `bashRules`/`sandbox` through the REAL, unmocked
 * `resolveEmbeddedAgentSandboxConfig`, via a `resolveSandboxConfigFn`
 * override that only pins the USER-layer home (via `lookupOsUserFn`) to a
 * disposable, verified-empty fixture -- never a hand-built
 * `EmbeddedAgentSandboxConfig` stand-in -- so the settings.json -> hook wire
 * is exercised end to end, matching
 * `check-embedded-agent-openai-api-srt-wrap.ts`'s own OFF/ON-real design for
 * the sibling `openai-api` engine's identical Issue #2371 interaction.
 *
 * Polarity mode: `--expect-unblocked` zeroes `bashRules` out of the
 * resolved config right before it reaches the worker (every other field --
 * `enabled`, etc. -- stays genuinely resolved), simulating "the #2373 fix is
 * absent" at the exact field the hook reads, without touching source.
 * Mirrors `check-embedded-agent-openai-api-srt-wrap.ts`'s own
 * `--expect-unblocked` flag.
 *
 * THE CREDENTIAL-SOURCE REPORT is checked in the same two turns: the real CLI's
 * `system:init` and `accountInfo()` produce a server-only `credential-source`
 * event that must be logged once per worker, and must appear neither in the
 * worker's output file nor in what an attached client receives. The log is
 * observed by wrapping the worker service's own child logger (the arguments are
 * recorded and still forwarded to the real logger). Mutation measured: having
 * the server append the event before handling it fails both cases' two absence
 * checks (worker output file, attached client).
 *
 * Registered in `.claude/rules/smoke-verification-embedded.md`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { shq } from './probe-sdk-sandbox-settings-interaction.js';
import { seedIsolatedClaudeConfig, assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS } from './isolated-claude-config.js';
import { findClaudeCode } from '../../packages/embedded-agent/src/claude-code-resolver.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

const FAKE_ANTHROPIC_API_KEY = 'sk-ant-stub-not-a-real-key';

/**
 * `pathEnv` with the directory of `claudePath` appended when it is missing, so
 * that a worker whose `HOME` has been replaced still finds an installation at
 * the account's `~/.local/bin`.
 */
export function pathWithClaudeDir(pathEnv: string, claudePath: string | null): string {
  if (claudePath === null) return pathEnv;
  const dir = path.dirname(claudePath);
  return pathEnv.split(path.delimiter).includes(dir) ? pathEnv : [pathEnv, dir].filter(Boolean).join(path.delimiter);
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

/** A harness precondition, not a measurement target: a failure here throws and maps to exit 2. */
function assertFailClosed(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    console.log(`  OK    ${label}`);
    return;
  }
  const shown = detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  throw new Error(`FAIL-CLOSED CHECK FAILED: ${label}${shown}`);
}

/** One scripted `Bash` tool-call step. `label` is used only in log/assertion text. */
interface Step {
  label: string;
  command: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Stub Anthropic Messages API: one scripted `Bash` call per already-seen
// tool_result, over SSE in the shape `@anthropic-ai/claude-agent-sdk`
// expects (event shapes per this PR's own Step 0 probe), keyed by
// `body.model` so two workers' conversations can share one server (keying
// shape per `check-embedded-agent-openai-api-srt-wrap.ts`'s own stub). See
// the module header's duplication-check note.
// ---------------------------------------------------------------------------

interface Scenario {
  steps: Step[];
  finalText: string;
}

function sse(events: Array<[string, unknown]>): Response {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function startStubServer(scenariosByModel: Map<string, Scenario>): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'POST' || !url.pathname.endsWith('/v1/messages')) return Response.json({});
      const body = (await req.json()) as { model?: string; messages: Array<{ role: string; content: unknown }> };
      const scenario = scenariosByModel.get(body.model ?? '');
      if (!scenario) return Response.json({ error: 'unknown model' }, { status: 400 });
      const blocks = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as Array<
        Record<string, unknown>
      >;
      const toolResultCount = blocks.filter((b) => b.type === 'tool_result').length;
      const next = toolResultCount < scenario.steps.length ? scenario.steps[toolResultCount] : undefined;
      const message = {
        id: `msg_${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: body.model ?? 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const block = next
        ? { type: 'tool_use', id: `toolu_${toolResultCount}_${crypto.randomUUID().slice(0, 8)}`, name: 'Bash', input: {} }
        : { type: 'text', text: '' };
      const delta = next
        ? { type: 'input_json_delta', partial_json: JSON.stringify({ command: next.command }) }
        : { type: 'text_delta', text: scenario.finalText };
      return sse([
        ['message_start', { type: 'message_start', message }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]);
    },
  });
}

async function main(): Promise<void> {
  process.chdir('/');
  // The server's default is `off`; it reads this at module load, so set it before
  // the dynamic server imports below.
  process.env.AGENT_CONSOLE_OS_SANDBOX = 'on';

  const rawArgs = process.argv.slice(2).filter((a) => a !== '--');
  const expectUnblocked = rawArgs.includes('--expect-unblocked');

  // Installed BEFORE any server module below: the worker service creates its
  // child logger at import time.
  const { rootLogger } = await import('../../packages/server/src/lib/logger.js');
  const serviceLogCalls: unknown[][] = [];
  const createChild = rootLogger.child.bind(rootLogger);
  Object.assign(rootLogger, {
    child: (bindings: Record<string, unknown>) => {
      const child = createChild(bindings);
      if (bindings.service !== 'embedded-agent-worker-service') return child;
      const info = child.info.bind(child) as (...args: unknown[]) => void;
      return Object.assign(child, {
        info: (...args: unknown[]) => {
          serviceLogCalls.push(args);
          info(...args);
        },
      });
    },
  });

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
  const { getCleanChildProcessEnv } = await import('../../packages/server/src/services/env-filter.js');

  const serverSrcDir = path.join(import.meta.dir, '../../packages/server/src');
  const honoEntryPath = Bun.resolveSync('hono', serverSrcDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { Hono } = (await import(honoEntryPath)) as { Hono: new () => any };

  let ctx: AppContext | undefined;
  let appServer: ReturnType<typeof Bun.serve> | undefined;
  let stubServer: ReturnType<typeof Bun.serve> | undefined;
  let realConfigDir: string | undefined;
  let fixtureRoot: string | undefined;
  // os-environment-coupling.md Discipline 2: never write under the real
  // operator home, even transiently. Both restored in `finally`.
  const homeEnvWasSet = Object.prototype.hasOwnProperty.call(process.env, 'HOME');
  const originalHomeEnv = process.env.HOME;
  const originalPathEnv = process.env.PATH;
  const claudeConfigDirEnvWasSet = Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR');
  const originalClaudeConfigDirEnv = process.env.CLAUDE_CONFIG_DIR;
  const anthropicBaseUrlEnvWasSet = Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_BASE_URL');
  const originalAnthropicBaseUrlEnv = process.env.ANTHROPIC_BASE_URL;
  const anthropicApiKeyEnvWasSet = Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_API_KEY');
  const originalAnthropicApiKeyEnv = process.env.ANTHROPIC_API_KEY;

  try {
    realConfigDir = path.join(os.tmpdir(), `ac-2373-smoke-cfg-${crypto.randomUUID()}`);
    fs.mkdirSync(realConfigDir, { recursive: true });
    process.env.AGENT_CONSOLE_HOME = realConfigDir;

    fixtureRoot = path.join(os.tmpdir(), `ac-2373-smoke-fixture-${crypto.randomUUID()}`);
    fs.mkdirSync(fixtureRoot, { recursive: true });

    // -----------------------------------------------------------------
    // Disposable fake home: used both as `process.env.HOME` (Discipline 2)
    // and as the fixed `lookupOsUserFn` homeDir below, so the bashRules
    // USER layer resolves against a verified-empty `.claude/settings.json`
    // rather than the real operator's own -- see
    // `check-embedded-agent-openai-api-srt-wrap.ts`'s identical fixture for
    // why an unverified "happens to be empty" assumption is not good enough.
    // -----------------------------------------------------------------
    const fakeHomeDir = path.join(fixtureRoot, 'fake-home');
    fs.mkdirSync(fakeHomeDir, { recursive: true });
    // Looked up before HOME is replaced; with none found the workers refuse to start.
    process.env.PATH = pathWithClaudeDir(process.env.PATH ?? '', findClaudeCode());
    process.env.HOME = fakeHomeDir;
    const fakeHomeSettingsDir = path.join(fakeHomeDir, '.claude');
    fs.mkdirSync(fakeHomeSettingsDir, { recursive: true });
    const fakeHomeSettingsFile = path.join(fakeHomeSettingsDir, 'settings.json');
    const fakeHomeSettingsContent: Record<string, never> = {};
    fs.writeFileSync(fakeHomeSettingsFile, JSON.stringify(fakeHomeSettingsContent));
    const fakeHomeSettingsReadBack = JSON.parse(fs.readFileSync(fakeHomeSettingsFile, 'utf-8'));
    if (JSON.stringify(fakeHomeSettingsReadBack) !== JSON.stringify(fakeHomeSettingsContent)) {
      throw new Error('fixture user-layer settings.json did not round-trip as intended-empty');
    }

    // -----------------------------------------------------------------
    // Two fixture cwds, neither anchored in a git repository -- OFF's
    // resolved config carries `enabled: false` (no git context attempted at
    // all), and ON's `resolveSandboxContext` tolerates "not a git
    // repository" as "no git overlay" (confirmed by reading that function
    // directly: `sandbox-context-resolver.ts`'s `resolveGitDirs` catches
    // `NotAGitRepositoryError` and returns all-null, never throwing). Marker
    // files live INSIDE each cwd, so ON's control command needs no explicit
    // `filesystem.allowWrite` grant (see module header).
    // -----------------------------------------------------------------
    const offDir = path.join(fixtureRoot, 'off-dir');
    fs.mkdirSync(offDir, { recursive: true });
    const offMarkerFile = path.join(offDir, 'off-bashrules-marker.txt');
    const offControlMarkerFile = path.join(offDir, 'off-bashrules-control-marker.txt');

    const onDir = path.join(fixtureRoot, 'on-dir');
    fs.mkdirSync(onDir, { recursive: true });
    const onMarkerFile = path.join(onDir, 'on-bashrules-marker.txt');
    const onControlMarkerFile = path.join(onDir, 'on-bashrules-control-marker.txt');

    // Trailing `*` matters, not just the leading one: `shq` single-quotes
    // the path, so the subcommand text ends in `...<basename>'`, and the
    // matcher anchors the whole subcommand (same note as the openai-api
    // sibling's identical fixture).
    function writeBashRulesSettingsJson(dir: string, markerFile: string, sandboxEnabled: boolean): void {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      const pattern = `touch *${path.basename(markerFile)}*`;
      fs.writeFileSync(
        path.join(dir, '.claude', 'settings.json'),
        JSON.stringify({ sandbox: { enabled: sandboxEnabled }, permissions: { deny: [`Bash(${pattern})`] } }),
      );
    }
    writeBashRulesSettingsJson(offDir, offMarkerFile, false);
    writeBashRulesSettingsJson(onDir, onMarkerFile, true);

    // CodeRabbit follow-up on PR #2374: `resolveEmbeddedAgentSandboxConfig`'s
    // MANAGED layer (`managedSettingsPath` / `managedSettingsDropInDir`)
    // defaults to the REAL host's `/etc/claude-code/managed-settings.json`
    // / `.d/` dir when no override is given, and the managed layer is the
    // HIGHEST-precedence layer -- a real managed `sandbox.enabled` or
    // `permissions` rule on the invoking host could silently override the
    // project-local `.claude/settings.json` fixtures this script plants,
    // making the OFF/ON split flaky and environment-dependent (the same
    // class of gap `check-embedded-agent-sandbox-config-resolution.ts`'s own
    // header warns about: "never assuming the real host's
    // /etc/claude-code/managed-settings.json has any particular content").
    // These two paths are deliberately never created -- `readFileDirectOrNull`
    // treats ENOENT as "no managed layer", so a disposable, guaranteed-absent
    // path is sufficient; no fixture file needs to be written.
    const emptyManagedSettingsPath = path.join(fixtureRoot, 'empty-managed-settings.json');
    const emptyManagedSettingsDropInDir = path.join(fixtureRoot, 'empty-managed-settings.d');

    // Issue #2373 polarity mode: the REAL resolver still runs -- every other
    // field stays genuinely resolved -- but `bashRules` is zeroed out right
    // before the result reaches the worker, simulating "the fix is absent"
    // at the exact field `sdk-engine.ts`'s `PreToolUse` hook reads.
    async function resolveRealOrBypassed(opts: {
      username: string;
      projectPath: string;
    }): Promise<Awaited<ReturnType<typeof resolveEmbeddedAgentSandboxConfig>>> {
      const config = await resolveEmbeddedAgentSandboxConfig({
        ...opts,
        lookupOsUserFn: async () => ({ uid: 0, homeDir: fakeHomeDir }),
        managedSettingsPath: emptyManagedSettingsPath,
        managedSettingsDropInDir: emptyManagedSettingsDropInDir,
      });
      if (!expectUnblocked) return config;
      return { ...config, bashRules: { deny: [], allow: [], ask: [] } };
    }

    // -----------------------------------------------------------------
    // ENV-ISOLATION / FAIL-CLOSED CREDENTIAL CONTRACT (module header item
    // 1-3). Steps 1-2 here; step 3 runs below, once `mcpBaseUrl`/the stub
    // server's real port are known but BEFORE either worker is activated.
    // -----------------------------------------------------------------
    const isolatedClaudeConfigDir = path.join(fixtureRoot, 'claude-config');
    seedIsolatedClaudeConfig(isolatedClaudeConfigDir, [offDir, onDir]);
    assertNoClaudeAuth(isolatedClaudeConfigDir, {});
    process.env.CLAUDE_CONFIG_DIR = isolatedClaudeConfigDir;

    let mcpBaseUrl = '';
    ctx = await createTestContext({
      getMcpBaseUrl: () => mcpBaseUrl,
      resolveSandboxConfigFn: async ({ projectPath, username }) => resolveRealOrBypassed({ username, projectPath }),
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
    // intended OFF/ON split -- a regression guard, not an assumption: if the
    // disposable managed-layer paths were ever wired wrong (or a future
    // change in the resolver's precedence order let a different layer win),
    // this fails LOUDLY here, before either worker is ever activated,
    // rather than surfacing as a confusing downstream assertion failure.
    const resolvedOff = await resolveRealOrBypassed({ username, projectPath: offDir });
    expect(resolvedOff.enabled === false, 'pre-activation: OFF case resolves sandbox.enabled === false', resolvedOff.enabled);
    const resolvedOn = await resolveRealOrBypassed({ username, projectPath: onDir });
    expect(resolvedOn.enabled === true, 'pre-activation: ON case resolves sandbox.enabled === true', resolvedOn.enabled);

    const app = new Hono();
    app.use('*', async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('appContext', ctx!);
      await next();
    });
    app.route('/api', api);
    app.route(
      '',
      createMcpApp({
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

    const OFF_MODEL = `smoke-claude-sdk-off-${process.pid}`;
    const ON_MODEL = `smoke-claude-sdk-on-${process.pid}`;

    const stepsOff: Step[] = [
      { label: 'OFF: bashRules deny blocks a command (sandbox OFF)', command: `touch ${shq(offMarkerFile)}` },
      {
        label: 'OFF-control: bashRules allows a non-matching command (sandbox OFF)',
        command: `touch ${shq(offControlMarkerFile)}`,
      },
    ];
    const FINAL_TEXT_OFF = 'ALL_OFF_BASHRULES_STEPS_EXECUTED';

    const stepsOn: Step[] = [
      { label: 'ON: bashRules deny blocks a command (sandbox ON)', command: `touch ${shq(onMarkerFile)}` },
      {
        label: 'ON-control: bashRules allows a non-matching command (sandbox ON)',
        command: `touch ${shq(onControlMarkerFile)}`,
      },
    ];
    const FINAL_TEXT_ON = 'ALL_ON_BASHRULES_STEPS_EXECUTED';

    const scenariosByModel = new Map<string, Scenario>([
      [OFF_MODEL, { steps: stepsOff, finalText: FINAL_TEXT_OFF }],
      [ON_MODEL, { steps: stepsOn, finalText: FINAL_TEXT_ON }],
    ]);
    stubServer = startStubServer(scenariosByModel);
    const stubBaseUrl = `http://127.0.0.1:${stubServer.port}`;
    console.log(`==> stub Anthropic Messages API listening on ${stubBaseUrl}`);

    // -----------------------------------------------------------------
    // ENV-ISOLATION / FAIL-CLOSED CREDENTIAL CONTRACT, step 3 (module
    // header): set the two stub values, then verify the EXACT production
    // env-composition function sees only what this script intended --
    // BEFORE any worker is activated. A failure throws (harness
    // precondition), never a soft `expect()`.
    // -----------------------------------------------------------------
    process.env.ANTHROPIC_BASE_URL = stubBaseUrl;
    process.env.ANTHROPIC_API_KEY = FAKE_ANTHROPIC_API_KEY;
    const childEnvForCheck = getCleanChildProcessEnv();
    assertFailClosed(
      childEnvForCheck.ANTHROPIC_API_KEY === FAKE_ANTHROPIC_API_KEY,
      'fail-closed: child env ANTHROPIC_API_KEY is the fixed stub sentinel, not a real credential',
      childEnvForCheck.ANTHROPIC_API_KEY,
    );
    assertFailClosed(
      childEnvForCheck.ANTHROPIC_BASE_URL === stubBaseUrl,
      'fail-closed: child env ANTHROPIC_BASE_URL points at this run\'s own local stub, not the real Anthropic API',
      childEnvForCheck.ANTHROPIC_BASE_URL,
    );
    const otherAuthVarsPresent = CLAUDE_AUTH_ENV_VARS.filter(
      (name) =>
        name !== 'ANTHROPIC_API_KEY' &&
        name !== 'ANTHROPIC_BASE_URL' &&
        typeof childEnvForCheck[name] === 'string' &&
        childEnvForCheck[name] !== '',
    );
    assertFailClosed(
      otherAuthVarsPresent.length === 0,
      'fail-closed: no other CLAUDE_AUTH_ENV_VARS entry (OAuth token, AWS/Bedrock/Vertex credentials, etc.) is present in the child env',
      otherAuthVarsPresent,
    );

    async function createBashEnabledClaudeSdkDefinition(name: string, model: string) {
      const created = await ctx!.embeddedAgentManager.createEmbeddedAgent(
        { name, engine: 'claude-sdk', provider: { model } },
        owner.id,
      );
      const updated = await ctx!.embeddedAgentManager.updateEmbeddedAgent(created.id, { enabledTools: ['Bash'] });
      if (!updated) throw new Error(`updateEmbeddedAgent(${created.id}) returned null`);
      return updated;
    }

    const offDefinition = await createBashEnabledClaudeSdkDefinition(`bash-gate-smoke-off-${process.pid}`, OFF_MODEL);
    const onDefinition = await createBashEnabledClaudeSdkDefinition(`bash-gate-smoke-on-${process.pid}`, ON_MODEL);
    console.log(`==> OFF definition ${offDefinition.id}, ON definition ${onDefinition.id} (both engine=claude-sdk)`);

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

    async function runCase(opts: {
      label: string;
      locationPath: string;
      embeddedAgentId: string;
      steps: Step[];
      finalText: string;
      markerFile: string;
      controlMarkerFile: string;
    }): Promise<void> {
      console.log(`\n==> ${opts.label}`);
      const session = await ctx!.sessionManager.createSession(
        { type: 'quick', locationPath: opts.locationPath },
        { createdBy: owner.id },
      );
      const worker = await ctx!.sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: opts.embeddedAgentId,
      });
      if (!worker) throw new Error(`createWorker (${opts.label}) returned null`);

      const activateMarker = (await readEvents(session.id, worker.id)).length;
      await ctx!.sessionManager.activateEmbeddedAgentWorker(session.id, worker.id);
      if (!(await waitForReady(session.id, worker.id, activateMarker))) {
        throw new Error(`${opts.label}: worker never reported ready`);
      }

      const clientData: string[] = [];
      const connectionId = ctx!.sessionManager.attachWorkerCallbacks(session.id, worker.id, {
        onData: (data) => clientData.push(data),
        onExit: () => {},
        onActivityChange: () => {},
      });
      if (connectionId === null) throw new Error(`${opts.label}: attachWorkerCallbacks returned null`);

      const turnMarker = (await readEvents(session.id, worker.id)).length;
      const sendResult = await ctx!.sessionManager.sendEmbeddedAgentUserMessage(
        session.id,
        worker.id,
        `Run the ${opts.label} test, one command at a time, until told to stop.`,
      );
      if (!sendResult.ok) throw new Error(`${opts.label}: sendEmbeddedAgentUserMessage failed: ${JSON.stringify(sendResult)}`);

      const deadline = Date.now() + 60_000;
      let turnEvents: Array<Record<string, unknown> & { type: string }> = [];
      let settled = false;
      while (Date.now() < deadline) {
        turnEvents = (await readEvents(session.id, worker.id)).slice(turnMarker);
        const fatal = turnEvents.find((e) => e.type === 'fatal');
        if (fatal) throw new Error(`${opts.label}: loop emitted fatal: ${JSON.stringify(fatal)}`);
        const turnErr = turnEvents.find((e) => e.type === 'turn-error');
        if (turnErr) throw new Error(`${opts.label}: loop emitted turn-error: ${JSON.stringify(turnErr)}`);
        if (turnEvents.some((e) => e.type === 'state' && e.state === 'idle')) {
          settled = true;
          break;
        }
        await delay(300);
      }
      if (!settled) throw new Error(`${opts.label}: turn did not settle before the deadline`);

      const toolCalls = turnEvents.filter((e) => e.type === 'tool-call');
      const toolResultsByCallId = new Map<string, { ok: boolean; result: string }>();
      for (const e of turnEvents) {
        if (e.type === 'tool-result') {
          toolResultsByCallId.set(e.callId as string, { ok: e.ok as boolean, result: e.result as string });
        }
      }
      expect(
        toolCalls.length === opts.steps.length,
        `${opts.label}: exactly ${opts.steps.length} tool calls were made`,
        `got ${toolCalls.length}`,
      );

      const resultFor = (index: number): { ok: boolean; result: string } => {
        const call = toolCalls[index];
        const result = call ? toolResultsByCallId.get(call.callId as string) : undefined;
        if (!result) throw new Error(`no tool-result for ${opts.label} step ${index} (${opts.steps[index]?.label})`);
        return result;
      };

      {
        const r = resultFor(0);
        if (expectUnblocked) {
          expect(r.ok === true, `${opts.steps[0].label} [--expect-unblocked]`, r.result.slice(0, 300));
          expect(
            fs.existsSync(opts.markerFile),
            `${opts.label} [--expect-unblocked]: the marker file WAS created -- bashRules bypassed, the command ran`,
            fs.existsSync(opts.markerFile),
          );
        } else {
          expect(r.ok === false, opts.steps[0].label, r.result.slice(0, 300));
          // Text attribution, not just r.ok === false: an ON-case failure can
          // also come from the SDK's native OS-level sandbox itself (its
          // unprivileged-user-namespace setup is occasionally flaky --
          // measured once in ~15 runs as `apply-seccomp:
          // unshare(CLONE_NEWUSER): Invalid argument`), which is a DIFFERENT
          // failure from the PreToolUse hook's deny and must not be credited
          // to it. The hook's own `permissionDecisionReason` text (sdk-engine.ts)
          // is the only string that proves THIS mechanism fired.
          expect(
            r.result.includes("Blocked by this agent's Bash permission rule"),
            `${opts.label}: the failure is attributable to the PreToolUse hook's own deny text, not a different failure (e.g. sandbox setup)`,
            r.result.slice(0, 300),
          );
          expect(
            !fs.existsSync(opts.markerFile),
            `${opts.label}: the marker file was never created -- no shell was spawned for the blocked command`,
            fs.existsSync(opts.markerFile),
          );
        }
      }
      {
        const r = resultFor(1);
        expect(r.ok === true, opts.steps[1].label, r.result.slice(0, 300));
        expect(
          fs.existsSync(opts.controlMarkerFile),
          `${opts.label}: the control marker file WAS created -- the non-matching command ran normally`,
          fs.existsSync(opts.controlMarkerFile),
        );
      }
      expect(
        turnEvents.filter((e) => e.type === 'assistant-message').some((e) => (e.text as string).includes(opts.finalText)),
        `${opts.label}: the turn ended with the stub's final scripted text (every step was consumed)`,
      );

      // The report is not awaited by the turn, so wait for the log line first;
      // the absence checks below are read after that point.
      const credentialLines = (): Array<Record<string, unknown>> =>
        serviceLogCalls
          .filter((args) => args[1] === 'Embedded-agent credential source')
          .map((args) => args[0] as Record<string, unknown>)
          .filter((fields) => fields.workerId === worker.id);
      const logDeadline = Date.now() + 30_000;
      while (credentialLines().length === 0 && Date.now() < logDeadline) await delay(200);
      expect(
        credentialLines().length === 1,
        `${opts.label}: the credential-source line was logged exactly once`,
        credentialLines().length,
      );
      expect(
        credentialLines()[0]?.apiKeySource === 'ANTHROPIC_API_KEY',
        `${opts.label}: the line carries what the real CLI reported for the (stub) API key`,
        credentialLines()[0],
      );
      const history = await ctx!.sessionManager.getWorkerOutputHistory(session.id, worker.id);
      expect(
        history !== null && history.data.includes('"assistant-message"') && !history.data.includes('credential-source'),
        `${opts.label}: the worker output file holds the turn and no credential-source line`,
      );
      expect(
        clientData.join('').includes('"assistant-message"') && !clientData.join('').includes('credential-source'),
        `${opts.label}: the attached client received the turn and no credential-source event`,
      );
    }

    await runCase({
      label: 'bashRules deny-rule interaction, sandbox OFF (#2373)',
      locationPath: offDir,
      embeddedAgentId: offDefinition.id,
      steps: stepsOff,
      finalText: FINAL_TEXT_OFF,
      markerFile: offMarkerFile,
      controlMarkerFile: offControlMarkerFile,
    });

    await runCase({
      label: 'bashRules deny-rule interaction, sandbox ON (#2373)',
      locationPath: onDir,
      embeddedAgentId: onDefinition.id,
      steps: stepsOn,
      finalText: FINAL_TEXT_ON,
      markerFile: onMarkerFile,
      controlMarkerFile: onControlMarkerFile,
    });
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
    process.env.PATH = originalPathEnv;
    if (homeEnvWasSet) {
      process.env.HOME = originalHomeEnv;
    } else {
      delete process.env.HOME;
    }
    if (claudeConfigDirEnvWasSet) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDirEnv;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    if (anthropicBaseUrlEnvWasSet) {
      process.env.ANTHROPIC_BASE_URL = originalAnthropicBaseUrlEnv;
    } else {
      delete process.env.ANTHROPIC_BASE_URL;
    }
    if (anthropicApiKeyEnvWasSet) {
      process.env.ANTHROPIC_API_KEY = originalAnthropicApiKeyEnv;
    } else {
      delete process.env.ANTHROPIC_API_KEY;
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
