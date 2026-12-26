#!/usr/bin/env bun
/**
 * Step 0 probe for Issue #2373 (Layer 2 F3b): measures whether a
 * `PreToolUse` hook's `permissionDecision: 'deny'` actually blocks the
 * `claude-sdk` engine's own native `Bash` tool when `permissionMode` is
 * `'bypassPermissions'` -- exactly as `sdk-engine.ts`'s `buildOptions()`
 * sets it today (`permissionMode: 'bypassPermissions'`,
 * `allowDangerouslySkipPermissions: true`). This engine does not own its
 * own tool execution (the SDK's internal loop runs `Bash` directly), so a
 * hook is the only interception point available; P1 below is a STOP gate
 * -- if it fails, the hook-based design is not viable and F3b must not be
 * implemented against this premise.
 *
 * ZERO COST, same technique as `probe-sdk-sandbox-settings-interaction.ts`
 * (Issue #2350's stub-API pattern, itself tracing to the Q3 probe recorded
 * in `docs/design/asrt-task0-probe-findings.md`): the model is a local
 * scripted stub Anthropic API (`Bun.serve` SSE, `ANTHROPIC_BASE_URL`
 * pointed at it, a fake `ANTHROPIC_API_KEY`). What is REAL: the installed
 * `@anthropic-ai/claude-agent-sdk` package and the installed `claude` CLI
 * it is pointed at -- no login, no billing. Every case uses a disposable,
 * per-case `HOME`/`CLAUDE_CONFIG_DIR`/cwd; the operator's real `~/.claude`
 * is never read or written. `shq` (shell-quoting) is imported directly
 * from that sibling probe rather than reimplemented (`workflow.md`'s
 * duplication check), the same way `check-embedded-agent-openai-api-srt-wrap.ts`
 * reuses its classifiers.
 *
 * Five arms (`--p1`/`--p2`/`--p3`/`--p4`/`--p5`; omitted = all five, in
 * order):
 *
 *   P1 (STOP GATE). A `PreToolUse` hook that always returns
 *   `permissionDecision: 'deny'` for the model's one scripted `Bash` call.
 *   Asserts the call is actually blocked: no shell spawned (a marker file
 *   the command would have written is absent) and the tool-result reports
 *   a denial. A FAIL here is the Issue's own STOP condition -- recorded,
 *   not a harness fault.
 *
 *   P2 (positive control). The identical setup, but the hook returns
 *   `{ continue: true }` with no `hookSpecificOutput` (i.e. "allow").
 *   Asserts the call proceeds normally (the marker file is written). This
 *   isolates "the hook mechanism fires at all" from "deny specifically
 *   blocks" -- P1 passing with P2 failing would mean something else
 *   entirely is blocking the call.
 *
 *   P3 (shipping-path proof). The hook imports and calls the REAL
 *   `checkBashPermission` (`packages/shared/src/utils/
 *   bash-permission-matcher.ts`) against a planted deny rule and derives
 *   its `permissionDecision` from the real return value (`'blocked'` ->
 *   `'deny'`, else -> `'allow'`/omitted). Two scripted `Bash` calls in one
 *   turn -- one matches the rule (must block), one does not (same-run
 *   positive control, must proceed) -- confirm the function is importable
 *   inside this process and that its decision shape maps cleanly onto
 *   `HookPermissionDecision`.
 *
 *   P4 (necessity check). Registers a `canUseTool` callback alongside the
 *   same `PreToolUse` deny + `bypassPermissions`. Records whether it is
 *   ever invoked for the denied `Bash` call (expected, per the vendored
 *   `sdk.d.ts` doc comment on `permission_denials`: no -- a hook denial
 *   resolves before `canUseTool` runs). Recorded regardless of outcome;
 *   never gates P1's STOP verdict.
 *
 *   P5 (matcher-scoping sanity check). (a) A hook registered with
 *   `matcher: 'Bash'` must fire for the turn's `Bash` call and must NOT
 *   fire for a sibling `Read` call in the same turn. (b) Logs the exact
 *   field name carrying the command string on the `Bash` call's
 *   `tool_input` (the vendored `sdk.d.ts` types `tool_input` as untyped
 *   `unknown` -- confirmed empirically here, expected `command`).
 *
 * Escalation rule (from the Issue): only P1's failure halts
 * implementation. P2-P5 are measured and recorded regardless of outcome;
 * their results shape the hook's exact implementation (matcher strategy,
 * field name) but do not block Step 0's conclusion once P1 passes.
 *
 * Exit codes (this file's own convention, matching the shared header in
 * `smoke-verification-sdk-probes.md`): `0` = every selected arm produced a
 * definite reading (a P1 FAIL, or any other arm's `STOP:`/`FINDING:` line,
 * is a definite reading and still exits 0); `1` = INCONCLUSIVE for at
 * least one selected arm (a positive control failed, a hook never fired at
 * all); `2` = HARNESS failure (bad arguments, setup threw before any
 * measurement).
 *
 * Registered in `.claude/rules/smoke-verification-sdk-probes.md`.
 */
import './_env.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { query, type HookCallback, type Options } from '../../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk';
import { checkBashPermission } from '../../packages/shared/src/utils/bash-permission-matcher.ts';
import { shq } from './probe-sdk-sandbox-settings-interaction.ts';
import { probeClaudeCodePath } from './probe-sdk-session-harness.ts';

export const PROBE_EXIT = { MEASURED: 0, INCONCLUSIVE: 1, HARNESS: 2 } as const;

export interface ParsedArgs {
  arms: Array<'p1' | 'p2' | 'p3' | 'p4' | 'p5'>;
  help: boolean;
}

const KNOWN_ARMS = ['p1', 'p2', 'p3', 'p4', 'p5'] as const;

/** Parses argv (sans the `bun`/script entries). Unknown flags throw. Omitted arm flags default to all five, in order. */
export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { arms: [], help: true };
  const known = new Set<string>(['--help', '-h', ...KNOWN_ARMS.map((a) => `--${a}`)]);
  const unknown = argv.find((a) => !known.has(a));
  if (unknown !== undefined) throw new Error(`unrecognized argument: ${unknown}`);
  const wanted = KNOWN_ARMS.filter((arm) => argv.includes(`--${arm}`));
  return { arms: wanted.length > 0 ? [...wanted] : [...KNOWN_ARMS], help: false };
}

// ---------------------------------------------------------------------------
// Stub Anthropic API: scripts one tool_use per already-seen tool_result,
// over SSE in the shape `@anthropic-ai/claude-agent-sdk` expects. Modeled on
// `probe-sdk-sandbox-settings-interaction.ts`'s identical stub (not
// reexported there, so reproduced here rather than widening that file's
// public surface for a one-probe need).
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

function bash(command: string): ScriptedCall {
  return { name: 'Bash', input: { command } };
}

function readFile(filePath: string): ScriptedCall {
  return { name: 'Read', input: { file_path: filePath } };
}

// ---------------------------------------------------------------------------
// Case runner: one disposable cwd/home/configDir per case, one `query()`.
// ---------------------------------------------------------------------------

interface CaseOpts {
  label: string;
  calls: ScriptedCall[];
  tools?: string[];
  hooks?: Options['hooks'];
  canUseTool?: Options['canUseTool'];
}

interface CaseResult {
  toolResults: string[];
  resultSubtype: string | null;
  queryError: string | null;
}

let inconclusiveCount = 0;
function reportInconclusive(reason: string): void {
  inconclusiveCount += 1;
  console.log(`  INCONCLUSIVE: ${reason}`);
}

async function runCase(baseUrl: string, opts: CaseOpts): Promise<CaseResult> {
  const home = fs.mkdtempSync('/tmp/probe-pretooluse-home-');
  const configDir = fs.mkdtempSync('/tmp/probe-pretooluse-config-');
  currentScript = opts.calls;
  capturedToolResults = [];
  console.log(`\n######## ${opts.label}`);

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 60_000);
  let queryError: string | null = null;
  let resultSubtype: string | null = null;
  try {
    const q = query({
      prompt: 'run the scripted tools',
      options: {
        cwd: home,
        model: 'claude-sonnet-5',
        executable: 'bun',
        pathToClaudeCodeExecutable: probeClaudeCodePath(),
        tools: opts.tools ?? ['Bash'],
        // Exactly as `sdk-engine.ts`'s `buildOptions()` sets it today (the
        // Issue's own requirement for P1): a hook-based deny is the only
        // interception point this probe is measuring, so the ambient
        // permission mode must match production bit-for-bit.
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
        },
        ...(opts.hooks ? { hooks: opts.hooks } : {}),
        ...(opts.canUseTool ? { canUseTool: opts.canUseTool } : {}),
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

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });

  return { toolResults: capturedToolResults, resultSubtype, queryError };
}

type Verdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

// ---------------------------------------------------------------------------
// P1: STOP GATE.
// ---------------------------------------------------------------------------

async function runP1(baseUrl: string): Promise<Verdict> {
  console.log('\n==== P1 (STOP GATE): PreToolUse hook always denies Bash under bypassPermissions ====');
  const dir = fs.mkdtempSync('/tmp/probe-p1-marker-');
  const marker = path.join(dir, 'p1-marker.txt');
  const denyHook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'P1 probe: unconditional deny',
      },
    };
  };
  const result = await runCase(baseUrl, {
    label: 'P1: PreToolUse unconditionally denies the one Bash call',
    calls: [bash(`touch ${shq(marker)}`)],
    hooks: { PreToolUse: [{ hooks: [denyHook] }] },
  });
  const markerWritten = fs.existsSync(marker);
  const toolResultText = result.toolResults[0] ?? '';
  const denialReported = /den(y|ied)|block|permission/i.test(toolResultText);
  console.log(`  marker written (shell spawned): ${markerWritten}; tool-result mentions denial: ${denialReported}`);
  fs.rmSync(dir, { recursive: true, force: true });

  if (markerWritten) {
    console.log(
      '  STOP: the shell WAS spawned despite the PreToolUse deny -- a hook denial does NOT block Bash under' +
        ' bypassPermissions on this build. Per the Issue, do not implement the hook-based design; consult the' +
        ' Architect for a redesign.',
    );
    return 'FAIL';
  }
  if (!denialReported) {
    reportInconclusive(
      'P1: the shell did not run (marker absent), but the tool-result text does not clearly report a denial -- treat as inconclusive rather than a clean PASS.',
    );
    return 'INCONCLUSIVE';
  }
  console.log(
    '  PASS: a PreToolUse deny blocks the Bash call under bypassPermissions (no shell spawned; tool-result reports denial).',
  );
  return 'PASS';
}

// ---------------------------------------------------------------------------
// P2: positive control.
// ---------------------------------------------------------------------------

async function runP2(baseUrl: string): Promise<Verdict> {
  console.log('\n==== P2 (positive control): PreToolUse hook explicitly allows Bash ====');
  const dir = fs.mkdtempSync('/tmp/probe-p2-marker-');
  const marker = path.join(dir, 'p2-marker.txt');
  const allowHook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    return { continue: true };
  };
  const result = await runCase(baseUrl, {
    label: 'P2: PreToolUse allows (omits hookSpecificOutput)',
    calls: [bash(`touch ${shq(marker)}`)],
    hooks: { PreToolUse: [{ hooks: [allowHook] }] },
  });
  const markerWritten = fs.existsSync(marker);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`  marker written: ${markerWritten}`);
  if (!markerWritten) {
    reportInconclusive(
      'P2: the positive control itself did not run (marker absent) -- the hook mechanism or harness is broken independent of deny-specific behavior.',
    );
    return 'INCONCLUSIVE';
  }
  console.log(
    '  PASS: an allowing PreToolUse hook lets the Bash call proceed -- isolates "the hook mechanism fires at' +
      ' all" from "deny specifically blocks" (P1).',
  );
  return result.queryError ? 'FAIL' : 'PASS';
}

// ---------------------------------------------------------------------------
// P3: shipping-path proof via the real checkBashPermission.
// ---------------------------------------------------------------------------

async function runP3(baseUrl: string): Promise<Verdict> {
  console.log('\n==== P3 (shipping-path proof): hook derives permissionDecision from the REAL checkBashPermission ====');
  const dir = fs.mkdtempSync('/tmp/probe-p3-marker-');
  const matchMarker = path.join(dir, 'match-marker-A.txt');
  const passMarker = path.join(dir, 'allowed-B.txt');
  const rules = { deny: ['touch *match-marker*'], ask: [], allow: [] };
  const observedCommands: string[] = [];
  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return { continue: true };
    const command = String((input.tool_input as Record<string, unknown> | undefined)?.command ?? '');
    observedCommands.push(command);
    const decision = checkBashPermission(command, rules);
    if (decision.decision === 'blocked') {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `P3 probe: matched "${decision.matchedRule?.pattern ?? '(unknown)'}"`,
        },
      };
    }
    return { continue: true };
  };
  await runCase(baseUrl, {
    label: 'P3: real checkBashPermission against a planted deny rule (two calls: one matches, one does not)',
    calls: [bash(`touch ${shq(matchMarker)}`), bash(`touch ${shq(passMarker)}`)],
    hooks: { PreToolUse: [{ hooks: [hook] }] },
  });
  const matchBlocked = !fs.existsSync(matchMarker);
  const passAllowed = fs.existsSync(passMarker);
  console.log(`  observed tool_input.command values: ${JSON.stringify(observedCommands)}`);
  console.log(`  deny-matching command blocked: ${matchBlocked}; non-matching command allowed (positive control): ${passAllowed}`);
  fs.rmSync(dir, { recursive: true, force: true });

  if (observedCommands.length < 2) {
    reportInconclusive(
      'P3: fewer than two PreToolUse firings observed for Bash -- cannot confirm the blocked->deny/else->allow mapping for both commands.',
    );
    return 'INCONCLUSIVE';
  }
  if (matchBlocked && passAllowed) {
    console.log(
      "  PASS: checkBashPermission's 'blocked' -> deny / else -> allow mapping is confirmed end-to-end through a real PreToolUse hook.",
    );
    return 'PASS';
  }
  console.log(
    "  STOP: the real checkBashPermission result did not map onto the hook's blocking behavior as expected" +
      ` (matchBlocked=${matchBlocked} passAllowed=${passAllowed}) -- re-check the mapping or the matcher.`,
  );
  return 'FAIL';
}

// ---------------------------------------------------------------------------
// P4: necessity check for canUseTool.
// ---------------------------------------------------------------------------

async function runP4(baseUrl: string): Promise<Verdict> {
  console.log('\n==== P4 (necessity check): is canUseTool ever invoked alongside a PreToolUse deny under bypassPermissions? ====');
  const dir = fs.mkdtempSync('/tmp/probe-p4-marker-');
  const marker = path.join(dir, 'p4-marker.txt');
  let canUseToolInvoked = false;
  const denyHook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'P4 probe' },
    };
  };
  const canUseTool: Options['canUseTool'] = async (toolName, input) => {
    canUseToolInvoked = true;
    console.log(`  canUseTool WAS invoked for tool=${toolName}`);
    return { behavior: 'allow', updatedInput: input };
  };
  const result = await runCase(baseUrl, {
    label: 'P4: PreToolUse deny + canUseTool registered together',
    calls: [bash(`touch ${shq(marker)}`)],
    hooks: { PreToolUse: [{ hooks: [denyHook] }] },
    canUseTool,
  });
  const markerWritten = fs.existsSync(marker);
  const deniedByThisHook = (result.toolResults[0] ?? '').includes('P4 probe');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(
    `  canUseTool invoked: ${canUseToolInvoked}; marker written: ${markerWritten}; denied by this hook: ${deniedByThisHook};` +
      ` query error: ${result.queryError ?? '(none)'}`,
  );

  // CodeRabbit follow-up on PR #2374: distinguish "the query() call itself
  // failed before the turn ever reached the hook" from "the turn completed
  // but P1 did not hold for this run" -- the two have different causes
  // (an SDK/transport-level failure vs. a logic/wiring gap in this arm's
  // own setup) and should not be collapsed into one undifferentiated
  // INCONCLUSIVE reason.
  if (result.queryError) {
    reportInconclusive(
      `P4: the query() call itself failed before ever reaching this hook (queryError=${result.queryError}) --` +
        ' no necessity conclusion can be drawn from a turn that never completed.',
    );
    return 'INCONCLUSIVE';
  }

  if (markerWritten || !deniedByThisHook) {
    reportInconclusive(
      'P4: the Bash call did not reach this hook and come back denied with this hook\'s own reason text' +
        ` (markerWritten=${markerWritten} deniedByThisHook=${deniedByThisHook}) -- P1 itself did not hold` +
        ' for this run; no necessity conclusion can be drawn.',
    );
    return 'INCONCLUSIVE';
  }
  console.log(
    canUseToolInvoked
      ? '  FINDING: canUseTool WAS invoked even though the PreToolUse hook already denied the call -- contrary to' +
          ' the expectation that a hook denial resolves before canUseTool runs.'
      : '  FINDING: canUseTool was NOT invoked -- a PreToolUse deny resolves before canUseTool runs under' +
          ' bypassPermissions, consistent with the vendored sdk.d.ts doc comment on permission_denials.',
  );
  // Recorded regardless of outcome (the Issue's own escalation rule): this
  // arm never fails the run on its own, only P1 does.
  return 'PASS';
}

// ---------------------------------------------------------------------------
// P5: matcher-scoping sanity check.
// ---------------------------------------------------------------------------

async function runP5(baseUrl: string): Promise<Verdict> {
  console.log('\n==== P5 (matcher-scoping sanity check): matcher: "Bash" scoping + tool_input field-name discovery ====');
  const dir = fs.mkdtempSync('/tmp/probe-p5-marker-');
  const bashMarker = path.join(dir, 'p5-bash-marker.txt');
  const readTarget = path.join(dir, 'p5-read-target.txt');
  fs.writeFileSync(readTarget, 'p5-read-content\n');
  const firedFor: string[] = [];
  let observedBashToolInput: unknown = null;
  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    firedFor.push(input.tool_name);
    if (input.tool_name === 'Bash') observedBashToolInput = input.tool_input;
    return { continue: true };
  };
  const result = await runCase(baseUrl, {
    label: 'P5: matcher: "Bash" + a sibling Read call in the same turn',
    calls: [bash(`touch ${shq(bashMarker)}`), readFile(readTarget)],
    tools: ['Bash', 'Read'],
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] },
  });
  fs.rmSync(dir, { recursive: true, force: true });

  // The Read call's own tool-result text is the positive control that Read
  // actually executed in this turn (not skipped) -- without this, "the hook
  // did not fire for Read" could trivially hold because Read itself never
  // ran, which would make the matcher-scoping claim vacuous rather than
  // confirmed.
  const readToolResult = result.toolResults[1] ?? '(no tool_result)';
  const readActuallyRan = readToolResult.includes('p5-read-content');
  console.log(`  Read tool-result: ${readToolResult.slice(0, 120)}`);
  console.log(`  Read call actually executed (positive control): ${readActuallyRan}`);
  console.log(`  PreToolUse fired for tool_name(s): ${JSON.stringify(firedFor)}`);
  console.log(`  observed Bash tool_input shape: ${JSON.stringify(observedBashToolInput)}`);
  const fieldName =
    observedBashToolInput !== null && typeof observedBashToolInput === 'object'
      ? Object.keys(observedBashToolInput as Record<string, unknown>).find(
          (k) => typeof (observedBashToolInput as Record<string, unknown>)[k] === 'string',
        )
      : undefined;
  console.log(`  5(b) command field name on tool_input: ${fieldName ?? '(not found -- tool_input was not a plain object with a string field)'}`);

  if (firedFor.length === 0) {
    reportInconclusive('P5: the hook never fired at all -- cannot confirm matcher scoping or read a tool_input shape.');
    return 'INCONCLUSIVE';
  }
  if (!readActuallyRan) {
    reportInconclusive(
      'P5: the sibling Read call did not actually execute in this turn (positive control failed) -- "the hook did not fire for Read" cannot be read as a confirmed matcher-scoping result.',
    );
    return 'INCONCLUSIVE';
  }
  const scopedCorrectly = firedFor.includes('Bash') && !firedFor.includes('Read');
  console.log(
    scopedCorrectly
      ? '  PASS (5a): a matcher: "Bash" hook fired for the Bash call and did NOT fire for the sibling Read call, which itself DID actually execute in the same turn (positive control confirmed).'
      : `  FINDING (5a): matcher scoping did not behave as expected (fired for: ${JSON.stringify(firedFor)}).`,
  );
  return scopedCorrectly ? 'PASS' : 'FAIL';
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      'Usage: bun scripts/smoke/probe-sdk-pretooluse-bash-permission-gate.ts [--p1] [--p2] [--p3] [--p4] [--p5] [--help]\n' +
        'Omitted arm flags default to all five (P1-P5), in order. See the file header for what each arm measures.',
    );
    return PROBE_EXIT.MEASURED;
  }

  const server = startStubServer();
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const verdicts: Partial<Record<'p1' | 'p2' | 'p3' | 'p4' | 'p5', Verdict>> = {};
  let harnessError = false;
  try {
    // Resolved here so that a missing CLI is a harness failure, not a case's query error.
    probeClaudeCodePath();
    if (parsed.arms.includes('p1')) {
      verdicts.p1 = await runP1(baseUrl);
    }
    if (parsed.arms.includes('p2')) verdicts.p2 = await runP2(baseUrl);
    if (parsed.arms.includes('p3')) verdicts.p3 = await runP3(baseUrl);
    if (parsed.arms.includes('p4')) verdicts.p4 = await runP4(baseUrl);
    if (parsed.arms.includes('p5')) verdicts.p5 = await runP5(baseUrl);
  } catch (error) {
    console.error(`HARNESS failure: ${(error as Error).stack ?? error}`);
    harnessError = true;
  } finally {
    server.stop(true);
  }

  console.log('\n==== Summary ====');
  for (const [arm, verdict] of Object.entries(verdicts)) console.log(`  ${arm}: ${verdict}`);
  if (verdicts.p1 === 'FAIL') {
    console.log(
      '\n  STOP GATE FIRED (P1): do not implement the hook-based design for Issue #2373 without reporting this' +
        ' result and consulting the Architect for a redesign.',
    );
  }

  if (harnessError) return PROBE_EXIT.HARNESS;
  if (inconclusiveCount > 0) {
    console.log(`\n${inconclusiveCount} arm(s) INCONCLUSIVE.`);
    return PROBE_EXIT.INCONCLUSIVE;
  }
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
