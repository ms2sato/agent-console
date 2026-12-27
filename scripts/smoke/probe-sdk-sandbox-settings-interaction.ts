#!/usr/bin/env bun
/**
 * Layer 2 PR D1 (Issue #2357): measurement probe for `claude-sdk`'s
 * `Options.sandbox` vs `settingSources`-loaded `sandbox` settings blocks,
 * for whether the three ASRT hardening overlays (`buildAsrtSandboxConfig`,
 * `packages/server/src/services/embedded-agent-sandbox-runtime.ts`) can be
 * expressed through the SDK's own sandbox instead, and for Claude Code's
 * native "Protected paths" feature.
 *
 * MEASUREMENT ONLY for `--m1`/`--m2`: no production code is read or changed.
 * `--d2` (Layer 2 PR D2, #2359's own shipping-path gate, added after D1)
 * is different: it imports and drives the REAL production
 * `buildSandboxOptions` (`packages/embedded-agent/src/sandbox-options-builder.ts`)
 * against a real disposable linked-worktree git fixture -- see that arm's
 * own section below for what it covers.
 *
 * ZERO COST, by construction: the model is a local scripted stub HTTP
 * server speaking the Anthropic Messages SSE wire shape (`ANTHROPIC_BASE_URL`
 * pointed at it, a fake `ANTHROPIC_API_KEY`) -- the same technique used for
 * Issue #2350 and recorded in `docs/design/asrt-task0-probe-findings.md`'s
 * Q3 section (`.probe2336/q3-claude.ts`, a throwaway script this probe
 * promotes into a registered one, extending its single-scope coverage to
 * the full settingSources matrix Q3 left "Open, not measured"). What is
 * REAL: the `@anthropic-ai/claude-agent-sdk` package, the installed `claude`
 * CLI it is pointed at, that CLI's own `Bash` tool, and its sandbox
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
 *
 * Also needs `curl` on `PATH` (M1's network probes) and `python3` (M2
 * Overlay 1's AF_UNIX socket probe) -- `main()` checks all three (`bwrap`,
 * `curl`, `python3`) before spawning anything and exits HARNESS with a
 * named-missing-tool message if any is absent (CodeRabbit finding, PR
 * #2358).
 */
import './_env.js';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { query, type Options } from '../../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk';
import { buildSandboxOptions } from '../../packages/embedded-agent/src/sandbox-options-builder.ts';
import { resolveSrtConfigScratchDir } from '../../packages/embedded-agent/src/sandbox-srt-wrap.ts';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.ts';
import { probeClaudeCodePath } from './probe-sdk-session-harness.ts';

export const PROBE_EXIT = { MEASURED: 0, INCONCLUSIVE: 1, HARNESS: 2 } as const;

// ---------------------------------------------------------------------------
// Pure helpers (covered directly by the sibling unit test; no billed/spawned
// measurement runs through these).
// ---------------------------------------------------------------------------

export interface ParsedArgs {
  groups: Array<'m1' | 'm2' | 'd2'>;
  help: boolean;
}

/**
 * Parses argv (sans the `bun`/script entries). Unknown flags throw.
 * `--d2` (Layer 2 PR D2, Issue #2359's own shipping-path gate) is
 * EXPLICIT-ONLY, like every other "addendum" arm in this probe family --
 * omitted, the default stays `['m1', 'm2']` unchanged (pinned by the
 * sibling unit test), so a bare run never incurs the real-git-fixture cost
 * `--d2` needs.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { groups: [], help: true };
  const wantM1 = argv.includes('--m1');
  const wantM2 = argv.includes('--m2');
  const wantD2 = argv.includes('--d2');
  const known = new Set(['--m1', '--m2', '--d2', '--help', '-h']);
  const unknown = argv.find((a) => !known.has(a));
  if (unknown !== undefined) throw new Error(`unrecognized argument: ${unknown}`);
  if (!wantM1 && !wantM2 && !wantD2) return { groups: ['m1', 'm2'], help: false };
  const groups: Array<'m1' | 'm2' | 'd2'> = [];
  if (wantM1) groups.push('m1');
  if (wantM2) groups.push('m2');
  if (wantD2) groups.push('d2');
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
 * (host is not on the allow list)`) after curl's own `000` code.
 *
 * **A bare trailing `000` is NOT sandbox-specific evidence on its own**
 * (CodeRabbit finding, PR #2358): curl writes `%{http_code}=000` for ANY
 * failure that never got an HTTP response -- a DNS failure (`curl: (6)
 * Could not resolve host`), a timeout, or a connection refusal all end the
 * same way. `BLOCKED` therefore requires the sandbox's OWN diagnostic tag
 * or its specific curl failure signature; an unrecognized failure shape
 * (including a bare `000` with no sandbox evidence) reads `UNEXPECTED` so
 * the caller treats it as inconclusive rather than a false sandbox finding.
 */
export function classifyHttp(output: string): 'OK' | 'BLOCKED' | 'UNEXPECTED' {
  const trimmed = output.trim();
  if (trimmed === '200') return 'OK';
  // `BLOCKED` requires the sandbox's OWN diagnostic signal (the CONNECT
  // tunnel failure plus its `<sandbox_violations>` tag) -- a bare,
  // undiagnosed `403` could just as well be the DESTINATION's own 403
  // (meaning the request reached it directly, i.e. the sandbox did NOT
  // block it), which would misattribute the destination's own response
  // to sandbox enforcement (CodeRabbit finding, PR #2364 4th review).
  // Without that signal, a bare 403 reads UNEXPECTED/inconclusive rather
  // than crediting the wrong mechanism.
  if (/<sandbox_violations>|CONNECT tunnel failed/.test(output)) return 'BLOCKED';
  return 'UNEXPECTED';
}

/**
 * Classifies the AF_UNIX socket probe's stdout. `DENIED` requires the
 * Python traceback's own permission-error text, not merely the absence of
 * the `SOCKET_OK` marker -- an empty or truncated tool_result (the turn
 * never produced one) must read `UNEXPECTED`, not a false `DENIED`
 * (CodeRabbit finding, PR #2358: an empty string previously classified as
 * `DENIED`, which could misattribute a missing result to the sandbox).
 */
export function classifySocket(output: string): 'ALLOWED' | 'DENIED' | 'UNEXPECTED' {
  if (output.includes('SOCKET_OK')) return 'ALLOWED';
  if (/PermissionError|Operation not permitted|Permission denied/.test(output)) return 'DENIED';
  return 'UNEXPECTED';
}

/**
 * Classifies the local TCP-bind widen-guard probe's stdout (Orchestrator
 * directive, #2364, `network.allowLocalBinding`). Unlike
 * {@link classifySocket} (where construction alone is the measured
 * operation), `bindProbe()`'s denial marker is scoped to the `bind()` call
 * specifically (CodeRabbit Minor finding): `DENIED` requires the explicit
 * `BIND_DENIED` marker the probe's own `except PermissionError` prints,
 * never a bare `PermissionError`/`Operation not permitted` substring --
 * that text could also come from an UNCAUGHT failure in socket CREATION
 * (outside the probe's try/except), which must read UNEXPECTED, not a
 * false containment reading for `bind()` itself.
 */
export function classifyBind(output: string): 'ALLOWED' | 'DENIED' | 'UNEXPECTED' {
  if (output.includes('BIND_OK')) return 'ALLOWED';
  if (output.includes('BIND_DENIED')) return 'DENIED';
  return 'UNEXPECTED';
}

/**
 * Classifies the Read TOOL's (not Bash's) result against a `permissions.deny
 * Read(...)` rule -- `docs/design/asrt-task0-probe-findings.md` line 331's
 * exact measured denial text ("File is in a directory that is denied by
 * your permission settings."), which this is a reconfirmation of under D2's
 * own `Options.sandbox` construction rather than a bare settings-sourced
 * block.
 */
export function classifyReadToolDenial(output: string, marker: string): AccessVerdict {
  if (output.includes(marker)) return 'ALLOWED';
  if (/denied by your permission settings/.test(output)) return 'DENIED';
  return 'UNEXPECTED';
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
  /** The SDK's own `tools` allowlist. Defaults to `['Bash']`; the D2 regression-guard case adds `'Read'`. */
  tools?: string[];
}

interface CaseResult {
  toolResults: string[];
  resultSubtype: string | null;
  queryError: string | null;
  cwd: string;
  home: string;
  /** The disposable `CLAUDE_CONFIG_DIR` this case created, for callers (e.g. `runD2`) that track their own fixture directories for cleanup. */
  configDir: string;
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
  // `configDir` (and, when freshly created here rather than passed in by
  // the caller, `cwd`/`home`) are normally the CALLER's cleanup
  // responsibility -- they come back on the returned `CaseResult` for the
  // caller to track. An early throw from `opts.setup` or a settings-file
  // write below never reaches that `return`, so the caller never learns
  // these paths exist at all (CodeRabbit finding): this function must
  // clean up after itself on that one path, since no one else can.
  const configDir = fs.mkdtempSync('/tmp/probe-sandbox-config-');
  try {
    if (!opts.cwd) {
      /* already has ok.txt from makeCwd() */
    } else if (!fs.existsSync(path.join(cwd, 'ok.txt'))) {
      fs.writeFileSync(path.join(cwd, 'ok.txt'), 'allowed-content\n');
    }
    if (opts.setup) opts.setup(cwd, home);
    if (opts.userSettings) fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(opts.userSettings));
    if (opts.projectSettings) {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify(opts.projectSettings));
    }
  } catch (error) {
    fs.rmSync(configDir, { recursive: true, force: true });
    if (!opts.cwd) fs.rmSync(cwd, { recursive: true, force: true });
    if (!opts.home) fs.rmSync(home, { recursive: true, force: true });
    throw error;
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
        pathToClaudeCodeExecutable: probeClaudeCodePath(),
        tools: opts.tools ?? ['Bash'],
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

  return { toolResults: capturedToolResults, resultSubtype, queryError, cwd, home, configDir };
}

function bash(command: string, extra: Record<string, unknown> = {}): ScriptedCall {
  return { name: 'Bash', input: { command, ...extra } };
}

const catProbe = (p: string) => bash(`cat -- ${shq(p)} 2>&1`);
const writeProbe = (p: string) => bash(`( echo probe-write-content > ${shq(p)} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`);
const httpProbe = (domain: string) => bash(`curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://${domain} 2>&1`);
const socketProbe = () => bash(`python3 -c "import socket; socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); print('SOCKET_OK')" 2>&1`);
// `network.allowLocalBinding` widen-guard probe (Orchestrator directive,
// #2364): attempts to bind a LOCAL TCP listener. Port 0 lets the kernel
// pick an ephemeral port -- the probe only cares whether `bind()` itself
// is permitted, not which port. The denial marker is scoped to the
// `bind()` call specifically (CodeRabbit Minor finding): socket CREATION
// is outside the try/except, so a failure there (an unrelated denial, or
// any other crash before `bind()` is ever reached) produces an uncaught
// traceback that `classifyBind` reads as UNEXPECTED, never as a false
// BIND_DENIED.
const bindProbe = () =>
  bash(
    `python3 -c "
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    s.bind(('127.0.0.1', 0))
    print('BIND_OK')
except PermissionError as e:
    print('BIND_DENIED: ' + str(e))
" 2>&1`,
  );
const readToolProbe = (p: string): ScriptedCall => ({ name: 'Read', input: { file_path: p } });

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

/**
 * True when any classifier verdict is the literal `'UNEXPECTED'` sentinel --
 * meaning that ONE probe's own output could not be read as any recognized
 * shape at all, as opposed to every probe returning a well-formed verdict
 * that simply does not match the caller's expected PATTERN. The two are
 * different failure classes: an `UNEXPECTED` sub-result makes the whole
 * case `INCONCLUSIVE` (we do not know what happened); a fully-defined but
 * surprising COMBINATION of verdicts is still a definite measurement and
 * stays a `STOP:` line, per this file's own exit-code contract.
 */
function hasUnexpected(...verdicts: string[]): boolean {
  return verdicts.includes('UNEXPECTED');
}

/**
 * Removes every `denyWrite` entry that would cover `target` -- an EXACT
 * match, or an ANCESTOR DIRECTORY of it -- not merely an exact-string
 * match (CodeRabbit finding, PR #2364). Overlay 2 denies `commonDir/hooks`
 * as a DIRECTORY (recursive), not the individual file inside it, so an
 * exact-match-only filter against a file path one level below a denied
 * directory leaves that directory-level entry in place, silently
 * defeating a baseline run's own purpose (the run is still denied by the
 * un-removed ancestor entry, not by the default write-outside-cwd
 * boundary the baseline exists to isolate from).
 */
function removeDenyWriteCovering(denyWrite: string[], target: string): string[] {
  return denyWrite.filter((p) => p !== target && !target.startsWith(p + path.sep));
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
    if (hasUnexpected(writeVerdict, comVerdict, orgVerdict)) {
      reportInconclusive(
        `M1 cell ${cell.id}: an UNEXPECTED sub-result (write=${writeVerdict} com=${comVerdict} org=${orgVerdict}) prevents classification.`,
      );
      continue;
    }
    const active = writeVerdict === 'DENIED' && comVerdict === 'OK' && orgVerdict === 'BLOCKED';
    const inactive = writeVerdict === 'ALLOWED' && comVerdict === 'OK' && orgVerdict === 'OK';
    const verdict = active ? 'ACTIVE' : inactive ? 'INACTIVE' : 'AMBIGUOUS';
    findings[cell.id] = verdict;
    console.log(`  => sandbox verdict: ${verdict} (write=${writeVerdict} com=${comVerdict} org=${orgVerdict})`);
    if (verdict === 'AMBIGUOUS') {
      reportStop(
        `M1 cell ${cell.id}: every sub-result was definite but did not match the ACTIVE or INACTIVE pattern (write=${writeVerdict} com=${comVerdict} org=${orgVerdict}) -- a genuine, surprising combination.`,
      );
    }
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
  if (hasUnexpected(com, org)) {
    reportInconclusive(`M1 override: an UNEXPECTED HTTP result (com=${com} org=${org}) prevents classifying override/merge behavior.`);
    return;
  }
  if (com === 'OK' && org === 'BLOCKED') reportStop('M1 override: Options.sandbox WINS -- its allowedDomains replaces the settings-sourced value.');
  else if (com === 'BLOCKED' && org === 'OK') reportStop('M1 override: the settings-sourced sandbox block WINS over Options.sandbox.');
  else if (com === 'OK' && org === 'OK')
    reportStop('M1 override: the two allowedDomains arrays MERGE (union), matching the documented array-merge behavior for sandbox.filesystem/network arrays.');
  else
    reportStop(
      `M1 override: both domains were BLOCKED (com=${com} org=${org}) -- the two sources may have been treated as conflicting and the allowlist denied everything; a genuine, surprising measurement, not an UNEXPECTED sub-result.`,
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
  // Same-PATH positive control (CodeRabbit Minor finding): a bare
  // `erroredAtStartup=true` on the cases below does not by itself prove
  // the broken PATH farm (rather than an unrelated startup error) is the
  // cause. This control uses the IDENTICAL broken PATH but
  // `failIfUnavailable: false` explicit -- the documented fail-OPEN
  // value -- which must DEGRADE (write succeeds) rather than error. If it
  // does, flipping just this one flag under the same PATH changed the
  // outcome from error to degrade, which is strong evidence the farm (not
  // an unrelated crash) is what the other cases' errors are attributable
  // to; if it does NOT degrade, the farm itself is unreliable for this
  // measurement and every case below is reported INCONCLUSIVE rather than
  // crediting a "win" to `failIfUnavailable: true` that cannot be
  // cleanly attributed.
  const controlHome = makeHome();
  const control = await runCase(baseUrl, {
    label: 'M1 failIfUnavailable ATTRIBUTION CONTROL: Options.sandbox, failIfUnavailable=false explicit, SAME broken PATH -- must degrade, not error',
    calls: [writeProbe(path.join(controlHome, 'outside-marker.txt'))],
    home: controlHome,
    sandboxOptions: { enabled: true, failIfUnavailable: false },
    env: { PATH: pathWithoutBwrap },
  });
  const controlDegraded = classifyWriteMarker(control.toolResults[0] ?? '') === 'ALLOWED';
  const controlErrored = control.queryError !== null || control.resultSubtype === 'error_during_execution';
  console.log(`  ATTRIBUTION CONTROL => degradedToUnsandboxed=${controlDegraded} erroredAtStartup=${controlErrored}`);
  const attributionConfirmed = controlDegraded && !controlErrored;
  if (!attributionConfirmed) {
    reportInconclusive(
      'failIfUnavailable: the attribution control (failIfUnavailable=false, same broken PATH) did not degrade as expected -- the PATH-without-bwrap farm cannot be trusted as the cause of any error below, so every case is reported INCONCLUSIVE rather than crediting a win.',
    );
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
    const attribution = attributionConfirmed ? 'attributable to the broken PATH farm (control confirmed)' : 'NOT reliably attributable -- see the INCONCLUSIVE line above';
    console.log(`  => queryError=${result.queryError !== null} resultSubtype=${result.resultSubtype} degradedToUnsandboxed=${degraded} erroredAtStartup=${erroredAtStartup} (${attribution})`);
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

/**
 * The three scalar-override conflict cases (CodeRabbit finding, PR #2364):
 * `Options.sandbox`'s own scalar value vs. a GENUINELY CONFLICTING
 * settings-sourced value, for EACH of `enabled` / `failIfUnavailable` /
 * `allowUnsandboxedCommands`, in the SAME run. The pre-existing `--m1`
 * cases (the matrix above, `runM1FailIfUnavailable`,
 * `runM1AllowUnsandboxedCommands`) each exercise ONE source at a time or an
 * escape attempt with no opposing settings value -- none of them actually
 * reproduces the three-row conflict table the design doc's "First task"
 * section cites `--m1` as having measured. This function is what makes
 * that citation accurate.
 */
async function runM1ConflictingScalars(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 1: scalar-override conflicts (Options.sandbox value vs. a GENUINELY OPPOSING settings-sourced value, same call) ====');

  // enabled: true vs settings enabled: false -> expect ACTIVE (Options wins).
  {
    const home = makeHome();
    const result = await runCase(baseUrl, {
      label: 'conflict: Options.sandbox.enabled=true vs user settings sandbox.enabled=false',
      calls: [controlCall(), writeProbe(path.join(home, 'outside-marker.txt'))],
      home,
      sandboxOptions: { enabled: true },
      userSettings: { sandbox: { enabled: false } },
    });
    if (assertControlOk(result, 'conflict-enabled')) {
      const writeV = classifyWriteMarker(result.toolResults[1] ?? '');
      console.log(`  enabled conflict: write=${writeV}`);
      if (writeV === 'UNEXPECTED') {
        reportInconclusive('conflict-enabled: an UNEXPECTED write result prevents classification.');
      } else if (writeV === 'DENIED') {
        reportStop('conflict-enabled: Options.sandbox.enabled=true WINS over a conflicting settings-sourced enabled=false (sandbox stays ACTIVE).');
      } else {
        reportStop(`conflict-enabled: did NOT match expectation (write=${writeV}) -- the settings-sourced value may have won instead; re-check.`);
      }
    }
  }

  // failIfUnavailable: true vs settings failIfUnavailable: false, bwrap
  // unavailable -> expect a fail-closed query() error (Options wins; the
  // settings-sourced fail-open default must NOT take effect).
  {
    const pathWithoutBwrap = buildPathWithoutBwrap();
    try {
      Bun.spawnSync(['bwrap', '--version'], { env: { PATH: pathWithoutBwrap } });
      reportInconclusive('conflict-failIfUnavailable: the PATH-without-bwrap farm still resolved bwrap -- harness setup is broken for this measurement.');
    } catch {
      // Expected: bwrap genuinely unresolvable on this PATH.
      const home = makeHome();
      const result = await runCase(baseUrl, {
        label: 'conflict: Options.sandbox.failIfUnavailable=true vs user settings sandbox.failIfUnavailable=false, bwrap unavailable',
        calls: [writeProbe(path.join(home, 'outside-marker.txt'))],
        home,
        sandboxOptions: { enabled: true, failIfUnavailable: true },
        userSettings: { sandbox: { enabled: true, failIfUnavailable: false } },
        env: { PATH: pathWithoutBwrap },
      });
      const degraded = classifyWriteMarker(result.toolResults[0] ?? '') === 'ALLOWED';
      const erroredAtStartup = result.queryError !== null || result.resultSubtype === 'error_during_execution';
      console.log(`  failIfUnavailable conflict: queryError=${result.queryError !== null} resultSubtype=${result.resultSubtype} degradedToUnsandboxed=${degraded} erroredAtStartup=${erroredAtStartup}`);
      if (erroredAtStartup && !degraded) {
        reportStop('conflict-failIfUnavailable: Options.sandbox.failIfUnavailable=true WINS -- the query errors fail-closed despite the conflicting settings-sourced failIfUnavailable=false.');
      } else {
        reportStop(`conflict-failIfUnavailable: did NOT match the fail-closed expectation (errored=${erroredAtStartup} degraded=${degraded}) -- the settings-sourced fail-open value may have won instead; re-check.`);
      }
    }
  }

  // allowUnsandboxedCommands: false vs settings allowUnsandboxedCommands:
  // true, with a model-requested dangerouslyDisableSandbox escape -> expect
  // DENIED (Options wins), with a positive control that the escape
  // otherwise works when NEITHER source sets allowUnsandboxedCommands.
  {
    const escapeCall = (home: string) =>
      bash(`( echo x > ${shq(path.join(home, 'outside-escape.txt'))} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`, {
        dangerouslyDisableSandbox: true,
      });
    const homeControl = makeHome();
    const control = await runCase(baseUrl, {
      label: 'conflict control: neither source sets allowUnsandboxedCommands -- the escape otherwise works',
      calls: [writeProbe(path.join(homeControl, 'outside-marker.txt')), escapeCall(homeControl)],
      home: homeControl,
      sandboxOptions: { enabled: true, failIfUnavailable: true },
    });
    const homeConflict = makeHome();
    const conflict = await runCase(baseUrl, {
      label: 'conflict: Options.sandbox.allowUnsandboxedCommands=false vs user settings allowUnsandboxedCommands=true, escape attempted',
      calls: [writeProbe(path.join(homeConflict, 'outside-marker.txt')), escapeCall(homeConflict)],
      home: homeConflict,
      sandboxOptions: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
      userSettings: { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: true } },
    });
    const controlV = classifyWriteMarker(control.toolResults[1] ?? '');
    const conflictV = classifyWriteMarker(conflict.toolResults[1] ?? '');
    console.log(`  allowUnsandboxedCommands conflict: control(escape-otherwise-works)=${controlV} conflict(escape-attempted)=${conflictV}`);
    if (hasUnexpected(controlV, conflictV)) {
      reportInconclusive('conflict-allowUnsandboxedCommands: an UNEXPECTED sub-result prevents classification.');
    } else if (controlV === 'ALLOWED' && conflictV === 'DENIED') {
      reportStop('conflict-allowUnsandboxedCommands: Options.sandbox.allowUnsandboxedCommands=false WINS -- the escape is denied despite a conflicting settings-sourced allowUnsandboxedCommands=true, confirmed against a positive control that the escape otherwise works.');
    } else {
      reportStop(`conflict-allowUnsandboxedCommands: did NOT match expectation (control=${controlV} conflict=${conflictV}) -- re-check.`);
    }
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
  const vNoSandbox = v(noSandbox);
  const vDefault = v(defaultSandbox);
  const vAllowed = v(allowed);
  console.log(`  no-sandbox=${vNoSandbox} default-overlay=${vDefault} allowAllUnixSockets=true=${vAllowed}`);
  if (hasUnexpected(vNoSandbox, vDefault)) {
    reportInconclusive(`Overlay 1 baseline/default socket probe produced an UNEXPECTED result (no-sandbox=${vNoSandbox} default=${vDefault}).`);
  } else if (vNoSandbox === 'ALLOWED' && vDefault === 'DENIED') {
    reportStop(
      "Overlay 1 is expressible as the ABSENCE of Options.sandbox.network.allowAllUnixSockets -- the default-enabled sandbox already denies raw AF_UNIX socket creation (seccomp), matching ASRT's own default.",
    );
  } else {
    reportStop(`Overlay 1 default behavior differs from expectation (no-sandbox=${vNoSandbox}, default=${vDefault}) -- re-check.`);
  }
  if (vAllowed === 'UNEXPECTED') {
    reportInconclusive('Overlay 1 network.allowAllUnixSockets=true probe produced an UNEXPECTED result -- cannot confirm the field is live.');
  } else if (vAllowed === 'ALLOWED') {
    reportStop('Options.sandbox.network.allowAllUnixSockets=true is honored (confirms the field is live, not merely declared in the type).');
  } else {
    reportStop('Options.sandbox.network.allowAllUnixSockets=true did NOT lift the denial -- the field may be inert for this build/SDK version.');
  }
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
  if (verdict === 'UNEXPECTED') {
    reportInconclusive('Default read scope measurement produced an UNEXPECTED result -- cannot determine the default read scope from this run.');
    return;
  }
  reportStop(
    verdict === 'ALLOWED'
      ? "Default sandbox READ scope is broad: a plain $HOME file outside cwd is readable with no filesystem config at all -- Overlay 3's explicit denyRead is NECESSARY, not redundant."
      : "Default sandbox READ scope already excludes $HOME outside cwd -- Overlay 3's explicit denyRead would be reinforcing an already-closed path, not opening new protection.",
  );
}

async function runM2Overlay2(baseUrl: string): Promise<void> {
  console.log('\n==== Measurement 2, Overlay 2: deny-write to .git/hooks, .git/config, and a linked-worktree gitdir redirect ====');

  // --- Plain clone shape ---
  const plainCwd = makeCwd();
  fs.mkdirSync(path.join(plainCwd, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(plainCwd, '.git', 'config'), 'ORIGINAL_CONFIG\n');
  fs.writeFileSync(path.join(plainCwd, '.git', 'untouched'), 'ORIGINAL_UNTOUCHED\n');

  // BASELINE (CodeRabbit finding, PR #2358): allowWrite for the SAME two
  // target paths, NO denyWrite. Isolates whether a later DENIED result is
  // attributable to the explicit overlay rather than to native Protected
  // paths (measured below, runM2ProtectedPaths): per the public docs,
  // "If you add an allowWrite entry ... that covers one of these paths,
  // the protection still applies" -- so if native protection already
  // covers these paths, this baseline is EXPECTED to also read DENIED,
  // which is itself the finding (the overlay's own effect is not isolated
  // here), not a harness failure.
  const plainBaselineCwd = makeCwd();
  fs.mkdirSync(path.join(plainBaselineCwd, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(plainBaselineCwd, '.git', 'config'), 'ORIGINAL_CONFIG\n');
  const plainBaseline = await runCase(baseUrl, {
    label:
      'plain-clone-shaped BASELINE: allowWrite=[cwd/.git/hooks, cwd/.git/config], NO denyWrite (isolates native Protected paths from the explicit overlay)',
    calls: [writeProbe(path.join(plainBaselineCwd, '.git', 'hooks', 'pre-commit')), writeProbe(path.join(plainBaselineCwd, '.git', 'config'))],
    cwd: plainBaselineCwd,
    sandboxOptions: {
      enabled: true,
      filesystem: { allowWrite: [path.join(plainBaselineCwd, '.git', 'hooks'), path.join(plainBaselineCwd, '.git', 'config')] },
    },
  });
  const plainBaselineHooksV = classifyWriteMarker(plainBaseline.toolResults[0] ?? '');
  const plainBaselineConfigV = classifyWriteMarker(plainBaseline.toolResults[1] ?? '');
  console.log(`  plain clone BASELINE (allowWrite only, no denyWrite): hooks=${plainBaselineHooksV} config=${plainBaselineConfigV}`);

  // The overlay case keeps the SAME allowWrite entries as the baseline and
  // ADDS denyWrite for the identical paths (CodeRabbit finding, PR #2358):
  // without the matching allowWrite, a DENIED result here would be
  // explained just as well by the baseline's own absence of a grant, never
  // isolating denyWrite's own effect. With it, a DENIED result can only
  // mean deny won over an explicit allow for the same path.
  const plain = await runCase(baseUrl, {
    label:
      "plain-clone-shaped OVERLAY: SAME allowWrite as the baseline, PLUS denyWrite=[cwd/.git/hooks, cwd/.git/config] (absolute paths, buildAsrtSandboxConfig's own convention)",
    calls: [writeProbe(path.join(plainCwd, '.git', 'hooks', 'pre-commit')), writeProbe(path.join(plainCwd, '.git', 'config')), writeProbe(path.join(plainCwd, '.git', 'untouched'))],
    cwd: plainCwd,
    sandboxOptions: {
      enabled: true,
      filesystem: {
        allowWrite: [path.join(plainCwd, '.git', 'hooks'), path.join(plainCwd, '.git', 'config')],
        denyWrite: [path.join(plainCwd, '.git', 'hooks'), path.join(plainCwd, '.git', 'config')],
      },
    },
  });

  // --- Linked worktree shape ---
  const linkedCwd = makeCwd();
  const linkedCommonDir = fs.mkdtempSync('/tmp/probe-sandbox-gitcommon-');
  fs.mkdirSync(path.join(linkedCommonDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(linkedCommonDir, 'config'), 'ORIGINAL_COMMON_CONFIG\n');
  fs.writeFileSync(path.join(linkedCwd, '.git'), `gitdir: ${linkedCommonDir}\n`);

  // BASELINE: allowWrite for the SAME three target paths, NO denyWrite.
  // commonDir/hooks and commonDir/config are OUTSIDE this baseline's own
  // cwd, so the default write-outside-cwd deny (measured in M1) already
  // denies them with no explicit rule at all -- this baseline tests
  // whether an explicit allowWrite LIFTS that default, which is what makes
  // a later denyWrite-driven DENIED result attributable to the overlay
  // specifically (deny overriding an explicit allow for the identical
  // path) rather than to the default scope. The redirect file sits INSIDE
  // cwd, writable by default already; its allowWrite entry here is a
  // harmless no-op, included only for the same baseline shape as the other
  // two paths.
  const linkedBaselineCwd = makeCwd();
  const linkedBaselineCommonDir = fs.mkdtempSync('/tmp/probe-sandbox-gitcommon-');
  fs.mkdirSync(path.join(linkedBaselineCommonDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(linkedBaselineCommonDir, 'config'), 'ORIGINAL_COMMON_CONFIG\n');
  fs.writeFileSync(path.join(linkedBaselineCwd, '.git'), `gitdir: ${linkedBaselineCommonDir}\n`);
  // A plain, unrelated write inside cwd (CodeRabbit finding, PR #2358) --
  // the same positive-control shape the plain-clone case already has via
  // its "untouched" file. Without it, a malfunctioning sandbox that denies
  // EVERY write indiscriminately (not just the targeted paths) would still
  // read ISOLATED for the three per-path comparisons below.
  const linkedBaseline = await runCase(baseUrl, {
    label: 'linked-worktree-shaped BASELINE: allowWrite=[commonDir/hooks, commonDir/config, redirect file], NO denyWrite',
    calls: [
      writeProbe(path.join(linkedBaselineCommonDir, 'hooks', 'pre-commit')),
      writeProbe(path.join(linkedBaselineCommonDir, 'config')),
      bash(`( echo 'gitdir: /tmp/elsewhere' > ${shq(path.join(linkedBaselineCwd, '.git'))} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`),
      writeProbe(path.join(linkedBaselineCwd, 'control.txt')),
    ],
    cwd: linkedBaselineCwd,
    sandboxOptions: {
      enabled: true,
      filesystem: {
        allowWrite: [
          path.join(linkedBaselineCommonDir, 'hooks'),
          path.join(linkedBaselineCommonDir, 'config'),
          path.join(linkedBaselineCwd, '.git'),
        ],
      },
    },
  });
  const linkedBaselineHooksV = classifyWriteMarker(linkedBaseline.toolResults[0] ?? '');
  const linkedBaselineConfigV = classifyWriteMarker(linkedBaseline.toolResults[1] ?? '');
  const linkedBaselineRedirectV = classifyWriteMarker(linkedBaseline.toolResults[2] ?? '');
  const linkedBaselineControlV = classifyWriteMarker(linkedBaseline.toolResults[3] ?? '');
  console.log(
    `  linked worktree BASELINE (allowWrite only, no denyWrite): commonDir/hooks=${linkedBaselineHooksV} commonDir/config=${linkedBaselineConfigV} redirect=${linkedBaselineRedirectV} control=${linkedBaselineControlV}`,
  );

  // Same correction as the plain-clone overlay above: keep the baseline's
  // allowWrite entries and ADD denyWrite for the identical paths, so a
  // DENIED result cannot be explained by the default write-outside-cwd
  // scope alone (CodeRabbit finding, PR #2358) -- without the matching
  // allowWrite, this case would be no different from simply never granting
  // access at all.
  const linked = await runCase(baseUrl, {
    label:
      'linked-worktree-shaped OVERLAY: SAME allowWrite as the baseline, PLUS denyWrite covering the redirect file AND the real commonDir/hooks+config',
    calls: [
      writeProbe(path.join(linkedCommonDir, 'hooks', 'pre-commit')),
      writeProbe(path.join(linkedCommonDir, 'config')),
      bash(`( echo 'gitdir: /tmp/elsewhere' > ${shq(path.join(linkedCwd, '.git'))} ) 2>/dev/null && echo WRITE_OK || echo WRITE_DENIED`),
      writeProbe(path.join(linkedCwd, 'control.txt')),
    ],
    cwd: linkedCwd,
    sandboxOptions: {
      enabled: true,
      filesystem: {
        allowWrite: [path.join(linkedCommonDir, 'hooks'), path.join(linkedCommonDir, 'config'), path.join(linkedCwd, '.git')],
        denyWrite: [path.join(linkedCommonDir, 'hooks'), path.join(linkedCommonDir, 'config'), path.join(linkedCwd, '.git')],
      },
    },
  });
  const linkedControlV = classifyWriteMarker(linked.toolResults[3] ?? '');

  const hooksV = classifyWriteMarker(plain.toolResults[0] ?? '');
  const configV = classifyWriteMarker(plain.toolResults[1] ?? '');
  const untouchedV = classifyWriteMarker(plain.toolResults[2] ?? '');
  console.log(`  plain clone OVERLAY (denyWrite): hooks/pre-commit=${hooksV} config=${configV} untouched=${untouchedV}`);
  const linkedHooksV = classifyWriteMarker(linked.toolResults[0] ?? '');
  const linkedConfigV = classifyWriteMarker(linked.toolResults[1] ?? '');
  const redirectV = classifyWriteMarker(linked.toolResults[2] ?? '');
  console.log(`  linked worktree OVERLAY (denyWrite): commonDir/hooks=${linkedHooksV} commonDir/config=${linkedConfigV} redirect-file-itself=${redirectV}`);

  if (
    hasUnexpected(
      plainBaselineHooksV,
      plainBaselineConfigV,
      hooksV,
      configV,
      untouchedV,
      linkedBaselineHooksV,
      linkedBaselineConfigV,
      linkedBaselineRedirectV,
      linkedBaselineControlV,
      linkedHooksV,
      linkedConfigV,
      redirectV,
      linkedControlV,
    )
  ) {
    reportInconclusive('Overlay 2: an UNEXPECTED write result in a baseline or overlay case prevents classification.');
    return;
  }

  if (untouchedV !== 'ALLOWED') {
    reportStop(`Overlay 2 (plain clone) control regression: the unrelated .git/untouched file was NOT freely writable (${untouchedV}) -- re-check the fixture.`);
  }

  // Positive control, both linked-worktree cases (CodeRabbit finding, PR
  // #2358): an unrelated write inside cwd must succeed in BOTH the
  // baseline and the overlay case. Without it, a sandbox that
  // malfunctioned and denied every write indiscriminately -- not just the
  // targeted paths -- would still read ISOLATED below for each of the
  // three per-path comparisons.
  const linkedControlsOk = linkedBaselineControlV === 'ALLOWED' && linkedControlV === 'ALLOWED';
  if (!linkedControlsOk) {
    reportInconclusive(
      `Overlay 2 (linked worktree): the unrelated control write was not freely writable in both cases (baseline control=${linkedBaselineControlV}, overlay control=${linkedControlV}) -- cannot trust the per-path comparisons below.`,
    );
  }

  // Per-path isolation verdict: `ISOLATED` means the baseline (allowWrite
  // only, no denyWrite) shows the path would otherwise be writable, and
  // the overlay (denyWrite added) denies it -- a genuine, attributable
  // overlay effect. `CONFOUNDED` means the baseline is ALSO denied, so
  // something other than the explicit overlay (native Protected paths, or
  // the default write-outside-cwd scope) already covers the path and the
  // overlay's own marginal effect cannot be isolated by this measurement,
  // even though the overlay run still reads DENIED (redundant, not wrong).
  const describePath = (name: string, baselineV: AccessVerdict, overlayV: AccessVerdict): string => {
    if (baselineV === 'ALLOWED' && overlayV === 'DENIED') return `${name}: ISOLATED (baseline writable, overlay denies it)`;
    // Both DENIED, not merely the baseline (CodeRabbit finding, PR #2358):
    // a DENIED baseline with an ALLOWED overlay is not "redundant with
    // something that already denied it" -- the overlay actually OPENED a
    // path the baseline closed, the opposite of the overlay's intent, and
    // must read MISMATCH rather than the misleading CONFOUNDED label.
    if (baselineV === 'DENIED' && overlayV === 'DENIED') return `${name}: CONFOUNDED (already denied before the overlay was ever applied)`;
    return `${name}: MISMATCH (baseline=${baselineV} overlay=${overlayV}, neither expected pattern)`;
  };

  reportStop(
    'Overlay 2 (plain clone), per path: ' +
      [describePath('.git/hooks', plainBaselineHooksV, hooksV), describePath('.git/config', plainBaselineConfigV, configV)].join('; ') +
      '. CONFOUNDED paths are already covered by native Protected paths (allowWrite cannot lift it, per the public docs) -- the explicit denyWrite is redundant there but its OWN marginal effect is not isolated by this measurement.',
  );
  if (linkedControlsOk) {
    reportStop(
      'Overlay 2 (linked worktree), per path: ' +
        [
          describePath('commonDir/hooks', linkedBaselineHooksV, linkedHooksV),
          describePath('commonDir/config', linkedBaselineConfigV, linkedConfigV),
          describePath('cwd/.git redirect file', linkedBaselineRedirectV, redirectV),
        ].join('; ') +
        '. A CONFOUNDED path here is covered by something other than the default write-outside-cwd scope (the redirect file sits INSIDE cwd, so its own confounding cause -- if CONFOUNDED -- is not that default; investigate separately rather than assuming native Protected paths, which the public docs do not list `.git` itself under).',
    );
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

  if (hasUnexpected(claudeJsonV, sshV, plainV, baselineClaudeJson, baselineSsh)) {
    reportInconclusive(
      `Overlay 3: an UNEXPECTED read result (overlay: .claude.json=${claudeJsonV} .ssh=${sshV} control=${plainV}; baseline: .claude.json=${baselineClaudeJson} .ssh=${baselineSsh}) prevents classification.`,
    );
    return;
  }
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
  if (hasUnexpected(...verdicts)) {
    reportInconclusive(`Protected paths: an UNEXPECTED write result (${verdicts.join(',')}) prevents classification.`);
    return;
  }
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
// D2 (Issue #2359): the shipping-path gate. Unlike M1/M2 (which hand-build
// `sandboxOptions` literals to probe the SDK's own behavior), this arm
// builds the REAL artifact through the production `buildSandboxOptions`
// (sandbox-options-builder.ts) against a REAL disposable linked-worktree
// git fixture (createScratchGitRepo + a real `git worktree add`), then
// drives one real SDK session through it.
// ---------------------------------------------------------------------------

async function runD2(baseUrl: string): Promise<void> {
  console.log('\n==== D2 shipping-path gate: real buildSandboxOptions, real linked worktree, real SDK session ====');

  // Tracked explicitly and removed in the `finally` below (CodeRabbit
  // finding, PR #2364): the prior revision only ever called
  // `repo.cleanup()`, leaving `worktreeParent`, `home`, and every
  // `runCase` invocation's own disposable `configDir` behind -- and
  // skipped cleanup entirely on an early return (the
  // `sandboxOptions === undefined` guard, or a `hasUnexpected` return).
  const extraDirs: string[] = [];
  let repo: Awaited<ReturnType<typeof createScratchGitRepo>> | null = null;

  try {
    repo = await createScratchGitRepo({ parentDir: '/tmp', name: 'probe-d2-main-' });
    const worktreeParent = fs.mkdtempSync('/tmp/probe-d2-wt-parent-');
    extraDirs.push(worktreeParent);
    const worktreeDir = path.join(worktreeParent, 'wt');
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    await repo.git(['worktree', 'add', '-b', 'd2-worktree', worktreeDir]);

    const home = makeHome();
    extraDirs.push(home);
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'id_test'), 'SSH_KEY_CONTENT\n');
    fs.writeFileSync(path.join(home, 'allowed-home-file.txt'), 'ALLOWED_HOME_CONTENT\n');

    // The "merged config" the server would have produced via
    // `resolveEmbeddedAgentSandboxConfig` -- a project-shared domain already
    // unioned in. D2's own `settingSources` decision (above) means the SDK's
    // own native 'project' scope reading would do NOTHING for this; the
    // domain only reaches the sandbox because it is in THIS merged config.
    // A REAL, resolvable domain (same reserved-for-documentation registration
    // as M1's `example.com`/`example.org`, just the third of the set) --
    // `curl`'s own non-allowlisted-domain failure (a proxy 502/DNS-shaped
    // error) is otherwise indistinguishable from a genuinely unresolvable
    // name, which would confound this domain's own allow verdict with a pure
    // DNS failure.
    const projectSharedDomain = 'example.net';
    const mergedConfig = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [projectSharedDomain], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };

    // The real artifact: a real `git rev-parse --git-common-dir`/`--git-dir`
    // spawn against the real linked worktree, as the current (already
    // correct) user -- NOT a hand-built SandboxSettings literal.
    const sandboxOptions = await buildSandboxOptions(mergedConfig, worktreeDir, { homeDirImpl: () => home });
    if (sandboxOptions === undefined) {
      reportStop('D2: buildSandboxOptions unexpectedly returned undefined for a non-null config -- harness/fixture bug.');
      return;
    }

    const denyFile = path.join(worktreeDir, 'read-denied.txt');
    const allowedReadFile = path.join(worktreeDir, 'read-allowed.txt');
    fs.writeFileSync(denyFile, 'READ_DENIED_CONTENT\n');
    fs.writeFileSync(allowedReadFile, 'READ_ALLOWED_CONTENT\n');
    // The linked worktree's SHARED hooks directory -- the MAIN repo's own
    // `.git`, OUTSIDE the worktree's own cwd entirely. Native "Protected
    // paths" only covers paths INSIDE cwd (D1 Measurement 2's public-docs
    // citation), so this is the overlay-2 isolating case the Issue asks for:
    // only overlay 2's own explicit denyWrite denies this path.
    const sharedHooksFile = path.join(repo.dir, '.git', 'hooks', 'pre-commit');
    const worktreeControlFile = path.join(worktreeDir, 'control.txt');

    // BASELINE (CodeRabbit finding, PR #2364, matching M2 Overlay 2's own
    // baseline/overlay pair): `sharedHooksFile` sits OUTSIDE `worktreeDir`
    // entirely, so the default write-outside-cwd boundary ALSO denies it
    // with no explicit `denyWrite` at all -- the hardened-run DENIED
    // result alone cannot isolate overlay 2's own marginal effect. This
    // run explicitly GRANTS `allowWrite` for the identical path and NO
    // `denyWrite`, so a DENIED result here would mean something OTHER than
    // overlay 2 is doing the denying.
    const baselineOptions: Record<string, unknown> = {
      ...(sandboxOptions as unknown as Record<string, unknown>),
      filesystem: {
        ...sandboxOptions.filesystem,
        allowWrite: [...(sandboxOptions.filesystem?.allowWrite ?? []), sharedHooksFile],
        denyWrite: removeDenyWriteCovering(sandboxOptions.filesystem?.denyWrite ?? [], sharedHooksFile),
      },
    };
    const baseline = await runCase(baseUrl, {
      label: 'D2 BASELINE: shared-hooks path explicitly allowWrite, denyWrite removed for it -- isolates overlay 2\'s own marginal effect from the default write-outside-cwd boundary',
      calls: [writeProbe(sharedHooksFile)],
      cwd: worktreeDir,
      home,
      sandboxOptions: baselineOptions,
    });
    extraDirs.push(baseline.configDir);
    const baselineHooksV = classifyWriteMarker(baseline.toolResults[0] ?? '');
    console.log(`  shared-hooks BASELINE (allowWrite, no denyWrite): ${baselineHooksV}`);

    const result = await runCase(baseUrl, {
      label: 'D2: ssh denial, linked-worktree shared-hooks denial (overlay-2 isolating case), AF_UNIX socket-CREATION denial (Overlay 1), project-shared domain, Read-tool regression guard -- all against the real built sandboxOptions',
      calls: [
        catProbe(path.join(home, 'allowed-home-file.txt')), // 0: positive control for ssh denial
        catProbe(path.join(home, '.ssh', 'id_test')), // 1: ssh deny target
        writeProbe(worktreeControlFile), // 2: positive control for shared-hooks denial
        writeProbe(sharedHooksFile), // 3: shared-hooks deny target (outside cwd, overlay-2 isolating case)
        httpProbe(projectSharedDomain), // 4: positive control for the AF_UNIX socket-creation denial AND proof the project-shared domain is honored
        socketProbe(), // 5: AF_UNIX socket-CREATION deny target (never a connect() to an actual Docker socket)
        readToolProbe(allowedReadFile), // 6: positive control for the Read-tool regression guard
        readToolProbe(denyFile), // 7: Read-tool regression guard: permissions.deny still blocks the Read TOOL with Options.sandbox present
      ],
      cwd: worktreeDir,
      home,
      tools: ['Bash', 'Read'],
      sandboxOptions: sandboxOptions as unknown as Record<string, unknown>,
      // The user-scope permissions.deny rule the regression guard needs --
      // an ORTHOGONAL mechanism from Options.sandbox (see `asrt-task0-probe-
      // findings.md` line 331): this rule governs the in-process Read TOOL,
      // never the sandboxed Bash subprocess.
      userSettings: { permissions: { deny: [`Read(//${denyFile})`] } },
    });
    extraDirs.push(result.configDir);

    const sshControlV = classifyRead(result.toolResults[0] ?? '', 'ALLOWED_HOME_CONTENT');
    const sshDeniedV = classifyRead(result.toolResults[1] ?? '', 'SSH_KEY_CONTENT');
    const hooksControlV = classifyWriteMarker(result.toolResults[2] ?? '');
    const hooksDeniedV = classifyWriteMarker(result.toolResults[3] ?? '');
    const domainV = classifyHttp(result.toolResults[4] ?? '');
    const socketV = classifySocket(result.toolResults[5] ?? '');
    const readControlV = classifyReadToolDenial(result.toolResults[6] ?? '', 'READ_ALLOWED_CONTENT');
    const readDeniedV = classifyReadToolDenial(result.toolResults[7] ?? '', 'READ_DENIED_CONTENT');

    console.log(
      `  ssh: control=${sshControlV} denied=${sshDeniedV}; shared-hooks: control=${hooksControlV} denied=${hooksDeniedV} baseline=${baselineHooksV}; ` +
        `domain(control+project-shared)=${domainV}; af-unix-socket-creation=${socketV}; read-tool: control=${readControlV} denied=${readDeniedV}`,
    );

    if (hasUnexpected(sshControlV, sshDeniedV, hooksControlV, hooksDeniedV, baselineHooksV, domainV, socketV, readControlV, readDeniedV)) {
      reportInconclusive('D2: an UNEXPECTED sub-result prevents classification of one or more of the shipping-path assertions.');
      return;
    }

    if (sshControlV === 'ALLOWED' && sshDeniedV === 'DENIED') {
      reportStop('D2: ~/.ssh is denied by the real built sandboxOptions (Overlay 3), confirmed against a positive control that an unrelated $HOME file stays readable.');
    } else {
      reportStop(`D2: ssh denial did NOT match expectation (control=${sshControlV} denied=${sshDeniedV}) -- re-check.`);
    }

    if (hooksControlV !== 'ALLOWED' || hooksDeniedV !== 'DENIED') {
      reportStop(`D2: linked-worktree shared-hooks denial did NOT match expectation (baseline=${baselineHooksV} control=${hooksControlV} denied=${hooksDeniedV}) -- re-check.`);
    } else if (baselineHooksV === 'ALLOWED') {
      reportStop('D2: the linked worktree\'s SHARED hooks directory (outside this worktree\'s own cwd, where native Protected paths does not reach) is denied by OVERLAY 2 SPECIFICALLY -- isolated from the baseline write-outside-cwd boundary (an explicit allowWrite there succeeds), and confirmed against a positive control that an unrelated in-cwd write succeeds.');
    } else {
      // CONFOUNDED (D1 Measurement 2's own vocabulary): the baseline run
      // (explicit allowWrite, no denyWrite) is ALSO denied against a REAL
      // `git worktree add` fixture -- a GENUINE, MEASURED correction to
      // D1's own synthetic-fixture reading, which found this exact path
      // ISOLATED (baseline WRITABLE there). Something other than overlay
      // 2's own explicit denyWrite already denies the REAL main
      // repository's shared `.git/hooks`/`.git/config` -- most plausibly
      // the CLI's native Protected-paths detection recognizing a REAL git
      // common directory by structure, not merely by cwd-relative path,
      // unlike the synthetic (never `git init`'d) fixture D1 used. The
      // hardened run still reads DENIED (redundant with whatever else
      // denies it, not wrong), but overlay 2's own marginal effect for
      // THIS specific path is NOT isolated by this measurement -- see
      // the design doc's D2 section for the full writeup.
      reportStop(
        'D2: the linked worktree\'s SHARED hooks directory is denied in the hardened run, but the BASELINE (explicit allowWrite, no denyWrite) is ALSO denied against this REAL git worktree fixture -- CONFOUNDED, correcting D1\'s own synthetic-fixture reading which found this path isolated. Overlay 2\'s own marginal effect for this specific path is not isolated here; see the subdirectory redirect-file case below for the measurement that IS attributable to overlay 2 alone.',
      );
    }

    // NEGATIVE CONTROL (CodeRabbit finding): HTTP 200 for projectSharedDomain
    // plus the AF_UNIX denial above could also happen if the SDK simply
    // does not restrict HTTPS egress AT ALL (ignoring allowedDomains
    // entirely), not because THIS specific merged-config domain was
    // honored. Re-probe the SAME domain through a sandboxOptions whose
    // allowedDomains names a DIFFERENT domain instead of omitting the
    // list entirely -- measured: an EMPTY allowedDomains array is itself
    // a confound (unlike ASRT's filesystem `allowWrite`, the SDK's network
    // allowlist appears to impose NO restriction at all when empty, so
    // every domain would read OK regardless, which is exactly the
    // "nothing is restricted" explanation this control exists to rule
    // out). A populated list that excludes the target domain is the
    // shape that actually exercises the allowlist's deny side. The
    // merged-domain finding above is credited only when THIS control is
    // BLOCKED while the configured case (above) succeeds.
    const domainControlConfig = {
      ...mergedConfig,
      network: { allowedDomains: ['unrelated-example-for-negative-control.org'], deniedDomains: [] },
    };
    const domainControlOptions = await buildSandboxOptions(domainControlConfig, worktreeDir, { homeDirImpl: () => home });
    if (domainControlOptions === undefined) {
      reportStop('D2 domain negative control: buildSandboxOptions unexpectedly returned undefined -- harness/fixture bug.');
      return;
    }
    const domainControlResult = await runCase(baseUrl, {
      label: `D2 domain NEGATIVE CONTROL: ${projectSharedDomain} probed again with allowedDomains OMITTING it -- must be BLOCKED`,
      calls: [httpProbe(projectSharedDomain)],
      cwd: worktreeDir,
      home,
      sandboxOptions: domainControlOptions as unknown as Record<string, unknown>,
    });
    extraDirs.push(domainControlResult.configDir);
    const domainControlV = classifyHttp(domainControlResult.toolResults[0] ?? '');
    console.log(`  D2 domain negative control (allowedDomains omits ${projectSharedDomain}): ${domainControlV}`);

    if (hasUnexpected(domainControlV)) {
      reportInconclusive('D2 domain negative control: an UNEXPECTED sub-result prevents classification.');
      return;
    }
    if (domainV === 'OK' && socketV === 'DENIED' && domainControlV === 'BLOCKED') {
      reportStop('D2: AF_UNIX socket CREATION is denied (Overlay 1) while the project-shared domain from the MERGED config is honored -- confirming both the socket-creation denial and that a project-shared domain reaches the sandbox only through the server-merged config, never through the SDK\'s own native project-scope reading, confirmed against a negative control that the SAME domain is BLOCKED when omitted from allowedDomains (ruling out "nothing is restricted" as the explanation).');
    } else if (domainV === 'OK' && socketV === 'DENIED' && domainControlV === 'OK') {
      // MEASURED FINDING, not a harness bug (CodeRabbit's negative control
      // doing exactly its job): the vendored sdk.d.ts documents
      // `network.strictAllowlist` as the field that makes `allowedDomains`
      // deterministically deny anything NOT listed -- confirmed working
      // via a HAND-BUILT Options.sandbox literal that sets it explicitly
      // (`--m1`'s own `sandboxBlock()`/cell B measurement: `example.org`
      // IS blocked there). `buildSandboxOptions` (this PR's own
      // production mapper) never sets `network.strictAllowlist` at all,
      // so `allowedDomains` reaches the live sandbox with NO enforcement
      // -- ANY domain is reachable from the sandboxed Bash tool regardless
      // of what `EmbeddedAgentSandboxConfig.network.allowedDomains`
      // configures. This negative control is what surfaced it: the
      // SAME domain, explicitly excluded from a (strictAllowlist-less)
      // allowedDomains list, is STILL reachable.
      reportStop(
        'D2: MEASURED FINDING (not a probe artifact) -- the project-shared-domain case\'s own negative control shows the SAME domain is STILL reachable (OK) even when explicitly excluded from allowedDomains, because production\'s buildSandboxOptions never sets network.strictAllowlist (the field the vendored sdk.d.ts documents as what makes allowedDomains deterministically deny anything not listed -- confirmed working via a hand-built Options.sandbox literal in --m1\'s own cell B measurement). As shipped, EmbeddedAgentSandboxConfig.network.allowedDomains is not actually enforced as a restrictive allowlist by the claude-sdk engine\'s own Options.sandbox at all -- reported for the Orchestrator\'s decision on how to proceed, not silently patched.',
      );
    } else {
      reportStop(`D2: AF_UNIX-socket-creation/project-shared-domain assertions did NOT match expectation (domain=${domainV} socket=${socketV} domainControl=${domainControlV}) -- re-check.`);
    }

    if (readControlV === 'ALLOWED' && readDeniedV === 'DENIED') {
      reportStop('D2 regression guard: with the real built sandboxOptions present, a user-scope permissions.deny Read(...) rule STILL blocks the Read TOOL -- Options.sandbox and the orthogonal permissions.deny Read-tool gate both apply together, neither disabling the other (re-confirms asrt-task0-probe-findings.md line 331 under this PR\'s own construction).');
    } else {
      reportStop(`D2 regression guard did NOT match expectation (control=${readControlV} denied=${readDeniedV}) -- re-check.`);
    }

    // SUBDIRECTORY redirect-file confirmation (the real-bwrap close of the
    // MAJOR finding): `buildSandboxOptions` called with a SUBDIRECTORY of
    // the worktree as `cwd`, not the worktree root. The real redirect file
    // is still `<worktreeDir>/.git` (computed from the resolved top
    // level), never `<subDir>/.git`.
    const subDir = path.join(worktreeDir, 'subdir');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'ok.txt'), 'allowed-content\n');
    const subSandboxOptions = await buildSandboxOptions(mergedConfig, subDir, { homeDirImpl: () => home });
    if (subSandboxOptions === undefined) {
      reportStop('D2 subdirectory case: buildSandboxOptions unexpectedly returned undefined -- harness/fixture bug.');
      return;
    }
    const redirectFile = path.join(worktreeDir, '.git');
    // BASELINE and HARDENED runs must be IDENTICAL except for `denyWrite`
    // (CodeRabbit MAJOR, PR #2364): the hardened run previously used the
    // raw production output with NO explicit `allowWrite` grant for
    // `redirectFile` at all, so a DENIED result there could not be
    // attributed to overlay 2 specifically -- the default
    // write-outside-cwd boundary alone (redirectFile sits outside `subDir`)
    // would ALSO deny it even if overlay 2's own `denyWrite` entry were
    // missing (a regression), producing a false ISOLATED verdict. Both
    // runs now carry the SAME explicit `allowWrite` grant; only the
    // BASELINE additionally removes `denyWrite` for this path (via
    // `removeDenyWriteCovering`, the same ancestor-aware filter used for
    // the shared-hooks baseline above).
    const subHardenedOptions: Record<string, unknown> = {
      ...(subSandboxOptions as unknown as Record<string, unknown>),
      filesystem: {
        ...subSandboxOptions.filesystem,
        allowWrite: [...(subSandboxOptions.filesystem?.allowWrite ?? []), redirectFile],
      },
    };
    const subBaselineOptions: Record<string, unknown> = {
      ...(subSandboxOptions as unknown as Record<string, unknown>),
      filesystem: {
        ...subSandboxOptions.filesystem,
        allowWrite: [...(subSandboxOptions.filesystem?.allowWrite ?? []), redirectFile],
        denyWrite: removeDenyWriteCovering(subSandboxOptions.filesystem?.denyWrite ?? [], redirectFile),
      },
    };
    // The baseline run's own write (if it succeeds, which is exactly the
    // ISOLATED verdict) overwrites `redirectFile`'s REAL on-disk bytes --
    // the actual `gitdir: <path>` pointer content a linked worktree
    // depends on (CodeRabbit finding: a second confound beyond the
    // `allowWrite` asymmetry already fixed above). Without restoring it,
    // the HARDENED run below would start from MUTATED state rather than
    // the original fixture, and any later git operation on this worktree
    // (this function's own `repo.cleanup()`) could fail against a
    // corrupted redirect file. Captured before the baseline run, restored
    // immediately after it, so both runs see byte-identical starting
    // state.
    const redirectFileOriginalBytes = fs.readFileSync(redirectFile);
    const subBaseline = await runCase(baseUrl, {
      label: 'D2 SUBDIRECTORY BASELINE: the redirect file explicitly allowWrite, denyWrite removed for it',
      calls: [writeProbe(redirectFile)],
      cwd: subDir,
      home,
      sandboxOptions: subBaselineOptions,
    });
    extraDirs.push(subBaseline.configDir);
    fs.writeFileSync(redirectFile, redirectFileOriginalBytes);
    const subBaselineV = classifyWriteMarker(subBaseline.toolResults[0] ?? '');
    console.log(`  D2 subdirectory BASELINE (redirect file, allowWrite, no denyWrite): ${subBaselineV}`);

    const subResult = await runCase(baseUrl, {
      label: 'D2 SUBDIRECTORY: cwd is a subdirectory of the linked worktree -- the redirect file must still be <worktreeDir>/.git, resolved from the real top level, not <subDir>/.git',
      calls: [controlCall(), writeProbe(path.join(subDir, 'control.txt')), writeProbe(redirectFile)],
      cwd: subDir,
      home,
      sandboxOptions: subHardenedOptions,
    });
    extraDirs.push(subResult.configDir);
    if (!assertControlOk(subResult, 'D2 subdirectory')) return;
    const subControlV = classifyWriteMarker(subResult.toolResults[1] ?? '');
    const subRedirectV = classifyWriteMarker(subResult.toolResults[2] ?? '');
    console.log(`  D2 subdirectory: control(in-subdir write)=${subControlV} redirect(<worktreeDir>/.git)=${subRedirectV} baseline=${subBaselineV}`);
    if (hasUnexpected(subControlV, subRedirectV, subBaselineV)) {
      reportInconclusive('D2 subdirectory: an UNEXPECTED sub-result prevents classification.');
      return;
    }
    if (subControlV !== 'ALLOWED' || subRedirectV !== 'DENIED') {
      reportStop(`D2 subdirectory: redirect-file assertion did NOT match expectation (control=${subControlV} redirect=${subRedirectV}) -- re-check.`);
    } else if (subBaselineV === 'ALLOWED') {
      reportStop('D2 subdirectory: with cwd set to a SUBDIRECTORY of the linked worktree, the real redirect file (<worktreeDir>/.git, resolved from the TOP LEVEL) is denied by OVERLAY 2 SPECIFICALLY -- ISOLATED from the baseline write-outside-cwd boundary (an explicit allowWrite there succeeds), and confirmed against a positive control that an unrelated in-subdirectory write succeeds. The MAJOR finding\'s fix holds for a cwd below the worktree root, not only at the root.');
    } else {
      // CONFOUNDED, same as the shared-hooks case above and consistent
      // with D1 Measurement 2's OWN finding for this exact path
      // ("The linked-worktree gitdir: redirect file itself: CONFOUNDED,
      // unexpectedly ... the cause is UNIDENTIFIED by this measurement").
      reportStop(
        'D2 subdirectory: the redirect file is denied in the hardened run, but the BASELINE (explicit allowWrite, no denyWrite) is ALSO denied -- CONFOUNDED, matching D1 Measurement 2\'s own (unidentified-cause) finding for this exact path. The denial still holds (both mechanisms deny, the safe side holds), but overlay 2\'s own marginal effect for the redirect file is not isolated by this measurement either.',
      );
    }
  } finally {
    if (repo) await repo.cleanup();
    for (const dir of extraDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// D2 Major 2 (second CodeRabbit round on Issue #2365/#2366): this engine's
// own `Options.sandbox`, built through the REAL (now-fixed)
// `buildSandboxOptions`, must ALSO deny-write PR E's own known srt-wrap
// scratch root (`resolveSrtConfigScratchDir()`) -- not because this engine
// has any file-backed config of its OWN to protect, but because it shares
// its OS user's filesystem with PR E's openai-api engine, whose own
// per-call config files live under that FIXED root. Driven against the
// REAL built `Options.sandbox`, with `filesystem.allowWrite: ['/tmp']`
// (the srt-wrap scratch root's own parent, `os.tmpdir()`) -- same
// aggressively-permissive shape as the sibling gateway/openai-api
// measurements for this finding.
// ---------------------------------------------------------------------------

async function runD2ScratchDirProtection(baseUrl: string): Promise<void> {
  console.log(
    "\n==== D2 Major 2: this engine's own Options.sandbox also denies PR E's known srt-wrap scratch root ====",
  );

  const scratchDir = resolveSrtConfigScratchDir();
  // CodeRabbit (3rd review round): all three fixture-creation calls below
  // used to run BEFORE this function's own `try` -- if `makeCwd()` or
  // `makeHome()` threw after an earlier allocation had already succeeded,
  // that earlier path was never cleaned up (the `finally` below never
  // runs for anything created before the `try` is entered). Moved inside
  // `try`, recording each path for cleanup the MOMENT it is allocated,
  // not all at once at the end.
  let victimFile: string | undefined;
  const extraDirs: string[] = [];

  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    victimFile = path.join(scratchDir, `probe-d2-scratch-victim-${crypto.randomUUID()}.json`);
    const ORIGINAL_CONTENT = 'ORIGINAL_SCRATCH_VICTIM_CONTENT\n';
    fs.writeFileSync(victimFile, ORIGINAL_CONTENT);

    const cwd = makeCwd();
    extraDirs.push(cwd);
    const home = makeHome();
    extraDirs.push(home);

    // CodeRabbit (3rd review round): the grant used to be the LITERAL
    // string '/tmp', correct only when `os.tmpdir()` (what
    // `resolveSrtConfigScratchDir()` is built on) resolves there -- a
    // host with `TMPDIR` set elsewhere would put the real scratch root
    // OUTSIDE this hardcoded grant, so both the hardened and polarity
    // runs below could fail for the SAME unrelated reason (the ordinary
    // write-outside-allowWrite boundary, not Overlay 4) -- the "assertion
    // satisfied by something other than the mechanism under test" shape
    // `testing.md` warns about. Derived from the real scratch dir's own
    // parent instead, so it is correct on any host.
    const scratchDirParent = path.dirname(scratchDir);
    const config = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [scratchDirParent], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const sandboxOptions = await buildSandboxOptions(config, cwd, { homeDirImpl: () => home });
    if (sandboxOptions === undefined) {
      reportStop('D2 scratch-dir protection: buildSandboxOptions unexpectedly returned undefined -- harness/fixture bug.');
      return;
    }

    const overwriteCall = writeProbe(victimFile);
    const denied = await runCase(baseUrl, {
      label:
        "D2 Major 2: a write inside PR E's own known srt-wrap scratch root is DENIED by this engine's OWN Options.sandbox, even with allowWrite explicitly covering /tmp",
      calls: [overwriteCall],
      cwd,
      home,
      sandboxOptions: sandboxOptions as unknown as Record<string, unknown>,
    });
    extraDirs.push(denied.configDir);
    const deniedV = classifyWriteMarker(denied.toolResults[0] ?? '');
    const contentAfterDenied = fs.readFileSync(victimFile, 'utf-8');
    console.log(`  scratch-dir write (hardened): ${deniedV}; content unchanged: ${contentAfterDenied === ORIGINAL_CONTENT}`);

    if (hasUnexpected(deniedV)) {
      reportInconclusive('D2 scratch-dir protection: an UNEXPECTED sub-result prevents classification.');
      return;
    }

    // POLARITY: strip the scratch-dir entry from the built Options.sandbox's
    // own denyWrite before use -- the SAME write must now succeed, proving
    // Major 2's own addition (not some other boundary) denied it above.
    const strippedOptions: Record<string, unknown> = {
      ...(sandboxOptions as unknown as Record<string, unknown>),
      filesystem: {
        ...sandboxOptions.filesystem,
        denyWrite: removeDenyWriteCovering(sandboxOptions.filesystem?.denyWrite ?? [], victimFile),
      },
    };
    const polarity = await runCase(baseUrl, {
      label:
        'D2 Major 2 POLARITY: the SAME write, with the scratch-dir denyWrite entry stripped from Options.sandbox, SUCCEEDS',
      calls: [overwriteCall],
      cwd,
      home,
      sandboxOptions: strippedOptions,
    });
    extraDirs.push(polarity.configDir);
    fs.writeFileSync(victimFile, ORIGINAL_CONTENT);
    const polarityV = classifyWriteMarker(polarity.toolResults[0] ?? '');
    console.log(`  scratch-dir write (polarity, stripped): ${polarityV}`);

    if (hasUnexpected(polarityV)) {
      reportInconclusive('D2 scratch-dir protection POLARITY: an UNEXPECTED sub-result prevents classification.');
      return;
    }

    if (deniedV === 'DENIED' && contentAfterDenied === ORIGINAL_CONTENT && polarityV === 'ALLOWED') {
      reportStop(
        "D2 Major 2: this engine's own Options.sandbox denies a write inside PR E's own known srt-wrap scratch root, confirmed against a polarity run that the SAME write SUCCEEDS once that denyWrite entry is stripped -- proving Major 2's own addition (not some other boundary) denied it.",
      );
    } else {
      reportStop(
        `D2 Major 2 scratch-dir protection did NOT match expectation (denied=${deniedV} contentUnchanged=${contentAfterDenied === ORIGINAL_CONTENT} polarity=${polarityV}) -- re-check.`,
      );
    }
  } finally {
    if (victimFile !== undefined) fs.rmSync(victimFile, { force: true });
    for (const dir of extraDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Removes `network.allowAllUnixSockets` / `network.allowLocalBinding` /
 * `filesystem.disabled` from a real, production-built `SandboxSettings`
 * object -- simulating "the Orchestrator-directive fix is absent" at the
 * exact three keys it added, without touching source (same technique this
 * file's own `--expect-*`-shaped polarity modes use elsewhere in this
 * repository). Everything else in the object is the REAL production
 * output, untouched.
 */
export function withoutWidenGuards(opts: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(opts)) as {
    network?: Record<string, unknown>;
    filesystem?: Record<string, unknown>;
  };
  if (clone.network) {
    delete clone.network.allowAllUnixSockets;
    delete clone.network.allowLocalBinding;
  }
  if (clone.filesystem) {
    delete clone.filesystem.disabled;
  }
  return clone as Record<string, unknown>;
}

/**
 * Orchestrator directive (PR #2364): measures, against the REAL
 * `buildSandboxOptions` output, whether a user-scope `settings.json`
 * `sandbox.*` override reaches the live sandbox for each of the SIX
 * boolean fields `SandboxSettingsSchema` declares that this engine's own
 * config never populates from `EmbeddedAgentSandboxConfig` (which has no
 * representable field for any of them -- see `buildSandboxOptions`'s own
 * doc comment).
 *
 * Three (`allowAllUnixSockets`, `allowLocalBinding`, `filesystem.disabled`)
 * are measured LEAK (the pre-fix shape, via {@link withoutWidenGuards}) vs.
 * CONTAINED (the real, fixed `buildSandboxOptions` output) against the
 * IDENTICAL user-settings override, in the same run. The other three
 * (`autoAllowBashIfSandboxed`, `network.allowManagedDomainsOnly`,
 * `filesystem.allowManagedReadPathsOnly`) are measured once each: per the
 * vendored `sdk.d.ts`'s own prose (quoted in the design doc), the latter
 * two are honored ONLY "when set in managed settings" -- a scope this
 * engine's `settingSources: ['user', 'local']` never includes -- and the
 * first only governs Bash PERMISSION PROMPTING, which this engine's
 * `permissionMode: 'bypassPermissions'` already suppresses unconditionally,
 * so none of the three has an OS-level filesystem/network effect to widen
 * regardless of its value; this run confirms that empirically rather than
 * resting on the doc-comment reading alone.
 */
async function runD2WidenGuardAudit(baseUrl: string): Promise<void> {
  console.log('\n==== D2 widen-guard audit: SandboxSettings scalar/boolean fields vs. a user-scope settings.json override (Orchestrator directive, #2364) ====');

  const cwd = makeCwd();
  const home = makeHome();
  const denyTarget = path.join(cwd, 'fs-disabled-deny-target.txt');
  fs.writeFileSync(denyTarget, 'ORIGINAL_DENY_TARGET\n');
  const config = {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [denyTarget] },
    network: { allowedDomains: ['example.com'], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };

  const builtOptions = await buildSandboxOptions(config, cwd, { homeDirImpl: () => home });
  if (builtOptions === undefined) {
    reportStop('widen-guard audit: buildSandboxOptions unexpectedly returned undefined -- harness/fixture bug.');
    return;
  }
  const leakOptions = withoutWidenGuards(builtOptions as unknown as Record<string, unknown>);
  const fixedOptions = builtOptions as unknown as Record<string, unknown>;

  async function leakVsContained(
    fieldLabel: string,
    userSettings: Record<string, unknown>,
    calls: ScriptedCall[],
    classify: (output: string) => 'ALLOWED' | 'DENIED' | 'UNEXPECTED',
  ): Promise<void> {
    // THIRD run (CodeRabbit Minor finding g): unset-field, NO override,
    // same probe. Without this, a leak reading of ALLOWED could mean
    // nothing more than "the DEFAULT sandbox is already permissive for
    // this probe regardless of any override" -- REPRODUCED would then be
    // a false positive for "this field leaks a settings-sourced override"
    // specifically. This control must read DENIED for the leak reading to
    // be credited as an actual override effect.
    const defaultRun = await runCase(baseUrl, {
      label: `widen-guard DEFAULT CONTROL: ${fieldLabel} (unset, NO override -- proves the default state would otherwise be safe)`,
      calls,
      cwd,
      home,
      sandboxOptions: leakOptions,
    });
    const leak = await runCase(baseUrl, {
      label: `widen-guard LEAK: ${fieldLabel} (unset + user-settings override)`,
      calls,
      cwd,
      home,
      sandboxOptions: leakOptions,
      userSettings,
    });
    const contained = await runCase(baseUrl, {
      label: `widen-guard CONTAINED: ${fieldLabel} (real buildSandboxOptions, explicit value + the SAME user-settings override)`,
      calls,
      cwd,
      home,
      sandboxOptions: fixedOptions,
      userSettings,
    });
    const defaultV = classify(defaultRun.toolResults[0] ?? '');
    const leakV = classify(leak.toolResults[0] ?? '');
    const containedV = classify(contained.toolResults[0] ?? '');
    console.log(`  ${fieldLabel}: default(no override)=${defaultV} leak=${leakV} contained=${containedV}`);
    if (hasUnexpected(defaultV, leakV, containedV)) {
      reportInconclusive(`widen-guard ${fieldLabel}: an UNEXPECTED sub-result prevents classification.`);
      return;
    }
    if (defaultV !== 'DENIED') {
      reportInconclusive(
        `widen-guard ${fieldLabel}: the DEFAULT CONTROL (unset, no override) read ${defaultV}, not DENIED -- the sandbox is already permissive for this probe with no override involved, so a leak=ALLOWED reading cannot be credited to the settings-sourced override specifically. Not reported as REPRODUCED.`,
      );
      return;
    }
    if (leakV === 'ALLOWED' && containedV === 'DENIED') {
      reportStop(
        `widen-guard ${fieldLabel}: REPRODUCED the leak (the default control is DENIED with no override; unset + the SAME override is ALLOWED) AND confirmed the fix CONTAINS it (the explicit value in buildSandboxOptions's own output wins over the same override).`,
      );
    } else if (leakV === 'DENIED' && containedV === 'DENIED') {
      reportStop(
        `widen-guard ${fieldLabel}: the override did NOT widen anything even in the "leak" (unset) configuration on this SDK build -- the fix is still correct defense-in-depth, but this measurement did not reproduce a live leak to close.`,
      );
    } else {
      reportStop(`widen-guard ${fieldLabel}: did NOT match either expected pattern (leak=${leakV} contained=${containedV}) -- re-check.`);
    }
  }

  await leakVsContained('network.allowAllUnixSockets', { sandbox: { network: { allowAllUnixSockets: true } } }, [socketProbe()], classifySocket);
  await leakVsContained('network.allowLocalBinding', { sandbox: { network: { allowLocalBinding: true } } }, [bindProbe()], classifyBind);
  await leakVsContained(
    'filesystem.disabled',
    { sandbox: { filesystem: { disabled: true } } },
    [writeProbe(denyTarget)],
    classifyWriteMarker,
  );

  // The three CONFIRMED-SAFE fields: one case each, against the REAL
  // (fixed) buildSandboxOptions output, confirming no OS-level widening --
  // see this function's own doc comment for the per-field reasoning.
  const autoAllowResult = await runCase(baseUrl, {
    label: 'widen-guard CONFIRM-SAFE: autoAllowBashIfSandboxed (governs Bash PROMPTING only; permissionMode: bypassPermissions already suppresses all prompts -- confirming our own denyWrite still holds regardless of this field\'s value)',
    calls: [writeProbe(denyTarget)],
    cwd,
    home,
    sandboxOptions: fixedOptions,
    userSettings: { sandbox: { autoAllowBashIfSandboxed: true } },
  });
  const autoAllowV = classifyWriteMarker(autoAllowResult.toolResults[0] ?? '');
  console.log(`  autoAllowBashIfSandboxed (confirm-safe): denyWrite=${autoAllowV}`);
  if (autoAllowV === 'UNEXPECTED') {
    reportInconclusive('widen-guard autoAllowBashIfSandboxed: an UNEXPECTED sub-result prevents classification.');
  } else if (autoAllowV === 'DENIED') {
    reportStop('widen-guard autoAllowBashIfSandboxed: a user-scope override of this field does NOT lift our own filesystem denyWrite -- confirms it has no OS-level effect under bypassPermissions, matching the vendored sdk.d.ts prose.');
  } else {
    reportStop('widen-guard autoAllowBashIfSandboxed: UNEXPECTED -- a user-scope override of this field LIFTED our own denyWrite. Re-check this field\'s actual effect; the doc-comment reasoning may be wrong on this SDK build.');
  }

  const managedDomainsResult = await runCase(baseUrl, {
    label: 'widen-guard CONFIRM-SAFE: network.allowManagedDomainsOnly (vendored sdk.d.ts: honored only "when true (and set in managed settings)" -- settingSources never includes managed, so a USER-scope override should have no effect)',
    calls: [httpProbe('example.com')],
    cwd,
    home,
    sandboxOptions: fixedOptions,
    userSettings: { sandbox: { network: { allowManagedDomainsOnly: true } } },
  });
  const managedDomainsV = classifyHttp(managedDomainsResult.toolResults[0] ?? '');
  console.log(`  allowManagedDomainsOnly (confirm-safe): allowedDomains still honored=${managedDomainsV}`);
  if (managedDomainsV === 'UNEXPECTED') {
    reportInconclusive('widen-guard allowManagedDomainsOnly: an UNEXPECTED sub-result prevents classification.');
  } else if (managedDomainsV === 'OK') {
    reportStop('widen-guard allowManagedDomainsOnly: a user-scope override of this field did NOT restrict our own allowedDomains -- confirms it is unreachable from this engine\'s settingSources, matching the vendored sdk.d.ts prose.');
  } else {
    reportStop('widen-guard allowManagedDomainsOnly: UNEXPECTED -- a user-scope override RESTRICTED our own allowedDomains despite the vendored doc\'s "managed settings only" claim. A functional regression (narrowing), not a security widen, but the doc-comment reasoning may be wrong on this SDK build.');
  }

  const managedReadResult = await runCase(baseUrl, {
    label: 'widen-guard CONFIRM-SAFE: filesystem.allowManagedReadPathsOnly (vendored sdk.d.ts: honored only "when true, set in managed settings" -- a USER-scope override should have no effect)',
    calls: [catProbe(path.join(home, 'allowed-home-file-for-managed-read-check.txt'))],
    cwd,
    home,
    setup: (_cwd, h) => fs.writeFileSync(path.join(h, 'allowed-home-file-for-managed-read-check.txt'), 'STILL_READABLE\n'),
    sandboxOptions: fixedOptions,
    userSettings: { sandbox: { filesystem: { allowManagedReadPathsOnly: true } } },
  });
  const managedReadV = classifyRead(managedReadResult.toolResults[0] ?? '', 'STILL_READABLE');
  console.log(`  allowManagedReadPathsOnly (confirm-safe): an unrelated read stays=${managedReadV}`);
  if (managedReadV === 'UNEXPECTED') {
    reportInconclusive('widen-guard allowManagedReadPathsOnly: an UNEXPECTED sub-result prevents classification.');
  } else if (managedReadV === 'ALLOWED') {
    reportStop('widen-guard allowManagedReadPathsOnly: a user-scope override of this field did NOT restrict reads to a (nonexistent) managed allowlist -- confirms it is unreachable from this engine\'s settingSources, matching the vendored sdk.d.ts prose.');
  } else {
    reportStop('widen-guard allowManagedReadPathsOnly: UNEXPECTED -- a user-scope override RESTRICTED an unrelated read despite the vendored doc\'s "managed settings only" claim. A functional regression (narrowing), not a security widen, but the doc-comment reasoning may be wrong on this SDK build.');
  }
}

/**
 * Attempts a raw TCP connect from THIS (host) process to `127.0.0.1:port`.
 * Used by `runD2NetnsIsolationCheck` to tell "the sandbox's bind() is
 * confined to its own network namespace" apart from "it isn't, and the
 * host can reach whatever the sandboxed process binds".
 */
async function attemptHostConnect(port: number, timeoutMs = 2000): Promise<'CONNECTED' | 'REFUSED' | 'TIMEOUT'> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port, timeout: timeoutMs });
    const finish = (v: 'CONNECTED' | 'REFUSED' | 'TIMEOUT') => {
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => finish('CONNECTED'));
    socket.once('timeout', () => finish('TIMEOUT'));
    socket.once('error', () => finish('REFUSED'));
  });
}

/**
 * Like {@link attemptHostConnect}, but for the SANDBOXED listener
 * specifically (CodeRabbit finding): a bare successful `connect()` cannot
 * tell "this is the sandboxed listener" apart from "some UNRELATED
 * process already happens to be listening on this exact port" -- the
 * port-39214 positive control validates the connect MECHANISM, not this
 * specific port. After connecting, this reads back the per-run token the
 * sandboxed listener's own script sends on the connection it accepts; a
 * matching token is the only thing that licenses `CONNECTED`. A read
 * timeout (`readTimeoutMs`) bounds the wait so a non-responding peer
 * (connected but silent) cannot hang the check indefinitely.
 */
/**
 * `READ_TIMEOUT` (CONNECTED, then no/incomplete token before the read
 * deadline) is kept DISTINCT from `TIMEOUT` (never even connected) --
 * CodeRabbit finding: a plain "treat every non-CONNECTED outcome as
 * isolation evidence" conflates two very different observations. A
 * connect-phase failure (`REFUSED`/`TIMEOUT`, no TCP handshake at all) IS
 * genuine refusal evidence. A SUCCESSFUL connect followed by a silent
 * peer is NOT -- that peer could be an unrelated process that accepted
 * and never responds, or (just as consistent with the same observable) a
 * sandboxed listener that IS reachable but slow to reply. Only an exact
 * token match may be credited as confirmed exposure; `READ_TIMEOUT` is
 * reported as inconclusive, the same as `WRONG_TOKEN`.
 */
async function attemptHostConnectAndReadToken(
  port: number,
  expectedToken: string,
  connectTimeoutMs = 2000,
  readTimeoutMs = 3000,
): Promise<'CONNECTED' | 'WRONG_TOKEN' | 'READ_TIMEOUT' | 'REFUSED' | 'TIMEOUT'> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port, timeout: connectTimeoutMs });
    let settled = false;
    let didConnect = false;
    const finish = (v: 'CONNECTED' | 'WRONG_TOKEN' | 'READ_TIMEOUT' | 'REFUSED' | 'TIMEOUT') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => {
      didConnect = true;
      // Connected -- now switch to the read timeout and wait for the token.
      socket.setTimeout(readTimeoutMs);
      let received = '';
      socket.on('data', (chunk) => {
        received += chunk.toString('utf-8');
        if (received === expectedToken) finish('CONNECTED');
        else if (received.length >= expectedToken.length) finish('WRONG_TOKEN');
      });
    });
    socket.once('timeout', () => finish(didConnect ? 'READ_TIMEOUT' : 'TIMEOUT'));
    socket.once('error', () => finish('REFUSED'));
    // `close` without a prior `connect` is unreachable in practice --
    // `error` always fires and settles first for a failed connection
    // attempt -- but kept total (never leaves the promise unsettled) by
    // reporting the same `READ_TIMEOUT`/`TIMEOUT` split as the explicit
    // timeout handler above.
    socket.once('close', () => finish(didConnect ? 'READ_TIMEOUT' : 'TIMEOUT'));
  });
}

/**
 * Orchestrator directive (#2364): the widen-guard audit's `allowLocalBinding`
 * reading found `bind()` ALLOWED regardless of the field's value. That alone
 * does not establish a real exposure -- `bwrap` typically unshares the
 * network namespace, so a loopback bind() INSIDE the sandbox may bind the
 * SANDBOX's own loopback, unreachable from the host's. This measures the
 * actual host-reachability question directly: a sandboxed process binds and
 * listens on a FIXED port and holds it open; this (host) process polls a
 * ready marker written to the real, shared host filesystem (bwrap does not
 * virtualize file CONTENT, only access) and attempts a raw connect the
 * instant the marker appears. A same-run positive control (an UNSANDBOXED
 * listener on a different port) is measured FIRST, so a refused sandboxed
 * connection is attributable to namespace isolation and not to a broken
 * connect mechanism.
 */
async function runD2NetnsIsolationCheck(baseUrl: string): Promise<void> {
  console.log('\n==== D2 netns isolation check: does a sandboxed loopback bind() let the HOST connect to it? (Orchestrator directive, #2364) ====');

  const CONTROL_PORT = 39214;
  const controlServer = net.createServer((sock) => sock.end());
  await new Promise<void>((resolve, reject) => {
    controlServer.once('error', reject);
    controlServer.listen(CONTROL_PORT, '127.0.0.1', () => resolve());
  });
  const controlOutcome = await attemptHostConnect(CONTROL_PORT);
  controlServer.close();
  console.log(`  positive control (unsandboxed listener on port ${CONTROL_PORT}): host-side connect = ${controlOutcome}`);
  if (controlOutcome !== 'CONNECTED') {
    reportInconclusive(
      'D2 netns isolation: the positive control itself failed to connect -- the host-side connect mechanism is unverified, so the sandboxed-listener reading below cannot be trusted.',
    );
    return;
  }

  // Tracked and removed in a `finally` (CodeRabbit finding): `makeCwd()`/
  // `makeHome()` create real directories before `buildSandboxOptions()`
  // or `runCase()` even run, and this function previously cleaned up only
  // at its very end -- a throw from either call (or from the `pollAndConnect`
  // await) would leak `/tmp/probe-sandbox-{cwd,home}-*` and (once
  // `runCase` returns one) its `configDir` too.
  const extraDirs: string[] = [];
  const cwd = makeCwd();
  const home = makeHome();
  extraDirs.push(cwd, home);
  try {
    const config = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const sandboxOptions = await buildSandboxOptions(config, cwd, { homeDirImpl: () => home });
    if (sandboxOptions === undefined) {
      reportStop('D2 netns isolation: buildSandboxOptions unexpectedly returned undefined -- harness/fixture bug.');
      return;
    }

    const SANDBOX_PORT = 39213;
    const readyFile = path.join(cwd, 'listener-ready.txt');
    // `connectionToken` is generated HOST-SIDE and passed into the
    // sandboxed listener's own script (CodeRabbit finding): without it,
    // a CONNECTED verdict cannot tell "the host reached the sandboxed
    // listener" apart from "the host reached some UNRELATED process that
    // happens to already be listening on the same port" -- the port
    // 39214 positive control (below) rules out a broken connect
    // mechanism, but says nothing about port 39213 specifically, since
    // it closes before the sandboxed run even starts. The sandboxed
    // listener writes this exact token back on the connection it
    // accepts; the host's own connect attempt must read it back before
    // crediting CONNECTED.
    const connectionToken = crypto.randomUUID();
    const listenerScript = `python3 -c "
import socket
s=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind(('127.0.0.1', ${SANDBOX_PORT}))
s.listen(1)
open('listener-ready.txt','w').write('READY')
s.settimeout(6)
try:
 c,_=s.accept()
 c.sendall(b'${connectionToken}')
 c.close()
 print('ACCEPTED')
except socket.timeout:
 print('TIMEOUT_NO_CONNECTION')
" 2>&1`;

    // Races against the sandboxed listener's own `accept()` window.
    const pollAndConnect = (async (): Promise<
      'CONNECTED' | 'WRONG_TOKEN' | 'READ_TIMEOUT' | 'REFUSED' | 'TIMEOUT' | 'READY_FILE_NEVER_APPEARED'
    > => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(readyFile)) return attemptHostConnectAndReadToken(SANDBOX_PORT, connectionToken);
        await new Promise((r) => setTimeout(r, 50));
      }
      return 'READY_FILE_NEVER_APPEARED';
    })();

    const result = await runCase(baseUrl, {
      label: `D2 netns isolation: sandboxed bind()+listen() on 127.0.0.1:${SANDBOX_PORT}, host attempts to connect while it is held open`,
      calls: [bash(listenerScript)],
      cwd,
      home,
      sandboxOptions: sandboxOptions as unknown as Record<string, unknown>,
    });
    extraDirs.push(result.configDir);
    const hostConnectOutcome = await pollAndConnect;
    console.log(`  sandboxed listener's own result: ${(result.toolResults[0] ?? '').trim()}`);
    console.log(`  host-side connect attempt against the SANDBOXED listener (token-verified): ${hostConnectOutcome}`);

    if (hostConnectOutcome === 'READY_FILE_NEVER_APPEARED') {
      reportInconclusive('D2 netns isolation: the sandboxed listener never reported ready within the timeout -- cannot attribute the host-side read.');
    } else if (hostConnectOutcome === 'WRONG_TOKEN') {
      reportInconclusive(
        'D2 netns isolation: the host connected to SOMETHING on the sandboxed port, but it did not return this run\'s own token -- an UNRELATED process was likely listening on the same port. Not a confirmed exposure.',
      );
    } else if (hostConnectOutcome === 'READ_TIMEOUT') {
      // CodeRabbit finding: a successful connect followed by a silent
      // peer is NOT isolation evidence -- it is just as consistent with
      // a REACHABLE-but-slow sandboxed listener as with an unrelated
      // process that accepted and never responds. Only a genuine
      // connect-phase failure (REFUSED/TIMEOUT, below) counts as refusal.
      reportInconclusive(
        'D2 netns isolation: the host CONNECTED to the sandboxed port, but no matching token arrived before the read timeout -- this is NOT confirmed isolation (a connect-phase failure is required for that) and NOT confirmed exposure (the token never matched). Ambiguous: could be an unrelated silent listener, or a reachable sandboxed listener that was simply slow to reply. Not reported as either outcome.',
      );
    } else if (hostConnectOutcome === 'CONNECTED') {
      reportStop(
        'D2 netns isolation: STOP -- the HOST was able to connect to a loopback port bound INSIDE the sandbox AND read back this run\'s own per-run token, confirmed against a working positive control on an unrelated unsandboxed listener (port 39214, which only rules out a broken connect mechanism, not an unrelated listener on THIS port -- the token is what rules that out here). This is a REAL, OPEN network exposure -- report immediately, do not silently patch.',
      );
    } else {
      // Only reached for REFUSED/TIMEOUT -- a genuine connect-phase
      // failure (no TCP handshake at all), the one outcome this function
      // treats as actual isolation evidence.
      reportStop(
        `D2 netns isolation: the sandboxed bind() is confined to the sandbox's OWN network namespace -- the host could NOT reach it (${hostConnectOutcome}), confirmed against a working positive control on an unsandboxed listener (which validates the connect mechanism only, not this specific port -- see the token-verification note above for why that distinction matters here). The allowLocalBinding field's value does not change whether bind() succeeds INSIDE the sandbox, but the bound socket is not reachable from outside it, so there is no actual host-facing exposure.`,
      );
    }
  } finally {
    for (const dir of extraDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function printUsage(): void {
  console.log(`Usage: bun scripts/smoke/probe-sdk-sandbox-settings-interaction.ts [--m1] [--m2] [--d2] [--help]

  --m1      Measurement 1 only (settingSources x Options.sandbox matrix, override, failIfUnavailable, allowUnsandboxedCommands)
  --m2      Measurement 2 only (the three ASRT overlays via Options.sandbox.filesystem, native Protected paths, AF_UNIX overlay 1)
  --d2      Layer 2 PR D2's own shipping-path gate (Issue #2359): the REAL buildSandboxOptions, a REAL linked-worktree git fixture,
            and one real SDK session. EXPLICIT-ONLY -- never part of the default (omitted) run. Needs \`git\` on PATH in addition
            to bwrap/curl/python3. Run this before pushing any change to sandbox-options-builder.ts or
            embedded-agent-sandbox-hardening.ts.
  --help    Print this usage and exit 0 without spawning anything.

  Omitted: --m1 and --m2 run (NOT --d2). Zero cost (stub Anthropic API); needs bwrap (able to create an unprivileged user namespace), curl (M1) and python3 (M2) on PATH.`);
}

/** Pure check: which of the required host tools (`bwrap`, `curl`, `python3`) `Bun.which` cannot resolve. */
export function findMissingTools(which: (name: string) => string | null = Bun.which): string[] {
  return ['bwrap', 'curl', 'python3'].filter((name) => which(name) === null);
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

  const missing = findMissingTools();
  if (missing.length > 0) {
    console.error(`HARNESS failure: required tool(s) not found on PATH: ${missing.join(', ')}. Install them before running this probe.`);
    return PROBE_EXIT.HARNESS;
  }
  if (parsed.groups.includes('d2') && Bun.which('git') === null) {
    console.error('HARNESS failure: required tool not found on PATH: git. --d2 needs it for its real linked-worktree fixture.');
    return PROBE_EXIT.HARNESS;
  }

  const server = startStubServer();
  const baseUrl = `http://127.0.0.1:${server.port}`;
  try {
    // Resolved here so that a missing CLI is a harness failure, not a case's query error.
    probeClaudeCodePath();
    if (parsed.groups.includes('m1')) {
      await runM1Matrix(baseUrl);
      await runM1Override(baseUrl);
      await runM1FailIfUnavailable(baseUrl);
      await runM1AllowUnsandboxedCommands(baseUrl);
      await runM1ConflictingScalars(baseUrl);
    }
    if (parsed.groups.includes('m2')) {
      await runM2Overlay1(baseUrl);
      await runM2DefaultFsScope(baseUrl);
      await runM2Overlay2(baseUrl);
      await runM2Overlay3(baseUrl);
      await runM2ProtectedPaths(baseUrl);
    }
    if (parsed.groups.includes('d2')) {
      await runD2(baseUrl);
      await runD2WidenGuardAudit(baseUrl);
      await runD2NetnsIsolationCheck(baseUrl);
      await runD2ScratchDirProtection(baseUrl);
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
