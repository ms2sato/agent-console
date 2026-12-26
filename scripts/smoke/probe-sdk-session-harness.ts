#!/usr/bin/env bun
/**
 * Shared harness for the SDK compaction / resume probes (Issue #1400):
 * `probe-sdk-compaction.ts` and `probe-sdk-resume.ts`. Not an entry point --
 * it has no `main()` and running it directly does nothing.
 *
 * WHY A THIRD FILE (a deliberate, reported deviation from #1400's two-script
 * layout): both probes need the identical live-session harness -- an
 * isolated `CLAUDE_CONFIG_DIR`, the production `spawnClaudeCodeProcess` /
 * `UserMessageQueue`, a `for await` consume loop that NEVER breaks early,
 * and a `getContextUsage()` poll issued from INSIDE that still-live loop
 * body. Copying ~200 lines of that into two scripts is the exact drift
 * vector the reference probe's "import the production functions directly"
 * convention exists to kill; a shared module keeps both probes provably on
 * one methodology. The two flag-selected entry points #1400 specifies are
 * unchanged.
 *
 * THE NEVER-BREAK RULE. `ProbeSession`'s consume loop iterates its `Query`
 * for the whole life of the session and only ever leaves the loop when the
 * stream itself ends (after `close()`, or when the child dies). Breaking a
 * `for await` early on an async generator invokes the generator's own
 * `return()` (`Query extends AsyncGenerator<SDKMessage, void>`), which
 * measurably wedges the transport on every subsequent control request --
 * `scripts/smoke/probe-sdk-h2-transport-settle-negative-control.ts`'s header
 * is the canonical account of that artifact, and reading it is a
 * prerequisite for changing anything in this file. Every `getContextUsage()`
 * poll a turn takes is awaited from inside the loop body (see
 * `pendingAfterResult`), exactly matching `sdk-engine.ts`'s
 * `consumeLoop` -> `handleMessage` -> `handleResult` -> `pollContextUsage`
 * chain.
 *
 * Requirements (same as the H2 probes): a real, authenticated `claude` CLI
 * session for the invoking OS user. These are billable manual tools, not CI
 * gates.
 */

// Resolved via a relative path into packages/embedded-agent's own
// node_modules, not the bare `@anthropic-ai/claude-agent-sdk` specifier:
// this repo's hoisted install does not place this package at the repo root
// (see packages/embedded-agent/package.json's own dependency), and a bare
// specifier from a script under scripts/smoke/ cannot walk up into a sibling
// workspace's node_modules. This is the same package instance sdk-engine.ts
// itself resolves, so the version under test cannot drift.
import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SDKControlGetContextUsageResponse,
  type SpawnedProcess,
  type SpawnOptions,
} from '../../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk';
import { spawnClaudeCodeProcess, UserMessageQueue } from '../../packages/embedded-agent/src/sdk-engine.js';
import { findClaudeCode } from '../../packages/embedded-agent/src/claude-code-resolver.js';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type CompactBoundary = Extract<SDKMessage, { type: 'system'; subtype: 'compact_boundary' }>;
export type ResultMessage = Extract<SDKMessage, { type: 'result' }>;
/**
 * Emitted when the SDK's memory-recall supervisor surfaces content into a
 * turn (Issue #1658). Added alongside `CompactBoundary` as the same shape of
 * capture -- a `system` subtype every consuming probe needs the FULL body
 * of, not just its `type/subtype` label.
 */
export type MemoryRecallMessage = Extract<SDKMessage, { type: 'system'; subtype: 'memory_recall' }>;
/**
 * The session's `system/init` message, kept in FULL (Issue #1726). Its
 * `tools: string[]` and `mcp_servers: { name, status }[]` fields are the
 * observables the declared-MCP / `Task` probe reads, and the label-only
 * `allMessages` trace cannot carry them. Same additive shape as
 * `MemoryRecallMessage` above.
 */
export type SystemInitMessage = Extract<SDKMessage, { type: 'system'; subtype: 'init' }>;
/**
 * One `tool_use` block observed on an `assistant` message (Issue #1726).
 * `parentToolUseId` is non-null when the block was produced INSIDE a
 * subagent started by that tool use (`sdk.d.ts`'s `SDKAssistantMessage`
 * doc) -- which is what lets a probe attribute a tool call to a child
 * rather than to the main thread without reading any prose.
 */
export interface ObservedToolUse {
  name: string;
  id: string;
  parentToolUseId: string | null;
  input: unknown;
}

/** H2 (design doc §5) retry-with-settle, mirroring sdk-engine.ts's constants. */
const SETTLE_DELAY_MS = 500;
const MAX_ATTEMPTS = 6;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let probeClaudeCode: string | undefined;

/**
 * The `claude` a probe runs: `PROBE_CLAUDE_PATH` if set, else the one the
 * production lookup finds. Prints its version the first time. Reads this
 * process's own `HOME` / `PATH`, never a case's disposable ones. No version
 * floor: a probe may measure any CLI.
 */
export function probeClaudeCodePath(): string {
  if (probeClaudeCode !== undefined) return probeClaudeCode;
  const override = process.env.PROBE_CLAUDE_PATH;
  const path = override ? resolve(override) : findClaudeCode();
  if (path === null) throw new Error('No installed claude was found; set PROBE_CLAUDE_PATH');
  const version = execFileSync(path, ['--version'], { cwd: homedir(), encoding: 'utf8', timeout: 5000 }).trim();
  console.log(`Claude Code under test: ${version}`);
  probeClaudeCode = path;
  return path;
}

const isolatedConfigDirs = new Set<string>();
let cleanupInstalled = false;

/**
 * Removes every config dir `isolateClaudeConfigDir` created in this process.
 * Idempotent (`force: true`, and the set is emptied), so a caller's own
 * `finally { rmSync }` and the exit handler can both run. Exported only so
 * the exit handler and the unit test call the same function.
 */
export function cleanupIsolatedConfigDirs(): void {
  for (const dir of isolatedConfigDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort; a leftover temp dir must not mask the run's own result.
    }
  }
  isolatedConfigDirs.clear();
}

function installCleanupOnce(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once('exit', cleanupIsolatedConfigDirs);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const onSignal = (): void => {
      cleanupIsolatedConfigDirs();
      // Restore the default behaviour: drop this handler and re-raise.
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

/**
 * Isolates `CLAUDE_CONFIG_DIR` to a throwaway directory holding ONLY the
 * invoking user's credential file -- no `projects/`, no history, no memory
 * files. Same isolation shape as PR #1349's handoff E2E, and load-bearing
 * for the resume probe: a resumed session must be read back from the SAME
 * isolated directory the original session wrote its transcript into, so the
 * override is set once per probe process and never changed mid-run.
 *
 * The override travels through the child's INHERITED env (production leaves
 * `Options.env` unset, and `SpawnOptions.env` is what the production
 * `spawnClaudeCodeProcess` forwards), so this mutates this process's own env
 * rather than passing an `env` option the real engine never passes.
 * `verifyIsolation()` below turns that inheritance into a checked fact.
 */
export function isolateClaudeConfigDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `probe-sdk-${label}-`));
  isolatedConfigDirs.add(dir);
  installCleanupOnce();
  // The credentials ARE copied, deliberately: the `claude` CLI authenticates
  // from the config dir, so an isolated dir without them cannot log in and no
  // billed turn would run. That makes the dir a secret at rest outside its
  // home, hence the explicit 0600 and the helper-owned cleanup above, which
  // removes every dir this function created on exit and on SIGINT / SIGTERM
  // whether or not the caller removes it. SIGKILL is the residue: nothing
  // runs. There is deliberately no startup sweep of leftover dirs, because
  // deleting a dir another live run owns is worse than the residue.
  const credentials = join(homedir(), '.claude', '.credentials.json');
  if (existsSync(credentials)) {
    const copy = join(dir, '.credentials.json');
    copyFileSync(credentials, copy);
    chmodSync(copy, 0o600);
  }
  process.env.CLAUDE_CONFIG_DIR = dir;
  return dir;
}

/**
 * Session transcript files the isolated config dir has accumulated.
 *
 * A single `throwIfNoEntry` `statSync` (not `existsSync`) guards `projects`
 * itself, matching the `isDirectory()` reasoning `verifyIsolation` applies
 * to the same path (Issue #1788): a regular file at `projects` must read as
 * "no transcripts" rather than crashing `readdirSync` with `ENOTDIR`.
 */
export function transcriptFiles(configDir: string): string[] {
  const projects = join(configDir, 'projects');
  if (!statSync(projects, { throwIfNoEntry: false })?.isDirectory()) return [];
  const out: string[] = [];
  for (const entry of readdirSync(projects)) {
    const sub = join(projects, entry);
    if (!statSync(sub).isDirectory()) continue;
    for (const f of readdirSync(sub)) {
      if (f.endsWith('.jsonl')) out.push(join(sub, f));
    }
  }
  return out;
}

/**
 * Proof (not assertion) that the `CLAUDE_CONFIG_DIR` override actually
 * reached the spawned `claude` child: the child WROTE ITS OWN state into
 * the throwaway directory. If none of these appear, the probe is silently
 * running against the operator's real config dir and every isolation claim
 * in its output would be false -- callers treat that as a hard stop.
 *
 * The predicate is child-created state (`.claude.json`, `projects/`,
 * `sessions/`), NOT the session transcript specifically: a probe item that
 * never spends a turn (P1a reads `getContextUsage()` and nothing else)
 * legitimately produces no `.jsonl` while still proving the override
 * arrived. `files` reports the transcripts separately for the items that do
 * depend on them.
 *
 * TAUTOLOGY WARNING (Issue #1783): this weak form is only valid for a
 * caller that writes NOTHING into `configDir` before the child ever runs.
 * `probe-sdk-declared-mcp-and-task.ts`'s P0 seed and
 * `probe-sdk-mcp-settings-sources.ts`'s U/L seed both write
 * `<configDir>/.claude.json` themselves before any session starts, which
 * makes `.claude.json` present regardless of whether the child honored
 * `CLAUDE_CONFIG_DIR` at all -- the exact failure this predicate exists to
 * catch. A caller that seeds `.claude.json` (or anything else under
 * `configDir`) before running a session MUST use `verifyIsolationStrict`
 * below instead, never this function.
 *
 * `projects` / `sessions` require an actual DIRECTORY at that path, not
 * merely `existsSync` (CodeRabbit Minor, PR #1787): a caller-written regular
 * file at either name would otherwise satisfy this predicate the same way a
 * caller-created `projects/` directory satisfies the tautology above --
 * same reasoning `snapshotIsolationEvidence`'s `sessionsDirExists` already
 * applies below, via a single `throwIfNoEntry` `statSync` to avoid an
 * exists-then-stat TOCTOU. `.claude.json` is exempt: it is expected to be a
 * regular file, not a directory.
 */
export function verifyIsolation(configDir: string): { ok: boolean; files: string[]; evidence: string[] } {
  const evidence: string[] = [];
  if (existsSync(join(configDir, '.claude.json'))) evidence.push('.claude.json');
  for (const dirName of ['projects', 'sessions']) {
    if (statSync(join(configDir, dirName), { throwIfNoEntry: false })?.isDirectory()) evidence.push(dirName);
  }
  return { ok: evidence.length > 0, files: transcriptFiles(configDir), evidence };
}

/**
 * Snapshot of the isolation evidence `verifyIsolationStrict` compares
 * against: a transcript-file COUNT (never presence -- a caller may have
 * already run an earlier session in the same `configDir`) and whether
 * `sessions/` exists yet.
 */
export interface IsolationEvidenceSnapshot {
  transcriptCount: number;
  sessionsDirExists: boolean;
}

export function snapshotIsolationEvidence(configDir: string): IsolationEvidenceSnapshot {
  const sessionsDir = join(configDir, 'sessions');
  return {
    transcriptCount: transcriptFiles(configDir).length,
    // A regular file at this path is not the child-created directory this
    // predicate looks for -- existsSync() alone accepts either (CodeRabbit,
    // PR #1787). A single throwIfNoEntry statSync avoids the
    // exists-then-stat TOCTOU an existsSync()+statSync() pair would have.
    sessionsDirExists: statSync(sessionsDir, { throwIfNoEntry: false })?.isDirectory() === true,
  };
}

export interface StrictIsolationResult {
  ok: boolean;
  before: IsolationEvidenceSnapshot;
  after: IsolationEvidenceSnapshot;
}

/**
 * Strict isolation evidence (Issue #1783, lifted from
 * `probe-sdk-mcp-settings-sources.ts` where it was first built as a
 * per-probe local fix -- Architect ruling, PR #1782, CodeRabbit M3). Use
 * this instead of `verifyIsolation` whenever the caller writes anything
 * (most commonly `<configDir>/.claude.json`, a user-scope MCP seed) into
 * `configDir` before the first session runs: `.claude.json` alone is never
 * evidence here, because a caller that seeds it can produce that exact file
 * without the child ever having touched `CLAUDE_CONFIG_DIR`. The only
 * evidence accepted is something the CHILD produced -- the transcript-file
 * count growing past a `before` snapshot, or a `sessions/` directory newly
 * appearing -- neither of which any known seeding routine in this repo ever
 * writes.
 *
 * `before` must be captured via `snapshotIsolationEvidence(configDir)`
 * BEFORE the caller writes its seed and BEFORE any session runs, so the
 * comparison baseline predates both the seed and the child's own writes.
 */
export function verifyIsolationStrict(configDir: string, before: IsolationEvidenceSnapshot): StrictIsolationResult {
  const after = snapshotIsolationEvidence(configDir);
  const ok = after.transcriptCount > before.transcriptCount || (after.sessionsDirExists && !before.sessionsDirExists);
  return { ok, before, after };
}

export interface TurnOutcome {
  /** Undefined when the turn timed out or the stream died before a `result`. */
  result?: ResultMessage;
  /** Concatenated assistant text emitted during this turn. */
  text: string;
  /** Message `type[/subtype]` labels observed between the prompt push and the turn settling. */
  observed: string[];
  /** `getContextUsage()` polled from INSIDE the live loop body right after `result`. */
  usage?: SDKControlGetContextUsageResponse;
  usageError?: string;
  timedOut: boolean;
  streamError?: string;
}

export interface ProbeSessionOptions {
  options: Options;
  /** Label used in the probe's own console trace. */
  label: string;
  /** Poll `getContextUsage()` after every turn's `result` (default true). */
  pollUsage?: boolean;
}

function messageLabel(m: SDKMessage): string {
  const sub = (m as { subtype?: string }).subtype;
  return sub ? `${m.type}/${sub}` : m.type;
}

/**
 * One live SDK session, driven exactly the way `sdk-engine.ts` drives its
 * own: streaming input via the production `UserMessageQueue`, a consume loop
 * that never breaks early, and per-turn usage polling from inside that loop.
 */
export class ProbeSession {
  readonly q: Query;
  /** Every `claude` child this session's SDK spawned, in spawn order. */
  readonly children: SpawnedProcess[] = [];
  readonly allMessages: string[] = [];
  readonly compactBoundaries: CompactBoundary[] = [];
  readonly memoryRecalls: MemoryRecallMessage[] = [];
  /** The full `system/init` body, or `null` until one arrives (Issue #1726). */
  systemInit: SystemInitMessage | null = null;
  /** Every `tool_use` block seen on `assistant` messages, in order (Issue #1726). */
  readonly toolUses: ObservedToolUse[] = [];
  sessionId: string | null = null;
  streamEnded: 'clean' | 'error' | null = null;
  streamError: string | null = null;

  private readonly queue = new UserMessageQueue();
  private readonly consumePromise: Promise<void>;
  private readonly label: string;
  private readonly pollUsage: boolean;
  private initResolve: (() => void) | null = null;
  private initPromise: Promise<void>;
  private turnSettle: ((o: TurnOutcome) => void) | null = null;
  private turnObserved: string[] = [];
  private turnText = '';

  constructor(opts: ProbeSessionOptions) {
    this.label = opts.label;
    this.pollUsage = opts.pollUsage ?? true;
    this.initPromise = new Promise<void>((resolve) => {
      this.initResolve = resolve;
    });

    // The production spawn function still does the spawning -- this wrapper
    // only records the handle so a probe can kill the real child (P5).
    const captureSpawn = (o: SpawnOptions): SpawnedProcess => {
      const child = spawnClaudeCodeProcess(o);
      this.children.push(child);
      return child;
    };

    this.q = query({
      prompt: this.queue.stream(),
      options: {
        pathToClaudeCodeExecutable: probeClaudeCodePath(),
        ...opts.options,
        spawnClaudeCodeProcess: captureSpawn,
      },
    });
    this.consumePromise = this.consume();
  }

  /**
   * Resolves once the session is answering control requests. Deliberately
   * NOT "wait for `system/init`": that message does not arrive until a turn
   * has been pushed (observed on SDK 0.3.238 -- a session can answer
   * `getContextUsage()` for minutes without ever emitting one), so waiting
   * on it burns the whole timeout on every turn-less item. A control
   * request that answers is the readiness signal that actually matters
   * here.
   */
  async waitForReady(timeoutMs = 60_000): Promise<'init' | 'control' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    let initSeen = false;
    void this.initPromise.then(() => {
      initSeen = true;
    });
    while (Date.now() < deadline) {
      if (initSeen) return 'init';
      try {
        await this.q.getContextUsage();
        return 'control';
      } catch {
        await sleep(1000);
      }
    }
    return 'timeout';
  }

  /**
   * Pushes one user message and settles when its `result` arrives. `text`
   * may be a slash command (`/compact`) -- whether the CLI honors one over
   * streaming input is exactly what P2 measures.
   */
  async runTurn(text: string, timeoutMs = 240_000): Promise<TurnOutcome> {
    this.turnObserved = [];
    this.turnText = '';
    const settled = new Promise<TurnOutcome>((resolve) => {
      this.turnSettle = resolve;
    });
    const prompt: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    };
    this.queue.push(prompt);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<TurnOutcome>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            text: this.turnText,
            observed: [...this.turnObserved],
            timedOut: true,
          }),
        timeoutMs,
      );
    });
    const outcome = await Promise.race([settled, timeout]);
    if (timer) clearTimeout(timer);
    this.turnSettle = null;
    return outcome;
  }

  /**
   * A standalone `getContextUsage()` read, with the same H2 retry-with-settle
   * production uses. Issued from OUTSIDE a loop body (the loop is still live
   * and iterating concurrently) -- used only for reads that must happen
   * without spending a turn, e.g. immediately after `applyFlagSettings()`.
   * Per-turn reads go through the in-loop path instead.
   */
  async readUsage(): Promise<SDKControlGetContextUsageResponse> {
    return pollUsageWithSettle(this.q);
  }

  /**
   * Whether a turn is still awaiting its `result`. The mid-turn-kill probe
   * needs this: a kill that lands after the turn already settled measures
   * an idle kill, and would otherwise be indistinguishable from the case it
   * claims to test.
   */
  get turnInFlight(): boolean {
    return this.turnSettle !== null;
  }

  /** Deliberate teardown; mirrors `sdk-engine.ts`'s `dispose()`. */
  close(): void {
    try {
      this.q.close();
    } catch {
      // Already closed / never fully started -- nothing more to release.
    }
  }

  /** Waits for the consume loop to finish (after `close()` or a child death). */
  async waitForStreamEnd(timeoutMs = 30_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([this.consumePromise, timeout]);
    if (timer) clearTimeout(timer);
  }

  /**
   * The consume loop. It NEVER breaks -- see this file's header. It exits
   * only when the underlying stream ends on its own.
   */
  private async consume(): Promise<void> {
    try {
      for await (const message of this.q) {
        const label = messageLabel(message);
        this.allMessages.push(label);
        this.turnObserved.push(label);

        // `system/init` is NOT the only carrier of the session id, and (as
        // this probe's own P1a run showed) it does not arrive at all until
        // the first turn is pushed -- so take the id from whatever message
        // carries one first.
        const carried = (message as { session_id?: string }).session_id;
        if (carried && !this.sessionId) this.sessionId = carried;
        if (message.type === 'system' && message.subtype === 'init') {
          this.systemInit = message;
          this.initResolve?.();
          this.initResolve = null;
        }
        if (message.type === 'system' && message.subtype === 'compact_boundary') {
          this.compactBoundaries.push(message);
        }
        if (message.type === 'system' && message.subtype === 'memory_recall') {
          this.memoryRecalls.push(message);
        }
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text') this.turnText += block.text;
            // Deduplicated by block id: under `includePartialMessages` the CLI
            // may re-emit a completed block, and a probe counting tool uses
            // must see each call once.
            if (block.type === 'tool_use' && !this.toolUses.some((t) => t.id === block.id)) {
              this.toolUses.push({
                name: block.name,
                id: block.id,
                parentToolUseId: message.parent_tool_use_id,
                input: block.input,
              });
            }
          }
        }
        if (message.type === 'result') {
          // Awaited INSIDE the still-live loop body, exactly as production's
          // handleResult -> pollContextUsage does. Never move this out.
          let usage: SDKControlGetContextUsageResponse | undefined;
          let usageError: string | undefined;
          if (this.pollUsage) {
            try {
              usage = await pollUsageWithSettle(this.q);
            } catch (err) {
              usageError = err instanceof Error ? err.message : String(err);
            }
          }
          const settle = this.turnSettle;
          this.turnSettle = null;
          settle?.({
            result: message,
            text: this.turnText,
            observed: [...this.turnObserved],
            usage,
            usageError,
            timedOut: false,
          });
        }
      }
      this.streamEnded = 'clean';
    } catch (err) {
      this.streamEnded = 'error';
      this.streamError = err instanceof Error ? err.message : String(err);
    }
    // A turn still in flight when the stream ended can never settle on its
    // own -- settle it here rather than leaving the probe hanging.
    const settle = this.turnSettle;
    this.turnSettle = null;
    settle?.({
      text: this.turnText,
      observed: [...this.turnObserved],
      timedOut: false,
      streamError: this.streamError ?? `stream ended (${this.streamEnded}) with a turn in flight`,
    });
    this.initResolve?.();
    this.initResolve = null;
  }

  describe(): string {
    return `[${this.label}] session=${this.sessionId ?? '(none)'} messages=${this.allMessages.length}`;
  }
}

/** H2 retry-with-settle, mirroring `sdk-engine.ts`'s `pollContextUsage`. */
export async function pollUsageWithSettle(q: Query): Promise<SDKControlGetContextUsageResponse> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await q.getContextUsage();
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS) await sleep(SETTLE_DELAY_MS);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * SINGLE WRITER of "this turn produced a usable measurement".
 *
 * A turn that timed out, or whose stream died under it, carries the same
 * SHAPE as one that completed and simply said nothing: empty text, no nonce,
 * no boundary. Every probe verdict in this repo is derived from that shape,
 * so without this predicate an unsettled turn silently becomes an empirical
 * negative -- a write path reported as unwritable, a positive control
 * reported as having answered UNKNOWN, a compaction reported as having lost
 * a value it never saw. Those are not hypothetical: all four shapes existed
 * in these probes until a review found them as one class.
 *
 * The individual guards live at the sites that derive verdicts; what lives
 * here is the DEFINITION, so the four sites cannot drift on what "settled"
 * means.
 */
export function turnSettled(o: TurnOutcome): boolean {
  return o.result !== undefined && !o.timedOut && o.streamError === undefined;
}

/**
 * `null` when the turn is usable; otherwise the reason, phrased for a verdict
 * line. Callers must treat a non-null return as "no measurement available"
 * -- never as a negative measurement.
 */
export function unsettledReason(o: TurnOutcome, what: string): string | null {
  if (turnSettled(o)) return null;
  const why = o.timedOut ? 'timed out' : (o.streamError ?? 'no result message arrived');
  return `${what} did not settle (${why}), so it measured nothing`;
}

/**
 * Uniform per-turn trace line. Every turn a probe logs goes through this, so
 * the pasted evidence shows settledness for EVERY turn rather than for the
 * ones whose call site happened to print it -- which is what lets a reader
 * check the guards never fired, instead of taking the author's word for it.
 */
export function turnLine(label: string, o: TurnOutcome): string {
  return `${label}: result=${o.result?.subtype ?? '(none)'} timedOut=${o.timedOut} streamError=${o.streamError ?? '(none)'} settled=${turnSettled(o)}`;
}

/** Compact one-line rendering of the fields every item in #1400 reads. */
export function usageLine(u: SDKControlGetContextUsageResponse | undefined): string {
  if (!u) return '(no usage)';
  return [
    `isAutoCompactEnabled=${u.isAutoCompactEnabled}`,
    `autoCompactThreshold=${u.autoCompactThreshold ?? '(absent)'}`,
    `totalTokens=${u.totalTokens}`,
    `maxTokens=${u.maxTokens}`,
    `rawMaxTokens=${u.rawMaxTokens}`,
    `percentage=${u.percentage}`,
    `model=${u.model}`,
  ].join(' ');
}

/**
 * Deterministic filler for the pressure items, sized in CHARACTERS so the
 * caller can calibrate chars-per-token from a measured turn. Shared by both
 * probes so their pressure content is identical, and because the obvious
 * hand-rolled version (`while (lines.join('\n').length < chars)`) rebuilds a
 * growing ~170,000-character string on every one of ~2,750 iterations. The
 * running total below is the same shape, minus the quadratic.
 */
export function filler(chars: number, prefix = ''): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; total < chars; i++) {
    const line = `${prefix}${i} ledger entry ${(i * 7919) % 100000} status nominal checksum ${(i * 104729) % 99991}`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

export function nonce(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8).toUpperCase()}${Date.now().toString(36).toUpperCase()}`;
}

export function stamp(): string {
  return new Date().toISOString();
}
