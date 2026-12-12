/**
 * Carries each agent worker's conversation from one OS account's Claude home to
 * another's, and checks as the receiving account that it arrived
 * (spec: docs/design/shared-orchestrator-session.md, "Carrying the conversation
 * over").
 *
 * No root and no chown: the files are archived as the owning account and
 * extracted as the receiving one, streamed from one process into the other.
 * The receiving side unpacks into a staging directory, refuses anything but
 * plain files and directories of the conversation, and never overwrites.
 * Either everything is carried and verified, or this throws after removing what
 * it had copied.
 *
 * This runs while the session's lifecycle lock is held, so every process it
 * starts is bounded: a step that exceeds its bound has failed, and its
 * processes are killed.
 */

import {
  discoverElevatedPgid,
  isProcessGroupGoneAsUser,
  killProcessGroupAsUser,
  runAsUser,
  spawnAsUser,
  type SpawnAsUserResult,
} from './privilege-elevation.js';
import { shellEscape } from './elevation-args.js';
import { FRESH_START_SDK_SESSION_ID, isFreshStartSdkSessionId } from './startup-intent.js';
import {
  SCRIPT_END_MARKER,
  claudeHomeAssignment,
  findStartedConversations,
  resolveConversationTip,
  runMarkedScript,
  type ConversationTip,
} from './claude-conversation-tip.js';
import { ConversionManifestStore, type CopyRecord, type CopySide } from './conversion-manifest.js';
import { readLiveConversation } from './claude-live-session.js';
import type { ConfigDirResult } from './claude-config-dir.js';
import {
  SDK_SESSION_PROBE_ARG,
  parseSdkSessionProbeOutput,
  type SdkSessionProbe,
} from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { ConversionNotCompletedError, ValidationError } from '../lib/errors.js';

const logger = createLogger('conversation-carry-over');

const SCRIPT_TIMEOUT_MS = 30_000;
const COPY_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
/** Bound of each command that kills a timed-out copy's processes, and of the wait for them to end. */
const KILL_TIMEOUT_MS = 5_000;
const KILL_POLL_MS = 100;

/** A worker's template placeholder through which a resume names the conversation. */
const CONVERSATION_ID_PLACEHOLDER = /\{\{conversationId(:\+[^}]*)?\}\}/;

/** A 4xx, so that the client reads it as a refusal and shows the reason. */
const notCarried = (reason: string) => `The conversation could not be carried over (${reason}). Nothing was converted.`;

/** Decided before the session is paused: the session as it is cannot be converted. */
export class ConversationRefusedError extends ValidationError {
  constructor(reason: string) {
    super(notCarried(reason));
    this.name = 'ConversationRefusedError';
  }
}

/** Carrying over failed: the request was fine and the server could not do it. */
export class ConversationCarryOverError extends ConversionNotCompletedError {
  constructor(reason: string, options: { cause?: unknown } = {}) {
    super(notCarried(reason), options);
    this.name = 'ConversationCarryOverError';
  }
}

export interface CarryOverWorker {
  id: string;
  type: 'agent' | 'embedded-agent';
  sdkSessionId: string | null;
  agentId: string | null;
  embeddedAgentId: string | null;
  /** When the worker was created (ISO 8601). */
  createdAt: string;
  /** What the CLI that was running in the worker recorded for itself; see `readLiveConversations`. */
  liveSessionId?: string;
}

/** Which of the two ways a session runs Claude: a terminal agent's PTY or the embedded subprocess. */
export type ClaudeEngine = 'claude-sdk' | 'terminal';

/** The Claude config directory of each side of a conversion. */
export interface ConfigDirs {
  from: string;
  to: string;
}

/** Only the engines the session's workers need. */
export type ClaudeDirectories = Partial<Record<ClaudeEngine, ConfigDirs>>;

export interface CarryOverInput {
  sessionId: string;
  workers: CarryOverWorker[];
  fromUsername: string;
  toUsername: string;
  /** The session's worktree: the same for both accounts. */
  cwd: string;
  /** See `resolveDirectories`. */
  directories: ClaudeDirectories;
  /** Whether the session's row still names the previous owner, read when asked. */
  isOwnedByPreviousOwner: () => Promise<boolean>;
  /**
   * The window in which a `/clear` could have gone unseen, in epoch
   * milliseconds: after the first, taken before the running CLIs' records were
   * read, and up to the second, when the pause was requested.
   */
  resolvedSince: number;
  resolvedUntil: number;
}

export interface CarriedConversations {
  /** The `sdk_session_id` each worker must hold under the receiving account. */
  sdkSessionIds: Map<string, string | null>;
  /** Remove what this run installed in the receiving account. Never throws. */
  remove: () => Promise<void>;
  /**
   * The conversion stands: drop the staging directories, which are the proof of
   * what this run installed, and the record of it. `remove` can do nothing
   * afterwards. Never throws.
   */
  keep: () => Promise<void>;
}

export interface ConversationCarryOverDeps {
  /** The `continueTemplate` the worker's next activation will use (after any default-agent fallback). */
  getContinueTemplate: (agentId: string | null) => string | undefined;
  getEmbeddedEngine: (embeddedAgentId: string | null) => 'openai-api' | 'claude-sdk' | undefined;
  /** The same bun binary and entry the embedded-agent worker is spawned with. */
  getEmbeddedProbeCommand: () => { bunPath: string; entryPath: string };
  /** The config directory the session's worker of this engine gets under `username`. */
  readConfigDir: (
    engine: ClaudeEngine,
    input: { sessionId: string; username: string; cwd: string },
  ) => Promise<ConfigDirResult>;
  runAsUserImpl?: typeof runAsUser;
  spawnAsUserImpl?: typeof spawnAsUser;
  manifest?: ConversionManifestStore;
  /** Where errors an operator has to act on are logged. */
  logError?: (context: Record<string, unknown>, message: string) => void;
  timeouts?: {
    /** Each locate, scan, listing, verification and cleanup script. */
    scriptMs?: number;
    /** One archive-and-extract pair. */
    copyMs?: number;
    /** The embedded-agent probe process. */
    probeMs?: number;
    /** The wait for a killed copy process and its group to end. */
    killMs?: number;
  };
}

interface Conversation {
  projectDirName: string;
  sessionId: string;
}

/** What one worker needs: the id it keeps as it is, or a conversation to copy. */
type WorkerPlan = {
  worker: CarryOverWorker;
  /** Whether the transcripts were consulted. */
  resolved: boolean;
  /** Set when `resolved`. */
  dirs?: ConfigDirs;
} & ({ copy: null; sdkSessionId: string | null } | { copy: { engine: ClaudeEngine; conversation: Conversation } });

/** One archive unpacked into one staging directory. */
interface Copy {
  /** The receiving config directory, which holds the staging directory and the items. */
  home: string;
  staging: string;
  items: string[];
  /** False once a process of the copy could not be confirmed to have ended. */
  ended: boolean;
}

type CopyId = Pick<CopyRecord, 'sessionId' | 'attemptId' | 'account' | 'staging'>;

interface CopyProcess {
  side: CopySide;
  pid: number;
  /** Its exit is confirmed. */
  ended: boolean;
}

/** What one `carry` has put into the receiving account. */
interface Run {
  sessionId: string;
  attemptId: string;
  account: string;
  copies: Copy[];
}

/** The transcript's path relative to a Claude home. */
function transcriptPath(conversation: Conversation): string {
  return `projects/${conversation.projectDirName}/${conversation.sessionId}.jsonl`;
}

export class ConversationCarryOver {
  private readonly manifest: ConversionManifestStore;

  constructor(private readonly deps: ConversationCarryOverDeps) {
    this.manifest = deps.manifest ?? new ConversionManifestStore();
  }

  private get scriptTimeoutMs(): number {
    return this.deps.timeouts?.scriptMs ?? SCRIPT_TIMEOUT_MS;
  }

  /**
   * Why a terminal agent worker cannot be carried over at all, or null. Needs
   * no process, so it is checked before anything is touched.
   */
  findUncarriableReason(workers: Array<Pick<CarryOverWorker, 'id' | 'type' | 'sdkSessionId' | 'agentId'>>): string | null {
    for (const worker of workers) {
      if (worker.type !== 'agent' || isFreshStartSdkSessionId(worker.sdkSessionId)) continue;
      const template = this.deps.getContinueTemplate(worker.agentId);
      if (!template || !CONVERSATION_ID_PLACEHOLDER.test(template)) {
        return `worker ${worker.id}: its agent's continue command does not take a conversation id, so the conversation cannot be resumed`;
      }
      if (worker.sdkSessionId === null) {
        return `worker ${worker.id}: it has no recorded conversation id, so the conversation to carry over cannot be determined`;
      }
    }
    return null;
  }

  /**
   * Where each side of the conversion keeps what Claude wrote for this session,
   * per engine its workers use. Run before the pause; throws when a directory
   * cannot be told or cannot be copied between.
   */
  async resolveDirectories(input: {
    sessionId: string;
    workers: Array<Pick<CarryOverWorker, 'type' | 'sdkSessionId' | 'embeddedAgentId'>>;
    fromUsername: string;
    toUsername: string;
    cwd: string;
  }): Promise<ClaudeDirectories> {
    const engines = new Set<ClaudeEngine>();
    for (const worker of input.workers) {
      // Marked to start a new conversation: there is nothing to copy.
      if (isFreshStartSdkSessionId(worker.sdkSessionId)) continue;
      if (worker.type === 'agent') engines.add('terminal');
      else if (worker.sdkSessionId !== null && this.deps.getEmbeddedEngine(worker.embeddedAgentId) === 'claude-sdk') {
        engines.add('claude-sdk');
      }
    }

    const directories: ClaudeDirectories = {};
    for (const engine of engines) {
      const from = await this.resolveDirectory(engine, input.fromUsername, input);
      const to = await this.resolveDirectory(engine, input.toUsername, input);
      if (!to.exists) {
        throw new ConversationCarryOverError(`the Claude directory of ${input.toUsername}, ${to.dir}, does not exist`);
      }
      if (!to.owned) {
        throw new ConversationCarryOverError(
          `the Claude directory ${to.dir} does not belong to ${input.toUsername}, the shared account`,
        );
      }
      if (from.dir === to.dir) {
        throw new ConversationCarryOverError(
          `${input.fromUsername} and ${input.toUsername} use the same Claude directory, ${to.dir}`,
        );
      }
      directories[engine] = { from: from.dir, to: to.dir };
    }
    return directories;
  }

  /** `dir` is the physical path when the directory exists. */
  private async resolveDirectory(
    engine: ClaudeEngine,
    username: string,
    input: { sessionId: string; cwd: string },
  ): Promise<{ dir: string; exists: boolean; owned: boolean }> {
    const fail = (reason: string) =>
      new ConversationCarryOverError(`the Claude directory of ${username} could not be determined: ${reason}`);
    const read = await withinBound(
      this.deps.readConfigDir(engine, { sessionId: input.sessionId, username, cwd: input.cwd }),
      this.scriptTimeoutMs,
    ).catch((err: unknown) => {
      throw fail(err instanceof Error ? err.message : String(err));
    });
    if (!read.ok) throw fail(read.reason);
    if (!read.dir.startsWith('/')) throw fail(`CLAUDE_CONFIG_DIR is not an absolute path (${read.dir})`);

    const script = [
      claudeHomeAssignment(read.dir),
      'if [ -d "$H" ]; then',
      `  printf 'AC_PHYSICAL:%s\\n' "$(cd "$H" 2>/dev/null && pwd -P)"`,
      '  if [ -O "$H" ]; then echo AC_OWNED; fi',
      'fi',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n');
    const looked = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
    if (!looked.ok) throw fail(looked.reason);
    const physical = looked.lines.find((line) => line.startsWith('AC_PHYSICAL:'))?.slice('AC_PHYSICAL:'.length);
    return { dir: physical || read.dir, exists: physical !== undefined, owned: looked.lines.includes('AC_OWNED') };
  }

  /**
   * The conversation each running terminal worker's CLI says it is in. Must be
   * called before the session is paused. A worker without an entry is resolved
   * from the transcripts.
   */
  async readLiveConversations(input: {
    workers: Array<{ id: string; ptyPid: number }>;
    username: string;
    cwd: string;
    directories: ClaudeDirectories;
  }): Promise<Map<string, string>> {
    const live = new Map<string, string>();
    const configDir = input.directories.terminal?.from;
    for (const worker of input.workers) {
      if (configDir === undefined) break;
      const record = await readLiveConversation({
        configDir,
        username: input.username,
        ptyPid: worker.ptyPid,
        cwd: input.cwd,
        timeoutMs: this.scriptTimeoutMs,
        runAsUserImpl: this.deps.runAsUserImpl,
      });
      if (record.kind === 'refused') throw new ConversationRefusedError(`worker ${worker.id}: ${record.reason}`);
      if (record.kind === 'elsewhere') {
        throw new ConversationCarryOverError(
          `worker ${worker.id}: its running CLI keeps its files in ${record.found}, ` +
            `while a new session of ${input.username} would use ${record.expected}`,
        );
      }
      if (record.kind === 'live') live.set(worker.id, record.sessionId);
    }
    return live;
  }

  /**
   * Throws `ConversationRefusedError` when a terminal worker's conversation
   * cannot be told. Run before the pause; `carry` resolves again afterwards,
   * when the transcripts no longer change.
   */
  async refuseUnresolvable(
    input: Pick<CarryOverInput, 'sessionId' | 'workers' | 'fromUsername' | 'cwd' | 'directories'>,
  ): Promise<void> {
    await this.refuseWhileEarlierCopyMayRun(input.sessionId);
    for (const worker of input.workers) {
      if (worker.type !== 'agent' || isFreshStartSdkSessionId(worker.sdkSessionId)) continue;
      const tip = await this.resolveWorker(worker, input);
      if (tip.kind !== 'failed') continue;
      const reason = `worker ${worker.id}: ${tip.reason}`;
      throw tip.unreadable ? new ConversationCarryOverError(reason) : new ConversationRefusedError(reason);
    }
  }

  private async resolveWorker(
    worker: CarryOverWorker,
    input: Pick<CarryOverInput, 'workers' | 'fromUsername' | 'cwd' | 'directories'>,
    /** When the pause was requested, for a resolution made after it. */
    ignoreStartedAfter?: number,
  ): Promise<ConversationTip> {
    if (worker.sdkSessionId === null) return { kind: 'failed', reason: 'it has no recorded conversation id' };
    const dirs = input.directories[worker.type === 'agent' ? 'terminal' : 'claude-sdk'];
    if (!dirs) return { kind: 'failed', reason: 'its Claude directory was not determined' };
    return resolveConversationTip({
      configDir: dirs.from,
      storedSessionId: worker.sdkSessionId,
      username: input.fromUsername,
      ...(worker.type === 'agent'
        ? {
            liveSessionId: worker.liveSessionId,
            unexplainedCheck: {
              // What the other workers are accounted for: their stored ids and what their CLIs record.
              otherStoredIds: input.workers
                .filter((other) => other.id !== worker.id)
                .flatMap((other) => [other.sdkSessionId, other.liveSessionId])
                .filter((id): id is string => typeof id === 'string'),
              workerSpawnedAt: worker.createdAt,
              cwd: input.cwd,
            },
          }
        : {}),
      ignoreStartedAfter,
      timeoutMs: this.scriptTimeoutMs,
      runAsUserImpl: this.deps.runAsUserImpl,
    });
  }

  async carry(input: CarryOverInput): Promise<CarriedConversations> {
    const run: Run = { sessionId: input.sessionId, attemptId: crypto.randomUUID(), account: input.toUsername, copies: [] };
    const sdkSessionIds = new Map<string, string | null>();
    // Outside the `try`: its cleanup forgets the record, which must survive a failure to clear it.
    await this.clearLeftovers(input);
    try {
      // Everything is resolved before anything is copied.
      const plans: WorkerPlan[] = [];
      for (const worker of input.workers) plans.push(await this.planWorker(worker, input));
      await this.refuseStartedSince(plans, input);
      for (const plan of plans) sdkSessionIds.set(plan.worker.id, await this.carryPlan(plan, input, run));
    } catch (err) {
      await this.removeRun(run);
      if (err instanceof ConversationCarryOverError) throw err;
      throw new ConversationCarryOverError(err instanceof Error ? err.message : 'unknown error', { cause: err });
    }
    return {
      sdkSessionIds,
      remove: () => this.removeRun(run),
      keep: () => this.keepRun(run),
    };
  }

  private async planWorker(worker: CarryOverWorker, input: CarryOverInput): Promise<WorkerPlan> {
    const storedId = worker.sdkSessionId;
    const fail = (reason: string) => new ConversationCarryOverError(`worker ${worker.id}: ${reason}`);
    const keep = (sdkSessionId: string | null) => ({ worker, resolved: false, copy: null, sdkSessionId });
    // Already marked to start a new conversation: there is nothing to copy.
    if (isFreshStartSdkSessionId(storedId)) return keep(storedId);

    let engine: ClaudeEngine = 'terminal';
    if (worker.type === 'embedded-agent') {
      const embeddedEngine = this.deps.getEmbeddedEngine(worker.embeddedAgentId);
      if (!embeddedEngine) throw fail('its agent definition no longer exists');
      // Rebuilt from the transcript the server itself holds.
      if (embeddedEngine === 'openai-api') return keep(storedId);
      // Never spoken to: no conversation.
      if (storedId === null) return keep(null);
      engine = embeddedEngine;
    } else {
      const reason = this.findUncarriableReason([worker]);
      if (reason !== null) throw new ConversationCarryOverError(reason);
    }

    const tip = await this.resolveWorker(worker, input, input.resolvedUntil);
    if (tip.kind === 'failed') throw fail(tip.reason);
    const dirs = input.directories[engine]!;
    if (tip.kind === 'no-conversation') {
      // A missing transcript of an embedded worker's reported id is a loss.
      if (engine !== 'terminal') throw fail(`the transcript of conversation ${storedId} was not found`);
      return { worker, resolved: true, dirs, copy: null, sdkSessionId: FRESH_START_SDK_SESSION_ID };
    }
    return { worker, resolved: true, dirs, copy: { engine, conversation: tip } };
  }

  /**
   * Refuses when a conversation nobody accounts for was started since the
   * running CLIs were asked which one they are in: a `/clear` in between would
   * otherwise leave the newer one behind. Run while the session is paused.
   */
  private async refuseStartedSince(plans: WorkerPlan[], input: CarryOverInput): Promise<void> {
    const conversations = plans.flatMap((plan) => (plan.copy === null ? [] : [plan.copy.conversation]));
    const sources = new Set(plans.flatMap((plan) => (plan.resolved ? [plan.dirs!.from] : [])));
    for (const configDir of sources) {
      const started = await findStartedConversations({
        username: input.fromUsername,
        configDir,
        projectDirNames: conversations.map((conversation) => conversation.projectDirName),
        cwd: input.cwd,
        since: input.resolvedSince,
        until: input.resolvedUntil,
        explained: new Set(conversations.map((conversation) => conversation.sessionId)),
        timeoutMs: this.scriptTimeoutMs,
        runAsUserImpl: this.deps.runAsUserImpl,
      });
      if (!started.ok) {
        throw new ConversationCarryOverError(`it could not be checked for a conversation started meanwhile (${started.reason})`);
      }
      if (started.ids.length > 0) {
        logger.warn({ sessionId: input.sessionId, ids: started.ids }, 'A conversation was started while the conversion was starting');
        throw new ConversationCarryOverError('the conversation changed while the conversion was starting; retry');
      }
    }
  }

  /** Returns the id the worker must hold; records what it copied in `run`. */
  private async carryPlan(plan: WorkerPlan, input: CarryOverInput, run: Run): Promise<string | null> {
    if (plan.copy === null) return plan.sdkSessionId;
    const { engine, conversation: tip } = plan.copy;
    const fail = (reason: string) => new ConversationCarryOverError(`worker ${plan.worker.id}: ${reason}`);

    const dirs = plan.dirs!;
    await this.copyConversation(input, tip, dirs, run, fail);

    if (engine === 'terminal') {
      const verdict = await this.probeTerminalSession(input.toUsername, dirs.to, tip);
      if (verdict.probe !== 'found') {
        throw fail(`the copied conversation could not be verified (${verdict.detail ?? verdict.probe})`);
      }
    } else {
      const probe = await this.probeSdkSessionAsAccount(input.toUsername, dirs.to, tip.sessionId, input.cwd);
      if (probe !== 'found') {
        throw fail(
          probe === 'not-found'
            ? 'the shared account does not find the copied conversation'
            : 'the check for the copied conversation could not be run as the shared account',
        );
      }
    }
    return tip.sessionId;
  }

  /** Every file and directory of one conversation, relative to the Claude home. */
  private async listConversationItems(
    username: string,
    home: string,
    conversation: Conversation,
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<string[]> {
    const id = shellEscape(conversation.sessionId);
    const transcript = transcriptPath(conversation);
    const script = [
      claudeHomeAssignment(home),
      'cd "$H" || exit 3',
      `t=${shellEscape(transcript)}`,
      '[ -r "$t" ] || exit 3',
      'echo "AC_ITEM:$t"',
      `for p in ${shellEscape(`projects/${conversation.projectDirName}/${conversation.sessionId}`)} file-history/${id} tasks/${id} todos/${id}*; do`,
      '  if [ -e "$p" ]; then echo "AC_ITEM:$p"; fi',
      'done',
      // Shell snapshots live outside the conversation's own directories: only the referenced ones.
      `grep -o 'shell-snapshots/[A-Za-z0-9_.-]*\\.sh' "$t" | sort -u | while IFS= read -r p; do`,
      '  if [ -f "$p" ]; then echo "AC_ITEM:$p"; fi',
      'done',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n');
    const listed = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
    if (!listed.ok) throw fail(`the conversation files could not be listed (${listed.reason})`);
    return listed.lines.filter((line) => line.startsWith('AC_ITEM:')).map((line) => line.slice('AC_ITEM:'.length));
  }

  /**
   * The members of `items` the receiving account already has: anything but an
   * empty directory tree, which can be filled without replacing anything.
   */
  private async findExisting(
    username: string,
    home: string,
    items: string[],
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<Set<string>> {
    const script = [
      claudeHomeAssignment(home),
      `for p in ${items.map(shellEscape).join(' ')}; do`,
      '  t="$H/$p"',
      '  [ -e "$t" ] || [ -L "$t" ] || continue',
      '  if [ -d "$t" ] && [ ! -L "$t" ]; then',
      '    found=$(find "$t" ! -type d -print) || exit 3',
      '    [ -n "$found" ] || continue',
      '  fi',
      `  printf 'AC_EXISTS:%s\\n' "$p"`,
      'done',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n');
    const found = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
    if (!found.ok) throw fail(`the shared account's Claude directory could not be read (${found.reason})`);
    return new Set(
      found.lines.filter((line) => line.startsWith('AC_EXISTS:')).map((line) => line.slice('AC_EXISTS:'.length)),
    );
  }

  private async copyConversation(
    input: CarryOverInput,
    conversation: Conversation,
    dirs: ConfigDirs,
    run: Run,
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<void> {
    const listed = await this.listConversationItems(input.fromUsername, dirs.from, conversation, fail);
    // Two workers can refer to the same shell snapshot.
    const items = listed.filter((item) => !run.copies.some((copy) => copy.home === dirs.to && copy.items.includes(item)));
    if (items.length === 0) return;
    const existing = await this.findExisting(input.toUsername, dirs.to, items, fail);
    if (existing.size > 0) {
      throw fail(`the shared account already has ${[...existing][0]}, which is not overwritten`);
    }
    const copy: Copy = { home: dirs.to, staging: `.ac-carry-${run.attemptId}-${run.copies.length}`, items, ended: true };
    // Before anything is created, for a server that stops during or after the copy.
    await this.manifest.append(
      items.map((item) => ({
        sessionId: run.sessionId,
        attemptId: run.attemptId,
        account: run.account,
        staging: copy.staging,
        home: copy.home,
        path: item,
      })),
    );
    run.copies.push(copy);
    const copyId = { sessionId: run.sessionId, attemptId: run.attemptId, account: run.account, staging: copy.staging };

    const archive = [claudeHomeAssignment(dirs.from), 'cd "$H" || exit 3', `tar -cf - -- ${items.map(shellEscape).join(' ')}`];
    const result = await this.pipeBetweenAccounts(
      { username: input.fromUsername, command: archive.join('\n') },
      { username: input.toUsername, command: extractScript(copy.home, copy.staging, items) },
      // Before any data is passed on, so that nothing is installed by a process that is not recorded.
      (side, pid, abandoned) => this.recordStarted(copyId, side, pid, abandoned),
    );
    const unconfirmed = result.processes.filter((process_) => !process_.ended);
    // Removing under a process that may still be writing would leave files behind unnoticed.
    copy.ended = unconfirmed.length === 0;
    await this.recordEnded(copyId, result.processes);
    if (!copy.ended) await this.recordUnconfirmedStop(run.sessionId, unconfirmed.map((process_) => process_.pid));
    if (result.error === null) return;
    const leftover = copy.ended ? '' : '; a copy process could not be confirmed to have ended, so its files were left in place';
    throw fail(`the conversation could not be copied to the shared account (${result.error}${leftover})`);
  }

  /** Must succeed: a process that is not recorded must not be given anything to write. */
  private async recordStarted(copy: CopyId, side: CopySide, pid: number, abandoned: () => boolean): Promise<void> {
    const startTime = await readProcessStat(pid).then(
      (stat) => stat?.startTime,
      () => undefined,
    );
    // A process killed meanwhile has no start time to read: a record without
    // one would send the next attempt to an administrator.
    if (abandoned()) return;
    await this.manifest.append([{ kind: 'copy-started', ...copy, side, pid, ...(startTime ? { startTime } : {}) }]);
  }

  /** Never throws: a record left open is judged by its process. */
  private async recordEnded(copy: CopyId, processes: CopyProcess[]): Promise<void> {
    try {
      await this.manifest.append(
        processes.filter((process_) => process_.ended).map(({ side }) => ({ kind: 'copy-ended', ...copy, side })),
      );
    } catch (err) {
      logger.warn({ sessionId: copy.sessionId, err }, 'Could not record that a copy process ended');
    }
  }

  private logError(context: Record<string, unknown>, message: string): void {
    if (this.deps.logError) this.deps.logError(context, message);
    else logger.error(context, message);
  }

  /** So that no later attempt takes the copy for one that ended. Never throws. */
  private async recordUnconfirmedStop(sessionId: string, pids: number[]): Promise<void> {
    this.logError(
      {
        sessionId,
        manifestPath: this.manifest.pathOf(sessionId),
        markerPath: this.manifest.stopMarkerPathOf(sessionId),
        pids,
      },
      'A conversation copy process could not be confirmed to have ended; the session cannot be converted until an administrator clears it',
    );
    await this.markStopUnconfirmed(sessionId, pids);
  }

  /** False when the marker file could not be written, which is logged. */
  private async markStopUnconfirmed(sessionId: string, pids: number[]): Promise<boolean> {
    try {
      await this.manifest.markStopUnconfirmed(sessionId, pids);
      return true;
    } catch (err) {
      this.logError({ sessionId, pids, err }, 'Could not record a copy process that was not confirmed to have ended');
      return false;
    }
  }

  private needsAdministrator(sessionId: string): ConversionNotCompletedError {
    return new ConversionNotCompletedError(
      'An earlier attempt to move this session did not stop cleanly. An administrator must confirm that no copy is still ' +
        `running for it and then remove only ${this.manifest.stopMarkerPathOf(sessionId)} on the server before it can be moved.`,
    );
  }

  /**
   * A copy is live until its end is confirmed. Refuses, leaving everything as
   * it is, while one of an earlier attempt may be: nothing it wrote may be
   * removed then.
   */
  private async refuseWhileEarlierCopyMayRun(sessionId: string): Promise<void> {
    // A kill that was not confirmed says nothing about what the process had started.
    if (await this.manifest.isStopUnconfirmed(sessionId)) throw this.needsAdministrator(sessionId);

    const records = await this.manifest.readCopyRecords(sessionId);
    const key = (record: CopyRecord & { side: CopySide }) => `${record.attemptId}\n${record.staging}\n${record.side}`;
    const closed = new Set(records.filter((record) => record.kind !== 'copy-started').map(key));
    const open = records.filter((record) => record.kind === 'copy-started').filter((record) => !closed.has(key(record)));

    const unusable = open.filter((record) => !record.pid || record.pid <= 1 || !record.startTime);
    if (unusable.length > 0) {
      await this.handToAdministrator(sessionId, unusable);
      throw this.needsAdministrator(sessionId);
    }
    for (const { pid, startTime } of open) {
      if (await isStillRunning(pid!, startTime!)) {
        throw new ConversionNotCompletedError('An earlier attempt to move this session is still copying. Retry later.');
      }
    }
  }

  /**
   * Copies the record cannot judge become the marker file's question, so that
   * removing that one file answers it. Without the marker the records stay as
   * they are. Never throws.
   */
  private async handToAdministrator(
    sessionId: string,
    copies: Array<CopyRecord & { kind: 'copy-started' }>,
  ): Promise<void> {
    const pids = copies.flatMap((record) => (record.pid ? [record.pid] : []));
    if (!(await this.markStopUnconfirmed(sessionId, pids))) return;
    try {
      await this.manifest.append(
        copies.map(({ attemptId, account, staging, side }) => ({
          kind: 'copy-handed-over',
          sessionId,
          attemptId,
          account,
          staging,
          side,
        })),
      );
    } catch (err) {
      this.logError({ sessionId, pids, err }, 'Could not record a copy that was handed to an administrator');
    }
  }

  /**
   * What an attempt that never finished left, as far as its record and staging
   * directories tell. Once the session belongs to the receiving account, what
   * was installed there is its live conversation: only staging goes.
   */
  private async clearLeftovers({ sessionId, isOwnedByPreviousOwner }: CarryOverInput): Promise<void> {
    await this.refuseWhileEarlierCopyMayRun(sessionId);
    const entries = await this.manifest.read(sessionId);
    if (entries.length === 0) return;
    const copies = new Map<string, { account: string; copy: Copy }>();
    for (const entry of entries) {
      const key = `${entry.account}\n${entry.home}\n${entry.staging}`;
      const known = copies.get(key) ?? {
        account: entry.account,
        copy: { home: entry.home, staging: entry.staging, items: [], ended: true },
      };
      known.copy.items.push(entry.path);
      copies.set(key, known);
    }
    let cleared = true;
    for (const { account, copy } of copies.values()) {
      // Asked per copy, right before what it decides.
      const script = (await isOwnedByPreviousOwner())
        ? uninstallScript(copy.home, copy.staging, copy.items)
        : dropStagingScript(copy.home, [copy.staging]);
      cleared = (await this.runAsReceiver(account, script)) && cleared;
    }
    if (!cleared) throw new ConversationCarryOverError('what an earlier attempt left in the shared account could not be removed');
    await this.forgetManifest(sessionId);
  }

  private async removeRun(run: Run): Promise<void> {
    // Cleanup never runs beside a copy that may still be writing; the record stays.
    if (run.copies.some((copy) => !copy.ended)) return;
    let cleared = true;
    for (const copy of run.copies) {
      cleared = (await this.runAsReceiver(run.account, uninstallScript(copy.home, copy.staging, copy.items))) && cleared;
    }
    if (cleared) await this.forgetManifest(run.sessionId);
  }

  private async keepRun(run: Run): Promise<void> {
    await this.dropStaging(run);
    await this.forgetManifest(run.sessionId);
  }

  private async dropStaging(run: Run): Promise<void> {
    for (const home of new Set(run.copies.map((copy) => copy.home))) {
      const staging = run.copies.filter((copy) => copy.home === home).map((copy) => copy.staging);
      await this.runAsReceiver(run.account, dropStagingScript(home, staging));
    }
  }

  /** True when the script completed. Never throws. */
  private async runAsReceiver(username: string, script: string): Promise<boolean> {
    try {
      const result = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
      if (!result.ok) logger.warn({ username, reason: result.reason }, 'Could not clean up copied conversation files');
      return result.ok;
    } catch (err) {
      logger.warn({ username, err }, 'Could not clean up copied conversation files');
      return false;
    }
  }

  private async forgetManifest(sessionId: string): Promise<void> {
    try {
      await this.manifest.delete(sessionId);
    } catch (err) {
      logger.warn({ sessionId, err }, 'Could not remove the conversion manifest');
    }
  }

  /**
   * Stream the first command's stdout into the second's stdin. Returns null on
   * success. `onSpawned` is awaited for each side before any data is passed
   * on. The one deadline covers that registration and the stream: once it has
   * passed, nothing more is spawned or passed on, however late a registration
   * returns. `processes` says, for each one spawned, whether it is known to
   * have ended.
   */
  private async pipeBetweenAccounts(
    from: { username: string; command: string },
    to: { username: string; command: string },
    onSpawned: (side: CopySide, pid: number, abandoned: () => boolean) => Promise<void>,
  ): Promise<{ error: string | null; processes: CopyProcess[] }> {
    const spawn = this.deps.spawnAsUserImpl ?? spawnAsUser;
    const spawned: Array<{ child: SpawnAsUserResult; username: string; side: CopySide }> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const processes = (ended: boolean[]): CopyProcess[] =>
      spawned.map(({ child, side }, i) => ({ side, pid: child.subprocess.pid, ended: ended[i]! }));
    /** Kills every process and says which are confirmed gone. */
    const killAll = async (): Promise<CopyProcess[]> =>
      processes(await Promise.all(spawned.map(({ child, username }) => this.killCopyProcess(child, username))));
    let abandoned = false;
    const isAbandoned = () => abandoned;
    const transfer = async (): Promise<{ error: string | null; processes: CopyProcess[] }> => {
      // Each side gets its own process group, so that a kill reaches `tar` and not only the shell around it.
      const source = spawn({ username: from.username, command: from.command, cwd: '/', newProcessGroup: true });
      spawned.push({ child: source, username: from.username, side: 'archive' });
      endStdinSafely(source);
      await onSpawned('archive', source.subprocess.pid, isAbandoned);
      if (abandoned) return timedOut();
      const sink = spawn({ username: to.username, command: to.command, cwd: '/', newProcessGroup: true });
      spawned.push({ child: sink, username: to.username, side: 'extract' });
      await onSpawned('extract', sink.subprocess.pid, isAbandoned);
      if (abandoned) return timedOut();

      const pump = async (): Promise<void> => {
        const reader = source.subprocess.stdout.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await sink.stdin.write(value);
            await sink.stdin.flush();
          }
        } catch (err) {
          // Nothing reads the archive any more: close it, so that the archiving side ends.
          await reader.cancel();
          throw err;
        } finally {
          await sink.stdin.end();
        }
      };
      const [pumpError, sourceExit, sourceErr, sinkExit, sinkErr] = await Promise.all([
        pump().then(
          () => null,
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        ),
        source.subprocess.exited,
        new Response(source.subprocess.stderr).text(),
        sink.subprocess.exited,
        new Response(sink.subprocess.stderr).text(),
        new Response(sink.subprocess.stdout).text(),
      ]);
      // Both processes have exited by here.
      const exited = processes(spawned.map(() => true));
      const failure = (error: string) => ({ error, processes: exited });
      if (sinkExit !== 0) return failure(`extract exit code ${sinkExit}: ${sinkErr.trim().slice(0, 500)}`);
      if (sourceExit !== 0) return failure(`archive exit code ${sourceExit}: ${sourceErr.trim().slice(0, 500)}`);
      return pumpError === null ? { error: null, processes: exited } : failure(pumpError);
    };
    /** What the abandoned transfer returns; nobody reads it. */
    const timedOut = () => ({ error: 'timed out', processes: [] });
    try {
      const running = transfer();
      // It may still fail after the deadline, when nothing awaits it any more.
      running.catch(() => {});
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          abandoned = true;
          resolve('timeout');
        }, this.deps.timeouts?.copyMs ?? COPY_TIMEOUT_MS);
      });
      const outcome = await Promise.race([running, deadline]);
      return outcome === 'timeout' ? { error: 'timed out', processes: await killAll() } : outcome;
    } catch (err) {
      const killed = await killAll();
      return { error: err instanceof Error ? err.message : String(err), processes: killed };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Kill one side of a copy with everything it started, and close its stdin.
   * An elevated side's group belongs to that user, so it is signalled as them.
   * Resolves true once the process and its group are confirmed gone.
   */
  private async killCopyProcess(child: SpawnAsUserResult, username: string): Promise<boolean> {
    const { pid } = child.subprocess;
    // The wrapper does not end before what it runs.
    if (child.subprocess.exitCode !== null) return true;
    const killMs = this.deps.timeouts?.killMs ?? KILL_TIMEOUT_MS;
    const options = { timeoutMs: killMs, runAsUserImpl: this.deps.runAsUserImpl };
    let groupId: number | null = null;
    try {
      if (child.ownsProcessGroup) {
        groupId = pid;
        process.kill(-pid, 'SIGKILL');
      } else if (child.elevatedGroup) {
        groupId = await discoverElevatedPgid(pid, username, options);
        if (groupId === null) logger.warn({ username, pid }, 'Could not find the process group of a copy process');
        else await killProcessGroupAsUser(groupId, 'SIGKILL', username, options);
      }
    } catch (err) {
      // ESRCH: the whole group had already ended.
      if ((err as { code?: string }).code !== 'ESRCH') logger.warn({ username, pid, err }, 'Failed to kill a copy process group');
    }
    try {
      child.subprocess.kill(9);
    } catch (err) {
      logger.warn({ username, pid, err }, 'Failed to kill a copy process');
    }
    endStdinSafely(child);

    const deadline = Date.now() + killMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      child.subprocess.exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), killMs);
      }),
    ]);
    clearTimeout(timer);
    if (!exited || groupId === null) return false;
    while (await this.isGroupAlive(child, groupId, username, options)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, KILL_POLL_MS));
    }
    return true;
  }

  private async isGroupAlive(
    child: SpawnAsUserResult,
    groupId: number,
    username: string,
    options: { timeoutMs: number; runAsUserImpl?: typeof runAsUser },
  ): Promise<boolean> {
    if (!child.ownsProcessGroup) return !(await isProcessGroupGoneAsUser(groupId, username, options));
    try {
      process.kill(-groupId, 0);
      return true;
    } catch (err) {
      return (err as { code?: string }).code !== 'ESRCH';
    }
  }

  /**
   * The terminal counterpart of the SDK's `probeSdkSession`: as the receiving
   * account, the copied transcript is readable, its last line is JSON, and the
   * last line that names a session names this one. No LLM turn.
   */
  async probeTerminalSession(
    username: string,
    home: string,
    conversation: Conversation,
  ): Promise<{ probe: SdkSessionProbe; detail?: string }> {
    const script = [
      claudeHomeAssignment(home),
      `t="$H/"${shellEscape(transcriptPath(conversation))}`,
      'if [ ! -e "$t" ]; then echo AC_ABSENT; else',
      '  [ -r "$t" ] || exit 3',
      `  printf 'AC_LAST:'; grep -v '^[[:space:]]*$' "$t" | tail -n 1; echo`,
      `  grep -F '"sessionId":' "$t" | tail -n 20 | while IFS= read -r line; do printf 'AC_ID:%s\\n' "$line"; done`,
      'fi',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n');
    const result = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
    if (!result.ok) return { probe: 'error', detail: `it could not be read: ${result.reason}` };
    if (result.lines.includes('AC_ABSENT')) return { probe: 'not-found', detail: 'the file is not there' };

    const last = result.lines.find((line) => line.startsWith('AC_LAST:'))?.slice('AC_LAST:'.length) ?? '';
    if (parseJsonObject(last) === null) return { probe: 'error', detail: 'its last line is not a complete entry' };
    const ids = result.lines
      .filter((line) => line.startsWith('AC_ID:'))
      .map((line) => parseJsonObject(line.slice('AC_ID:'.length))?.sessionId)
      .filter((id) => typeof id === 'string');
    if (ids.at(-1) !== conversation.sessionId) {
      return { probe: 'error', detail: 'it does not belong to the expected conversation' };
    }
    return { probe: 'found' };
  }

  /** `probeSdkSession`, run by the embedded-agent entry as the receiving account. */
  private async probeSdkSessionAsAccount(
    username: string,
    configDir: string,
    sdkSessionId: string,
    cwd: string,
  ): Promise<SdkSessionProbe> {
    const { bunPath, entryPath } = this.deps.getEmbeddedProbeCommand();
    const command = [bunPath, entryPath, SDK_SESSION_PROBE_ARG, sdkSessionId, cwd].map(shellEscape).join(' ');
    const run = this.deps.runAsUserImpl ?? runAsUser;
    // From `/`, so that bun does not pick up configuration files from the worktree.
    const timeoutMs = this.deps.timeouts?.probeMs ?? PROBE_TIMEOUT_MS;
    const result = await run({ username, command, cwd: '/', env: { CLAUDE_CONFIG_DIR: configDir }, timeoutMs });
    if (result.timedOut || result.exitCode !== 0) {
      logger.warn({ username, exitCode: result.exitCode, stderr: result.stderr }, 'SDK session probe did not run');
      return 'error';
    }
    return parseSdkSessionProbeOutput(result.stderr);
  }
}

async function withinBound<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Defines `ac_plain <path relative to the home>`: false when a directory above
 * that path, below the home itself, is a symbolic link. Nothing is installed or
 * removed through one, as it can lead anywhere.
 */
const PLAIN_ANCESTORS_FUNCTION =
  'ac_plain() { r=$1; a=$H; while :; do case "$r" in */*) ;; *) return 0 ;; esac; a="$a/${r%%/*}"; r=${r#*/}; [ ! -L "$a" ] || return 1; done; }';

/** Null when there is no process with that id. Throws when that cannot be told. */
async function readProcessStat(pid: number): Promise<{ state: string; startTime: string } | null> {
  let stat: string;
  try {
    stat = await Bun.file(`/proc/${pid}/stat`).text();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw err;
  }
  // The fields after the command name, which may itself hold spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state: fields[0]!, startTime: fields[19]! };
}

/** Whether the process recorded as `pid` with `startTime` is alive. Unknown counts as alive. */
async function isStillRunning(pid: number, startTime: string): Promise<boolean> {
  try {
    const stat = await readProcessStat(pid);
    // A zombie runs nothing.
    return stat !== null && stat.startTime === startTime && stat.state !== 'Z';
  } catch (err) {
    logger.warn({ pid, err }, 'Could not tell whether a copy process is still running');
    return true;
  }
}

function dropStagingScript(home: string, staging: string[]): string {
  return [
    claudeHomeAssignment(home),
    `for s in ${staging.map(shellEscape).join(' ')}; do rm -rf -- "$H/$s"; done`,
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

/**
 * Unpack the archive on stdin into a fresh staging directory, refuse everything
 * but singly-linked regular files and directories inside `items`, then put each
 * item in place without ever replacing anything: directories are created, and
 * every file is linked from the staging directory with `link`, which fails when
 * the name is taken (also by a directory, where `ln` would link inside it). The
 * staging directory is left: a destination that is the same file as its staging
 * counterpart is what this copy installed (`uninstallScript`). `-p` keeps the
 * archived modes; the umask covers the directories created on the way.
 */
function extractScript(home: string, staging: string, items: string[]): string {
  const patterns = items.flatMap((item) => [shellEscape(item), `${shellEscape(item)}/*`]).join('|');
  return [
    claudeHomeAssignment(home),
    'umask 077',
    'mkdir -p -- "$H" || exit 3',
    `S="$H/"${shellEscape(staging)}`,
    'mkdir -- "$S" || exit 3',
    // tar strips a leading "/" and carries on, so its messages are read too.
    'messages=$(LC_ALL=C tar -C "$S" -xpf - 2>&1) || { printf \'%s\\n\' "$messages" >&2; exit 4; }',
    'case "$messages" in *"Removing leading"*) printf \'refused entry: %s\\n\' "$messages" >&2; exit 5 ;; esac',
    'bad=$(find "$S" -mindepth 1 \\( \\( ! -type d ! -type f \\) -o \\( -type f ! -links 1 \\) \\) -print) || exit 3',
    '[ -z "$bad" ] || { printf \'refused entry (a link or a special file): %s\\n\' "$bad" >&2; exit 5; }',
    'find "$S" -type f | while IFS= read -r f; do',
    `  case "\${f#"$S"/}" in ${patterns}) ;; *) printf 'refused entry outside the conversation: %s\\n' "$f" >&2; exit 5 ;; esac`,
    'done || exit 5',
    PLAIN_ANCESTORS_FUNCTION,
    // All of them first, so that a refusal installs nothing.
    `for p in ${items.map(shellEscape).join(' ')}; do`,
    // `ac_plain` leaves the link it stopped at in `a`.
    '  ac_plain "$p" || { printf \'refused destination: %s is a symbolic link\\n\' "$a" >&2; exit 6; }',
    'done',
    `for p in ${items.map(shellEscape).join(' ')}; do`,
    '  mkdir -p -- "$(dirname -- "$H/$p")" || exit 3',
    '  if [ -d "$S/$p" ]; then',
    '    ( cd "$S/$p" && find . -type d ) | while IFS= read -r d; do',
    '      t="$H/$p${d#.}"',
    '      [ ! -L "$t" ] || { echo "destination exists: $p" >&2; exit 6; }',
    '      [ -d "$t" ] || mkdir -- "$t" || { echo "destination exists: $p" >&2; exit 6; }',
    '    done || exit 6',
    '    ( cd "$S/$p" && find . -type f ) | while IFS= read -r f; do',
    '      link "$S/$p/$f" "$H/$p${f#.}" || { echo "destination exists: $p${f#.}" >&2; exit 6; }',
    '    done || exit 6',
    '  else',
    '    link "$S/$p" "$H/$p" || { echo "destination exists: $p" >&2; exit 6; }',
    '  fi',
    'done',
  ].join('\n');
}

/**
 * Remove what the copy with this staging directory installed, and the staging
 * directory. A destination is removed only when it is the same file as its
 * staging counterpart, so anything else at a listed path stays; a directory is
 * pruned only when a file of this copy was removed from it.
 */
function uninstallScript(home: string, staging: string, items: string[]): string {
  return [
    claudeHomeAssignment(home),
    PLAIN_ANCESTORS_FUNCTION,
    `S="$H/"${shellEscape(staging)}`,
    'if [ -d "$S" ]; then',
    '  left=0',
    `  for p in ${items.map(shellEscape).join(' ')}; do`,
    '    if [ -d "$S/$p" ]; then',
    // Listed on its own first: in a pipeline a failed `find` would pass for an empty directory.
    '      files=$(cd "$S/$p" && find . -type f) || { left=1; continue; }',
    '      printf \'%s\\n\' "$files" | {',
    '        removed=0; kept=0',
    '        while IFS= read -r f; do',
    '          [ "$S/$p/$f" -ef "$H/$p/$f" ] || continue',
    '          if ac_plain "$p/${f#./}"; then rm -f -- "$H/$p/$f" || exit 3; removed=1; else kept=1; fi',
    '        done',
    // `rmdir` refuses a directory that still holds something.
    '        if [ "$removed" -eq 1 ] && ac_plain "$p/."; then find "$H/$p" -depth -type d -exec rmdir -- {} \\; 2>/dev/null; fi',
    '        [ "$kept" -eq 0 ]',
    '      } || left=1',
    '    elif [ "$S/$p" -ef "$H/$p" ]; then',
    '      if ac_plain "$p"; then rm -f -- "$H/$p" || left=1; else left=1; fi',
    '    fi',
    '  done',
    // The staging directory is the proof of what is still to be removed.
    '  [ "$left" -eq 0 ] || exit 3',
    '  rm -rf -- "$S" || exit 3',
    'fi',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Close a spawned process's stdin; an already-closed or broken pipe is not an error. */
function endStdinSafely(child: SpawnAsUserResult): void {
  try {
    void Promise.resolve(child.stdin.end()).catch((err: unknown) => {
      logger.warn({ err }, 'Failed to close a copy process stdin');
    });
  } catch (err) {
    logger.warn({ err }, 'Failed to close a copy process stdin');
  }
}
