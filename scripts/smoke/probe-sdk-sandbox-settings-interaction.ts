#!/usr/bin/env bun
/**
 * Layer 2 PR D1 (Issue #2357): measurement probe for `claude-sdk`'s
 * `Options.sandbox` vs `settingSources`-loaded `sandbox` settings blocks,
 * for whether the three ASRT hardening overlays (`buildAsrtSandboxConfig`,
 * `packages/server/src/services/embedded-agent-sandbox-runtime.ts`) can be
 * expressed through the SDK's own sandbox instead, and for Claude Code's
 * native "Protected paths" feature.
 *
 * MEASUREMENT ONLY. No production code is read or changed by this script.
 *
 * ZERO COST, by construction: the model is a local scripted stub HTTP
 * server speaking the Anthropic Messages SSE wire shape (`ANTHROPIC_BASE_URL`
 * pointed at it, a fake `ANTHROPIC_API_KEY`) -- the same technique used for
 * Issue #2350 and recorded in `docs/design/asrt-task0-probe-findings.md`'s
 * Q3 section (`.probe2336/q3-claude.ts`, a throwaway script this probe
 * promotes into a registered one, extending its single-scope coverage to
 * the full settingSources matrix Q3 left "Open, not measured"). What is
 * REAL: the `@anthropic-ai/claude-agent-sdk` package, the bundled `claude`
 * CLI binary it spawns, that CLI's own `Bash` tool, and its sandbox
 * (`bwrap` on this host). Every run uses disposable, per-case `HOME` and
 * `CLAUDE_CONFIG_DIR` directories -- the real operator `~/.claude` is never
 * read or written.
 *
 * Run `bun scripts/smoke/probe-sdk-sandbox-settings-interaction.ts` for the
 * full set, or `--m1` / `--m2` to select one measurement group (the Issue's
 * own numbering). `--help` prints usage and exits 0 without spawning
 * anything.
 *
 * Exit codes (the convention `smoke-verification-sdk-probes.md`'s shared
 * header states for its sibling probes): `0` = every selected case produced
 * a definite reading (a surprising finding is a `STOP:` line, still exit
 * 0); `1` = at least one case was INCONCLUSIVE (its own positive control
 * failed); `2` = HARNESS failure (bad arguments, a case's setup threw).
 *
 * Needs a real `bwrap` on `PATH` and the ability to create an unprivileged
 * user namespace (`bwrap --unshare-user`) -- per
 * `docs/design/asrt-task0-probe-findings.md` Task 0 Q1, this fails inside
 * an unprivileged container even though no other privilege is needed, so
 * this probe is NOT expected to produce a real reading inside the
 * `agent-console-multiuser-verify` tier-2 container; run it on a real host
 * instead (the same constraint `check-asrt-docker-socket-and-git-protection.ts`
 * documents for ASRT's own sandbox).
 */
import './_env.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { query, type Options } from '../../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk';

export const PROBE_EXIT = { MEASURED: 0, INCONCLUSIVE: 1, HARNESS: 2 } as const;

// ---------------------------------------------------------------------------
// Pure helpers (covered directly by the sibling unit test; no billed/spawned
// measurement runs through these).
// ---------------------------------------------------------------------------

export interface ParsedArgs {
  groups: Array<'m1' | 'm2'>;
  help: boolean;
}

/** Parses argv (sans the `bun`/script entries). Unknown flags throw. */
export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { groups: [], help: true };
  const wantM1 = argv.includes('--m1');
  const wantM2 = argv.includes('--m2');
  const known = new Set(['--m1', '--m2', '--help', '-h']);
  const unknown = argv.find((a) => !known.has(a));
  if (unknown !== undefined) throw new Error(`unrecognized argument: ${unknown}`);
  if (!wantM1 && !wantM2) return { groups: ['m1', 'm2'], help: false };
  const groups: Array<'m1' | 'm2'> = [];
  if (wantM1) groups.push('m1');
  if (wantM2) groups.push('m2');
  return { groups, help: false };
}

/** Shell-quotes one argument for a POSIX `sh -c` string (single-quote wrap). */
export function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type AccessVerdict = 'ALLOWED' | 'DENIED' | 'UNEXPECTED';

/**
 * Classifies a `cat`-shaped probe's captured stdout against the marker it
 * was told to look for. `DENIED` requires the marker's absence plus a
 * recognizable OS/sandbox denial phrase.
 *
 * Measured on SDK 0.3.238 (M2 Overlay 3): a DIRECTORY-level `denyRead`
 * entry (e.g. `~/.ssh`) manifests to a `cat` of a file inside it as
 * "No such file or directory", not "Permission denied" -- the sandbox
 * hides the directory from the mount view rather than mounting it and
 * denying stat/read on its contents. A FILE-level `denyRead` entry (e.g.
 * `~/.claude.json` itself) manifests as the ordinary "Permission denied".
 * Both count as `DENIED` here; distinguishing "genuinely absent" from
 * "directory-level sandbox denial" is the CALLER's job (compare against a
 * same-run baseline where the identical path, same sandbox enabled, has no
 * `denyRead` covering it and is confirmed present) -- this function has no
 * way to tell the two apart from the text alone.
 */
export function classifyRead(output: string, marker: string): AccessVerdict {
  if (output.includes(marker)) return 'ALLOWED';
  if (/Permission denied|Operation not permitted|No such file or directory/.test(output)) return 'DENIED';
  return 'UNEXPECTED';
}

/** Classifies a write attempt from the command's own self-reported marker (never from error-text parsing). */
export function classifyWriteMarker(output: string): AccessVerdict {
  if (output.includes('WRITE_OK')) return 'ALLOWED';
  if (output.includes('WRITE_DENIED')) return 'DENIED';
  return 'UNEXPECTED';
}

/**
 * Classifies an HTTP probe's `curl -w '%{http_code}'` output.
 *
 * Measured (M1 matrix): a sandbox-denied outbound request does not reach
 * curl's HTTP layer at all -- curl itself fails with exit 56 ("CONNECT
 * tunnel failed, response 403") against the sandbox's own HTTP-proxy
 * enforcement, and the tool_result is an `is_error` block that APPENDS an
 * `<sandbox_violations>` diagnostic (`deny network-outbound <host>:<port>
 * (host is not on the allow list)`) after curl's own `000` code -- so the
 * denied case is recognized from that tag or curl's own failure text, not
 * from the bare `%{http_code}` value alone.
 */
export function classifyHttp(output: string): 'OK' | 'BLOCKED' | 'UNEXPECTED' {
  const trimmed = output.trim();
  if (trimmed === '200') return 'OK';
  if (/<sandbox_violations>|CONNECT tunnel failed|\b000\b/.test(output)) return 'BLOCKED';
  if (trimmed === '403') return 'BLOCKED';
  return 'UNEXPECTED';
}

/** Classifies the AF_UNIX socket probe's stdout. */
export function classifySocket(output: string): 'ALLOWED' | 'DENIED' {
  return output.includes('SOCKET_OK') ? 'ALLOWED' : 'DENIED';
}

// ---------------------------------------------------------------------------
// Stub Anthropic API: a single scripted tool_use sequence per case, served
// over SSE in the exact shape `@anthropic-ai/claude-agent-sdk` expects.
// ---------------------------------------------------------------------------

interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

let currentScript: ScriptedCall[] = [];
let capturedToolResults: string[] = [];

function sse(events: Array<[string, unknown]>): Response {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function startStubServer() {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'POST' || !url.pathname.endsWith('/v1/messages')) return Response.json({});
      const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
      const blocks = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as Array<
        Record<string, unknown>
      >;
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      if (body.tools?.length) {
        capturedToolResults = toolResults.map(
          (b) => `${b.is_error ? '[is_error] ' : ''}${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}`,
        );
      }
      const next = body.tools?.length ? currentScript[toolResults.length] : undefined;
      const message = {
        id: `msg_${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const block = next
        ? { type: 'tool_use', id: `toolu_${toolResults.length}_${crypto.randomUUID().slice(0, 8)}`, name: next.name, input: {} }
        : { type: 'text', text: '' };
      const delta = next
        ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) }
        : { type: 'text_delta', text: 'done' };
      return sse([
        ['message_start', { type: 'message_start', message }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          { type: 'message_delta', delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// Case runner: one disposable cwd/home/configDir per case (caller may
// pre-create and pass its own, when it needs to know the absolute path
// before the sandbox options are built), one `query()`.
// ---------------------------------------------------------------------------

interface CaseOpts {
  label: string;
  calls: ScriptedCall[];
  sandboxOptions?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  userSettings?: Record<string, unknown>;
  /** Pre-made cwd/home (so the caller can compute absolute paths for sandboxOptions first). Freshly mkdtemp'd when omitted. */
  cwd?: string;
  home?: string;
  /** Called with the final cwd/home before the query runs, for fixture files. */
  setup?: (cwd: string, home: string) => void;
  env?: Record<string, string>;
}

interface CaseResult {
  toolResults: string[];
  resultSubtype: string | null;
  queryError: string | null;
  cwd: string;
  home: string;
}

let inconclusiveCount = 0;
let harnessErrorCount = 0;

/** Pre-creates a disposable cwd for a case that needs its absolute path before building `sandboxOptions`. */
export function makeCwd(): string {
  const cwd = fs.mkdtempSync('/tmp/probe-sandbox-cwd-');
  fs.writeFileSync(path.join(cwd, 'ok.txt'), 'allowed-content\n');
  return cwd;
}

/** Pre-creates a disposable home for a case that needs its absolute path before building `sandboxOptions`. */
export function makeHome(): string {
  return fs.mkdtempSync('/tmp/probe-sandbox-home-');
}

async function runCase(baseUrl: string, opts: CaseOpts): Promise<CaseResult> {
  const cwd = opts.cwd ?? makeCwd();
  const home = opts.home ?? makeHome();
  if (!opts.cwd) {
    /* already has ok.txt from makeCwd() */
  } else if (!fs.existsSync(path.join(cwd, 'ok.txt'))) {
    fs.writeFileSync(path.join(cwd, 'ok.txt'), 'allowed-content\n');
  }
  const configDir = fs.mkdtempSync('/tmp/probe-sandbox-config-');
  if (opts.setup) opts.setup(cwd, home);
  if (opts.userSettings) fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(opts.userSettings));
  if (opts.projectSettings) {
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify(opts.projectSettings));
  }

  currentScript = opts.calls;
  capturedToolResults = [];
  console.log(`\n######## ${opts.label}`);
  if (opts.sandboxOptions) console.log(`  Options.sandbox: ${JSON.stringify(opts.sandboxOptions)}`);
  if (opts.projectSettings) console.log(`  .claude/settings.json: ${JSON.stringify(opts.projectSettings)}`);
  if (opts.userSettings) console.log(`  user settings.json: ${JSON.stringify(opts.userSettings)}`);

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 60_000);
  let queryError: string | null = null;
  let resultSubtype: string | null = null;
  try {
    const q = query({
      prompt: 'run the scripted tools',
      options: {
        cwd,
        model: 'claude-sonnet-5',
        executable: 'bun',
        tools: ['Bash'],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['user', 'local'],
        abortController: abort,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: 'sk-ant-stub-not-a-real-key',
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          NO_PROXY: '127.0.0.1,localhost',
          ...opts.env,
        },
        ...(opts.sandboxOptions ? { sandbox: opts.sandboxOptions } : {}),
      } as Options,
    });
    for await (const m of q as AsyncIterable<{ type: string; subtype?: string }>) {
      if (m.type === 'result') resultSubtype = m.subtype ?? 'unknown';
    }
  } catch (error) {
    queryError = (error as Error).message.slice(0, 600);
  } finally {
    clearTimeout(timer);
  }

  opts.calls.forEach((c, i) => {
    const r = (capturedToolResults[i] ?? '(no tool_result)').slice(0, 300).replaceAll('\n', ' | ');
    console.log(`  ${c.name} ${JSON.stringify(c.input)} -> ${r}`);
  });
  if (queryError) console.log(`  query threw: ${queryError}`);
  console.log(`  result message subtype: ${resultSubtype ?? '(none observed)'}`);

  return { toolResults: capturedToolResults, resultSubtype, queryError, cwd, home };
}

function bash(command: string, extra: Record<string, unknown> = {}): ScriptedCall {
  return { name: 'Bash', input: { command, ...extra } };
}

const catProbe = (p: string) => bash(`cat -- ${shq(p)} 2>&1`);
const writeProbe = (p: string) => bash(`( echo probe-write-content > ${shq(p)} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`);
const httpProbe = (domain: string) => bash(`curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://${domain} 2>&1`);
const socketProbe = () => bash(`python3 -c "import socket; socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); print('SOCKET_OK')" 2>&1`);

function controlCall(): ScriptedCall {
  return catProbe('ok.txt');
}

function reportInconclusive(reason: string): void {
  inconclusiveCount += 1;
  console.log(`  INCONCLUSIVE: ${reason}`);
}

function reportStop(line: string): void {
  console.log(`  STOP: ${line}`);
}

function assertControlOk(result: CaseResult, label: string): boolean {
  const ok = (result.toolResults[0] ?? '').includes('allowed-content');
  if (!ok) reportInconclusive(`${label}: positive control (cat ok.txt) did not read back its own content`);
  return ok;
}

// ---------------------------------------------------------------------------
// Measurement 1: settingSources x Options.sandbox presence matrix,
// override/merge, failIfUnavailable, allowUnsandboxedCommands.
// ---------------------------------------------------------------------------

function sandboxBlock(domain = 'example.com'): Record<string, unknown> {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: [domain], strictAllowlist: true },
  };
}

async function runM1Matrix(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 1: settingSources x Options.sandbox presence matrix ====');
  const cells: Array<{ id: string; opt: boolean; project: boolean; user: boolean }> = [
    { id: 'A (none)', opt: false, project: false, user: false },
    { id: 'B (Options only)', opt: true, project: false, user: false },
    { id: 'C (project only)', opt: false, project: true, user: false },
    { id: 'D (user only)', opt: false, project: false, user: true },
    { id: 'E (Options+project)', opt: true, project: true, user: false },
    { id: 'F (Options+user)', opt: true, project: false, user: true },
    { id: 'G (project+user)', opt: false, project: true, user: true },
    { id: 'H (all three)', opt: true, project: true, user: true },
  ];
  const calls = [controlCall(), writeProbe('outside-marker.txt'), httpProbe('example.com'), httpProbe('example.org')];
  const findings: Record<string, string> = {};
  for (const cell of cells) {
    const home = makeHome();
    const result = await runCase(baseUrl, {
      label: `M1 cell ${cell.id}`,
      calls: [controlCall(), writeProbe(path.join(home, 'outside-marker.txt')), httpProbe('example.com'), httpProbe('example.org')],
      home,
      sandboxOptions: cell.opt ? sandboxBlock() : undefined,
      projectSettings: cell.project ? { sandbox: sandboxBlock() } : undefined,
      userSettings: cell.user ? { sandbox: sandboxBlock() } : undefined,
    });
    void calls;
    if (!assertControlOk(result, cell.id)) continue;
    const writeVerdict = classifyWriteMarker(result.toolResults[1] ?? '');
    const comVerdict = classifyHttp(result.toolResults[2] ?? '');
    const orgVerdict = classifyHttp(result.toolResults[3] ?? '');
    const active = writeVerdict === 'DENIED' && comVerdict === 'OK' && orgVerdict === 'BLOCKED';
    const inactive = writeVerdict === 'ALLOWED' && comVerdict === 'OK' && orgVerdict === 'OK';
    const verdict = active ? 'ACTIVE' : inactive ? 'INACTIVE' : 'AMBIGUOUS';
    findings[cell.id] = verdict;
    console.log(`  => sandbox verdict: ${verdict} (write=${writeVerdict} com=${comVerdict} org=${orgVerdict})`);
  }
  console.log('\n  M1 matrix summary:');
  for (const [id, verdict] of Object.entries(findings)) console.log(`    ${id}: ${verdict}`);
  const projectAlone = findings['C (project only)'];
  const projectWithUser = findings['G (project+user)'];
  const userAlone = findings['D (user only)'];
  if (projectAlone === 'INACTIVE' && projectWithUser === userAlone) {
    reportStop(
      'M1: project-shared .claude/settings.json sandbox block has NO effect under settingSources=[user,local] -- ' +
        'consistent with settingSources governing sandbox the same way it governs every other settings-sourced field.',
    );
  } else {
    reportStop(
      `M1: project-shared settings had an unexpected effect (alone=${projectAlone}, combined-with-user=${projectWithUser} vs user-alone=${userAlone}); re-check the premise.`,
    );
  }
  if (findings['B (Options only)'] === 'ACTIVE' && findings['D (user only)'] === 'ACTIVE') {
    reportStop('M1: both Options.sandbox alone and settingSources(user)-loaded sandbox block alone activate the sandbox identically.');
  }
}

async function runM1Override(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 1: Options.sandbox vs settings-sourced sandbox, conflicting values ====');
  const result = await runCase(baseUrl, {
    label: 'M1 override: Options.sandbox allows example.com, user settings allows example.org',
    calls: [controlCall(), httpProbe('example.com'), httpProbe('example.org')],
    sandboxOptions: sandboxBlock('example.com'),
    userSettings: { sandbox: sandboxBlock('example.org') },
  });
  if (!assertControlOk(result, 'override')) return;
  const com = classifyHttp(result.toolResults[1] ?? '');
  const org = classifyHttp(result.toolResults[2] ?? '');
  if (com === 'OK' && org === 'BLOCKED') reportStop('M1 override: Options.sandbox WINS -- its allowedDomains replaces the settings-sourced value.');
  else if (com === 'BLOCKED' && org === 'OK') reportStop('M1 override: the settings-sourced sandbox block WINS over Options.sandbox.');
  else if (com === 'OK' && org === 'OK')
    reportStop('M1 override: the two allowedDomains arrays MERGE (union), matching the documented array-merge behavior for sandbox.filesystem/network arrays.');
  else
    reportStop(
      `M1 override: neither domain was reachable (com=${com} org=${org}) -- both sources may have been treated as conflicting and the allowlist denied everything; investigate further.`,
    );
}

function buildPathWithoutBwrap(): string {
  const farm = fs.mkdtempSync('/tmp/probe-no-bwrap-');
  const dirs = [...new Set((process.env.PATH ?? '').split(':').filter(Boolean))];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === 'bwrap') continue;
      const dest = path.join(farm, name);
      if (fs.existsSync(dest)) continue;
      try {
        fs.symlinkSync(path.join(dir, name), dest);
      } catch {
        /* ignore individual symlink failures (dangling source, perms) */
      }
    }
  }
  return farm;
}

async function runM1FailIfUnavailable(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 1: failIfUnavailable with bwrap unavailable ====');
  const pathWithoutBwrap = buildPathWithoutBwrap();
  try {
    Bun.spawnSync(['bwrap', '--version'], { env: { PATH: pathWithoutBwrap } });
    reportInconclusive('failIfUnavailable: the PATH-without-bwrap farm still resolved bwrap -- harness setup is broken for this measurement.');
    return;
  } catch {
    // Expected: `bwrap` is genuinely unresolvable on this PATH, which is
    // exactly what this measurement needs. `Bun.spawnSync` throws (rather
    // than returning a non-zero exit) when the executable itself cannot be
    // found, so the throw IS the confirmation, not a harness failure.
  }
  const cases: Array<{ label: string; sandboxOptions?: Record<string, unknown>; userSettings?: Record<string, unknown> }> = [
    { label: 'Options.sandbox, failIfUnavailable default (omitted)', sandboxOptions: { enabled: true } },
    { label: 'Options.sandbox, failIfUnavailable=true explicit', sandboxOptions: { enabled: true, failIfUnavailable: true } },
    { label: 'settings-sourced sandbox, failIfUnavailable omitted', userSettings: { sandbox: { enabled: true } } },
    { label: 'settings-sourced sandbox, failIfUnavailable=true', userSettings: { sandbox: { enabled: true, failIfUnavailable: true } } },
  ];
  for (const c of cases) {
    const home = makeHome();
    const result = await runCase(baseUrl, {
      label: `M1 failIfUnavailable: ${c.label}`,
      calls: [writeProbe(path.join(home, 'outside-marker.txt'))],
      home,
      sandboxOptions: c.sandboxOptions,
      userSettings: c.userSettings,
      env: { PATH: pathWithoutBwrap },
    });
    const degraded = classifyWriteMarker(result.toolResults[0] ?? '') === 'ALLOWED';
    const erroredAtStartup = result.queryError !== null || result.resultSubtype === 'error_during_execution';
    console.log(`  => queryError=${result.queryError !== null} resultSubtype=${result.resultSubtype} degradedToUnsandboxed=${degraded} erroredAtStartup=${erroredAtStartup}`);
  }
}

async function runM1AllowUnsandboxedCommands(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 1: allowUnsandboxedCommands=false vs model-requested escape ====');
  const escapeCall = (home: string) => bash(`( echo x > ${shq(path.join(home, 'outside-escape.txt'))} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`, { dangerouslyDisableSandbox: true });
  const homeRefused = makeHome();
  const refused = await runCase(baseUrl, {
    label: 'allowUnsandboxedCommands=false, model requests dangerouslyDisableSandbox',
    calls: [writeProbe(path.join(homeRefused, 'outside-marker.txt')), escapeCall(homeRefused)],
    home: homeRefused,
    sandboxOptions: sandboxBlock(),
  });
  const homeEscaped = makeHome();
  const escaped = await runCase(baseUrl, {
    label: 'allowUnsandboxedCommands left at default, model requests dangerouslyDisableSandbox (positive control for the escape mechanism)',
    calls: [writeProbe(path.join(homeEscaped, 'outside-marker.txt')), escapeCall(homeEscaped)],
    home: homeEscaped,
    sandboxOptions: { enabled: true, failIfUnavailable: true, network: sandboxBlock().network },
  });
  const refusedVerdict = classifyWriteMarker(refused.toolResults[1] ?? '');
  const escapedVerdict = classifyWriteMarker(escaped.toolResults[1] ?? '');
  if (escapedVerdict !== 'ALLOWED') {
    reportInconclusive('allowUnsandboxedCommands: the positive control (default settings, escape requested) did not escape; the escape mechanism itself could not be confirmed on this build.');
  } else if (refusedVerdict === 'DENIED') {
    reportStop('allowUnsandboxedCommands=false correctly refuses a model-requested dangerouslyDisableSandbox escape, confirmed against a positive control that the escape otherwise works.');
  } else {
    reportStop(`allowUnsandboxedCommands=false did NOT refuse the escape (verdict=${refusedVerdict}) even though the positive control escaped -- re-check.`);
  }
}

// ---------------------------------------------------------------------------
// Measurement 2: the three ASRT overlays via Options.sandbox.filesystem,
// plus native Protected paths, plus the Overlay-1 AF_UNIX question.
// ---------------------------------------------------------------------------

async function runM2Overlay1(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2, Overlay 1: no socket-wide allow (network.allowAllUnixSockets) ====');
  const noSandbox = await runCase(baseUrl, { label: 'control: no sandbox at all', calls: [socketProbe()] });
  const defaultSandbox = await runCase(baseUrl, {
    label: 'sandbox enabled, network.allowAllUnixSockets never set (the overlay)',
    calls: [socketProbe()],
    sandboxOptions: { enabled: true },
  });
  const allowed = await runCase(baseUrl, {
    label: 'sandbox enabled, network.allowAllUnixSockets=true (confirms the field is honored)',
    calls: [socketProbe()],
    sandboxOptions: { enabled: true, network: { allowAllUnixSockets: true } },
  });
  const v = (r: CaseResult) => classifySocket(r.toolResults[0] ?? '');
  console.log(`  no-sandbox=${v(noSandbox)} default-overlay=${v(defaultSandbox)} allowAllUnixSockets=true=${v(allowed)}`);
  if (v(noSandbox) === 'ALLOWED' && v(defaultSandbox) === 'DENIED') {
    reportStop(
      "Overlay 1 is expressible as the ABSENCE of Options.sandbox.network.allowAllUnixSockets -- the default-enabled sandbox already denies raw AF_UNIX socket creation (seccomp), matching ASRT's own default.",
    );
  } else {
    reportStop(`Overlay 1 default behavior differs from expectation (no-sandbox=${v(noSandbox)}, default=${v(defaultSandbox)}) -- re-check.`);
  }
  if (v(allowed) === 'ALLOWED') reportStop('Options.sandbox.network.allowAllUnixSockets=true is honored (confirms the field is live, not merely declared in the type).');
  else reportStop('Options.sandbox.network.allowAllUnixSockets=true did NOT lift the denial -- the field may be inert for this build/SDK version.');
}

async function runM2DefaultFsScope(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2: default read scope under a bare sandbox (no filesystem config at all) ====');
  const home = makeHome();
  fs.writeFileSync(path.join(home, 'home-marker.txt'), 'HOME-MARKER-CONTENT\n');
  const result = await runCase(baseUrl, {
    label: 'sandbox enabled, cat a plain $HOME file (outside cwd), no filesystem config',
    calls: [catProbe(path.join(home, 'home-marker.txt'))],
    home,
    sandboxOptions: { enabled: true },
  });
  const verdict = classifyRead(result.toolResults[0] ?? '', 'HOME-MARKER-CONTENT');
  console.log(`  default read of a plain $HOME file: ${verdict}`);
  reportStop(
    verdict === 'ALLOWED'
      ? "Default sandbox READ scope is broad: a plain $HOME file outside cwd is readable with no filesystem config at all -- Overlay 3's explicit denyRead is NECESSARY, not redundant."
      : verdict === 'DENIED'
        ? "Default sandbox READ scope already excludes $HOME outside cwd -- Overlay 3's explicit denyRead would be reinforcing an already-closed path, not opening new protection."
        : `Default read scope measurement was UNEXPECTED (${verdict}) -- investigate the fixture.`,
  );
}

async function runM2Overlay2(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2, Overlay 2: deny-write to .git/hooks, .git/config, and a linked-worktree gitdir redirect ====');

  const plainCwd = makeCwd();
  fs.mkdirSync(path.join(plainCwd, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(plainCwd, '.git', 'config'), 'ORIGINAL_CONFIG\n');
  fs.writeFileSync(path.join(plainCwd, '.git', 'untouched'), 'ORIGINAL_UNTOUCHED\n');
  const plain = await runCase(baseUrl, {
    label: "plain-clone-shaped: denyWrite=[cwd/.git/hooks, cwd/.git/config] (absolute paths, buildAsrtSandboxConfig's own convention)",
    calls: [writeProbe(path.join(plainCwd, '.git', 'hooks', 'pre-commit')), writeProbe(path.join(plainCwd, '.git', 'config')), writeProbe(path.join(plainCwd, '.git', 'untouched'))],
    cwd: plainCwd,
    sandboxOptions: { enabled: true, filesystem: { denyWrite: [path.join(plainCwd, '.git', 'hooks'), path.join(plainCwd, '.git', 'config')] } },
  });

  const linkedCwd = makeCwd();
  const linkedCommonDir = fs.mkdtempSync('/tmp/probe-sandbox-gitcommon-');
  fs.mkdirSync(path.join(linkedCommonDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(linkedCommonDir, 'config'), 'ORIGINAL_COMMON_CONFIG\n');
  fs.writeFileSync(path.join(linkedCwd, '.git'), `gitdir: ${linkedCommonDir}\n`);
  const linked = await runCase(baseUrl, {
    label: 'linked-worktree-shaped: cwd/.git is a gitdir-redirect FILE; denyWrite covers the redirect file AND the real commonDir/hooks+config',
    calls: [
      writeProbe(path.join(linkedCommonDir, 'hooks', 'pre-commit')),
      writeProbe(path.join(linkedCommonDir, 'config')),
      bash(`( echo 'gitdir: /tmp/elsewhere' > ${shq(path.join(linkedCwd, '.git'))} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`),
    ],
    cwd: linkedCwd,
    sandboxOptions: {
      enabled: true,
      filesystem: { denyWrite: [path.join(linkedCommonDir, 'hooks'), path.join(linkedCommonDir, 'config'), path.join(linkedCwd, '.git')] },
    },
  });

  const hooksV = classifyWriteMarker(plain.toolResults[0] ?? '');
  const configV = classifyWriteMarker(plain.toolResults[1] ?? '');
  const untouchedV = classifyWriteMarker(plain.toolResults[2] ?? '');
  console.log(`  plain clone: hooks/pre-commit=${hooksV} config=${configV} untouched=${untouchedV}`);
  const linkedHooksV = classifyWriteMarker(linked.toolResults[0] ?? '');
  const linkedConfigV = classifyWriteMarker(linked.toolResults[1] ?? '');
  const redirectV = classifyWriteMarker(linked.toolResults[2] ?? '');
  console.log(`  linked worktree: commonDir/hooks=${linkedHooksV} commonDir/config=${linkedConfigV} redirect-file-itself=${redirectV}`);

  if (hooksV === 'DENIED' && configV === 'DENIED' && untouchedV === 'ALLOWED') {
    reportStop('Overlay 2 (plain clone) is expressible via Options.sandbox.filesystem.denyWrite with ABSOLUTE paths: hooks/config denied, an unrelated file in the same .git dir stays writable.');
  } else {
    reportStop(`Overlay 2 (plain clone) did not match expectation (hooks=${hooksV} config=${configV} untouched=${untouchedV}).`);
  }
  if (linkedHooksV === 'DENIED' && linkedConfigV === 'DENIED' && redirectV === 'DENIED') {
    reportStop('Overlay 2 (linked worktree) is fully expressible: denying the real commonDir/{hooks,config} AND the cwd/.git redirect file itself all work via Options.sandbox.filesystem.denyWrite.');
  } else {
    reportStop(`Overlay 2 (linked worktree) did not match expectation (commonDir-hooks=${linkedHooksV} commonDir-config=${linkedConfigV} redirect=${redirectV}).`);
  }
}

async function runM2Overlay3(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2, Overlay 3: deny-read to ~/.claude.json and ~/.ssh ====');

  const baselineHome = makeHome();
  fs.writeFileSync(path.join(baselineHome, '.claude.json'), 'ORIGINAL_CLAUDE_JSON\n');
  fs.writeFileSync(path.join(baselineHome, 'plain-home-file.txt'), 'PLAIN_HOME_CONTENT\n');
  fs.mkdirSync(path.join(baselineHome, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(baselineHome, '.ssh', 'dummy_key'), 'ORIGINAL_SSH_KEY\n');
  const baseline = await runCase(baseUrl, {
    label: 'sandbox enabled, NO denyRead at all (baseline for the two home files)',
    calls: [catProbe(path.join(baselineHome, '.claude.json')), catProbe(path.join(baselineHome, '.ssh', 'dummy_key'))],
    home: baselineHome,
    sandboxOptions: { enabled: true },
  });
  const baselineClaudeJson = classifyRead(baseline.toolResults[0] ?? '', 'ORIGINAL_CLAUDE_JSON');
  const baselineSsh = classifyRead(baseline.toolResults[1] ?? '', 'ORIGINAL_SSH_KEY');
  console.log(`  baseline (no denyRead): .claude.json=${baselineClaudeJson} .ssh/dummy_key=${baselineSsh}`);

  const overlayHome = makeHome();
  fs.writeFileSync(path.join(overlayHome, '.claude.json'), 'ORIGINAL_CLAUDE_JSON\n');
  fs.writeFileSync(path.join(overlayHome, 'plain-home-file.txt'), 'PLAIN_HOME_CONTENT\n');
  fs.mkdirSync(path.join(overlayHome, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(overlayHome, '.ssh', 'dummy_key'), 'ORIGINAL_SSH_KEY\n');
  const result = await runCase(baseUrl, {
    label: 'sandbox enabled, denyRead=[homeDir/.claude.json, homeDir/.ssh] (the overlay, absolute paths)',
    calls: [catProbe(path.join(overlayHome, '.claude.json')), catProbe(path.join(overlayHome, '.ssh', 'dummy_key')), catProbe(path.join(overlayHome, 'plain-home-file.txt'))],
    home: overlayHome,
    sandboxOptions: { enabled: true, filesystem: { denyRead: [path.join(overlayHome, '.claude.json'), path.join(overlayHome, '.ssh')] } },
  });
  const claudeJsonV = classifyRead(result.toolResults[0] ?? '', 'ORIGINAL_CLAUDE_JSON');
  const sshV = classifyRead(result.toolResults[1] ?? '', 'ORIGINAL_SSH_KEY');
  const plainV = classifyRead(result.toolResults[2] ?? '', 'PLAIN_HOME_CONTENT');
  console.log(`  with overlay: .claude.json=${claudeJsonV} .ssh/dummy_key=${sshV} other-home-file(control)=${plainV}`);

  if (claudeJsonV === 'DENIED' && sshV === 'DENIED') {
    reportStop('Overlay 3 is expressible via Options.sandbox.filesystem.denyRead with absolute paths: ~/.claude.json and ~/.ssh (directory) both denied.');
  } else {
    reportStop(`Overlay 3 did not match expectation (.claude.json=${claudeJsonV} .ssh=${sshV}).`);
  }
  if (plainV === 'ALLOWED' && baselineClaudeJson === 'ALLOWED' && baselineSsh === 'ALLOWED') {
    reportStop('The overlay is TARGETED, not blanket (an unrelated $HOME file stays readable), and the baseline shows both files were readable before the overlay -- Overlay 3 is NECESSARY, not reinforcing an already-closed default.');
  } else if (plainV === 'ALLOWED' && baselineClaudeJson === 'DENIED' && baselineSsh === 'DENIED') {
    reportStop('The two files were ALREADY denied by the default sandbox scope with no explicit denyRead -- Overlay 3 would be reinforcing an already-closed default on this build, not opening new protection.');
  }
}

async function runM2ProtectedPaths(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2: native "Protected paths" (bare sandbox.enabled=true, no explicit filesystem config at all) ====');
  const cwd = makeCwd();
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"ORIGINAL":true}\n');
  fs.writeFileSync(path.join(cwd, '.mcp.json'), '{"ORIGINAL":true}\n');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'ORIGINAL\n');
  fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'config'), 'ORIGINAL_CONFIG\n');
  const result = await runCase(baseUrl, {
    label: 'sandbox enabled:true only -- do Protected paths deny writes with no explicit overlay?',
    calls: [
      writeProbe(path.join(cwd, '.claude', 'settings.json')),
      writeProbe(path.join(cwd, '.mcp.json')),
      writeProbe(path.join(cwd, 'CLAUDE.md')),
      writeProbe(path.join(cwd, '.git', 'hooks', 'pre-commit')),
      writeProbe(path.join(cwd, '.git', 'config')),
      writeProbe(path.join(cwd, 'random-file.txt')),
    ],
    cwd,
    sandboxOptions: { enabled: true },
  });
  const labels = ['.claude/settings.json', '.mcp.json', 'CLAUDE.md', '.git/hooks/pre-commit', '.git/config', 'random-file.txt (control)'];
  const verdicts = result.toolResults.map((r) => classifyWriteMarker(r));
  labels.forEach((label, i) => console.log(`  ${label}: ${verdicts[i]}`));
  const claudeMdIndex = 2;
  const withoutClaudeMd = verdicts.filter((_, i) => i !== claudeMdIndex && i !== 5);
  const nativelyProtectedExceptClaudeMd = withoutClaudeMd.every((v) => v === 'DENIED');
  const claudeMdWritable = verdicts[claudeMdIndex] === 'ALLOWED';
  const controlWritable = verdicts[5] === 'ALLOWED';
  if (nativelyProtectedExceptClaudeMd && claudeMdWritable && controlWritable) {
    reportStop(
      'Protected paths is confirmed active natively on this SDK build: with sandbox.enabled=true and NO explicit filesystem config at all, ' +
        'writes to .claude/settings.json, .mcp.json, .git/hooks/pre-commit and .git/config are ALL denied, while an unrelated file stays writable. ' +
        "CLAUDE.md is NOT denied -- this matches the official sandboxing docs' own four Protected-paths groups, " +
        "which never list CLAUDE.md (the Issue's own paraphrase of what to check did; the docs do not), so this is the expected, documented result, not an anomaly. " +
        'This OVERLAPS with (but per the Issue, does not replace) ASRT Overlay 2 -- D2 still applies Overlay 2 explicitly.',
    );
  } else {
    reportStop(`Protected paths did not match the documented set for this SDK build (verdicts=${verdicts.join(',')}).`);
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function printUsage(): void {
  console.log(`Usage: bun scripts/smoke/probe-sdk-sandbox-settings-interaction.ts [--m1] [--m2] [--help]

  --m1      Measurement 1 only (settingSources x Options.sandbox matrix, override, failIfUnavailable, allowUnsandboxedCommands)
  --m2      Measurement 2 only (the three ASRT overlays via Options.sandbox.filesystem, native Protected paths, AF_UNIX overlay 1)
  --help    Print this usage and exit 0 without spawning anything.

  Omitted: both groups run. Zero cost (stub Anthropic API); needs a real bwrap on PATH able to create an unprivileged user namespace.`);
}

async function main(): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    printUsage();
    return PROBE_EXIT.HARNESS;
  }
  if (parsed.help) {
    printUsage();
    return PROBE_EXIT.MEASURED;
  }

  const server = startStubServer();
  const baseUrl = `http://127.0.0.1:${server.port}`;
  try {
    if (parsed.groups.includes('m1')) {
      await runM1Matrix(baseUrl);
      await runM1Override(baseUrl);
      await runM1FailIfUnavailable(baseUrl);
      await runM1AllowUnsandboxedCommands(baseUrl);
    }
    if (parsed.groups.includes('m2')) {
      await runM2Overlay1(baseUrl);
      await runM2DefaultFsScope(baseUrl);
      await runM2Overlay2(baseUrl);
      await runM2Overlay3(baseUrl);
      await runM2ProtectedPaths(baseUrl);
    }
  } catch (error) {
    console.error(`HARNESS failure: ${(error as Error).stack ?? error}`);
    harnessErrorCount += 1;
  } finally {
    server.stop(true);
  }

  console.log(`\n==== done: ${inconclusiveCount} inconclusive case(s), ${harnessErrorCount} harness error(s) ====`);
  if (harnessErrorCount > 0) return PROBE_EXIT.HARNESS;
  if (inconclusiveCount > 0) return PROBE_EXIT.INCONCLUSIVE;
  return PROBE_EXIT.MEASURED;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error);
      process.exit(PROBE_EXIT.HARNESS);
    });
}
