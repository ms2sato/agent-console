/**
 * Carries each agent worker's conversation from one OS account's Claude home to
 * another's, and checks as the receiving account that it arrived
 * (spec: docs/design/shared-orchestrator-session.md, "Carrying the conversation
 * over").
 *
 * No root and no chown: the files are archived as the owning account and
 * extracted as the receiving one, streamed from one process into the other.
 * Either everything is carried and verified, or this throws after removing what
 * it had copied.
 *
 * This runs while the session's lifecycle lock is held, so every process it
 * starts is bounded: a step that exceeds its bound has failed, and its
 * processes are killed.
 */

import {
  discoverElevatedPgid,
  killProcessGroupAsUser,
  runAsUser,
  spawnAsUser,
  type SpawnAsUserResult,
} from './privilege-elevation.js';
import { shellEscape } from './elevation-args.js';
import { FRESH_START_SDK_SESSION_ID, isFreshStartSdkSessionId } from './startup-intent.js';
import {
  CLAUDE_HOME_ASSIGNMENT,
  SCRIPT_END_MARKER,
  resolveConversationTip,
  runMarkedScript,
} from './claude-conversation-tip.js';
import {
  SDK_SESSION_PROBE_ARG,
  parseSdkSessionProbeOutput,
  type SdkSessionProbe,
} from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('conversation-carry-over');

const SCRIPT_TIMEOUT_MS = 30_000;
const COPY_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
/** Bound of each command that kills a timed-out copy's processes. */
const KILL_TIMEOUT_MS = 5_000;

/** A worker's template placeholder through which a resume names the conversation. */
const CONVERSATION_ID_PLACEHOLDER = /\{\{conversationId(:\+[^}]*)?\}\}/;

export class ConversationCarryOverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationCarryOverError';
  }
}

export interface CarryOverWorker {
  id: string;
  type: 'agent' | 'embedded-agent';
  sdkSessionId: string | null;
  agentId: string | null;
  embeddedAgentId: string | null;
}

export interface CarryOverInput {
  workers: CarryOverWorker[];
  fromUsername: string;
  toUsername: string;
  /** The session's worktree: the same for both accounts. */
  cwd: string;
}

export interface CarriedConversations {
  /** The `sdk_session_id` each worker must hold under the receiving account. */
  sdkSessionIds: Map<string, string | null>;
  /** Remove what this run copied from the receiving account. Never throws. */
  remove: () => Promise<void>;
}

export interface ConversationCarryOverDeps {
  /** The `continueTemplate` the worker's next activation will use (after any default-agent fallback). */
  getContinueTemplate: (agentId: string | null) => string | undefined;
  getEmbeddedEngine: (embeddedAgentId: string | null) => 'openai-api' | 'claude-sdk' | undefined;
  /** The same bun binary and entry the embedded-agent worker is spawned with. */
  getEmbeddedProbeCommand: () => { bunPath: string; entryPath: string };
  runAsUserImpl?: typeof runAsUser;
  spawnAsUserImpl?: typeof spawnAsUser;
  timeouts?: {
    /** Each locate, scan, listing, verification and cleanup script. */
    scriptMs?: number;
    /** One archive-and-extract pair. */
    copyMs?: number;
    /** The embedded-agent probe process. */
    probeMs?: number;
  };
}

interface Conversation {
  projectDirName: string;
  sessionId: string;
}

/** The transcript's path relative to a Claude home. */
function transcriptPath(conversation: Conversation): string {
  return `projects/${conversation.projectDirName}/${conversation.sessionId}.jsonl`;
}

export class ConversationCarryOver {
  constructor(private readonly deps: ConversationCarryOverDeps) {}

  private get scriptTimeoutMs(): number {
    return this.deps.timeouts?.scriptMs ?? SCRIPT_TIMEOUT_MS;
  }

  async carry(input: CarryOverInput): Promise<CarriedConversations> {
    const copied: string[] = [];
    const remove = () => this.removeCopied(input.toUsername, copied);
    const sdkSessionIds = new Map<string, string | null>();
    try {
      for (const worker of input.workers) {
        sdkSessionIds.set(worker.id, await this.carryWorker(worker, input, copied));
      }
    } catch (err) {
      await remove();
      throw err;
    }
    return { sdkSessionIds, remove };
  }

  /** Returns the id the worker must hold; appends what it copied to `copied`. */
  private async carryWorker(worker: CarryOverWorker, input: CarryOverInput, copied: string[]): Promise<string | null> {
    const storedId = worker.sdkSessionId;
    const fail = (reason: string) => new ConversationCarryOverError(`worker ${worker.id}: ${reason}`);
    // Already marked to start a new conversation: there is nothing to copy.
    if (isFreshStartSdkSessionId(storedId)) return storedId;

    let engine: 'openai-api' | 'claude-sdk' | 'terminal' = 'terminal';
    if (worker.type === 'embedded-agent') {
      const embeddedEngine = this.deps.getEmbeddedEngine(worker.embeddedAgentId);
      if (!embeddedEngine) throw fail('its agent definition no longer exists');
      // Rebuilt from the transcript the server itself holds.
      if (embeddedEngine === 'openai-api') return storedId;
      // Never spoken to: no conversation.
      if (storedId === null) return null;
      engine = embeddedEngine;
    } else {
      const template = this.deps.getContinueTemplate(worker.agentId);
      if (!template || !CONVERSATION_ID_PLACEHOLDER.test(template)) {
        throw fail("its agent's continue command does not take a conversation id, so the conversation cannot be resumed");
      }
      if (storedId === null) {
        throw fail('it has no recorded conversation id, so the conversation to carry over cannot be determined');
      }
    }

    const tip = await resolveConversationTip({
      storedSessionId: storedId,
      username: input.fromUsername,
      requireClearLinkingVersion: engine === 'terminal',
      timeoutMs: this.scriptTimeoutMs,
      runAsUserImpl: this.deps.runAsUserImpl,
    });
    if (tip.kind === 'failed') throw fail(tip.reason);
    if (tip.kind === 'no-conversation') {
      // An embedded worker's id is reported by a running session, so a missing transcript is a loss.
      if (engine !== 'terminal') throw fail(`the transcript of conversation ${storedId} was not found`);
      return FRESH_START_SDK_SESSION_ID;
    }

    await this.copyConversation(input, tip, copied, fail);

    if (engine === 'terminal') {
      const verdict = await this.probeTerminalSession(input.toUsername, tip);
      if (verdict.probe !== 'found') {
        throw fail(`the copied conversation could not be verified (${verdict.detail ?? verdict.probe})`);
      }
    } else {
      const probe = await this.probeSdkSessionAsAccount(input.toUsername, tip.sessionId, input.cwd);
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
    conversation: Conversation,
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<string[]> {
    const id = conversation.sessionId;
    const transcript = transcriptPath(conversation);
    const script = [
      CLAUDE_HOME_ASSIGNMENT,
      'cd "$H" || exit 3',
      `t=${shellEscape(transcript)}`,
      '[ -r "$t" ] || exit 3',
      'echo "AC_ITEM:$t"',
      `for p in ${shellEscape(`projects/${conversation.projectDirName}/${id}`)} file-history/${id} tasks/${id} todos/${id}*; do`,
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

  /** The members of `items` the receiving account already has; cleanup must leave those alone. */
  private async findExisting(
    username: string,
    items: string[],
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<Set<string>> {
    const script = [
      CLAUDE_HOME_ASSIGNMENT,
      `for p in ${items.map(shellEscape).join(' ')}; do`,
      `  if [ -e "$H/$p" ]; then printf 'AC_EXISTS:%s\\n' "$p"; fi`,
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
    copied: string[],
    fail: (reason: string) => ConversationCarryOverError,
  ): Promise<void> {
    const items = await this.listConversationItems(input.fromUsername, conversation, fail);
    const existing = await this.findExisting(input.toUsername, items, fail);
    // Recorded before the copy, so that a copy cut short is still removed.
    copied.push(...items.filter((item) => !existing.has(item)));

    const archive = [CLAUDE_HOME_ASSIGNMENT, 'cd "$H" || exit 3', `tar -cf - -- ${items.map(shellEscape).join(' ')}`];
    // `-p` keeps the modes of what is archived; the umask covers the directories created on the way.
    const extract = [CLAUDE_HOME_ASSIGNMENT, 'umask 077', 'mkdir -p -- "$H" || exit 3', 'tar -C "$H" -xpf -'];
    const error = await this.pipeBetweenAccounts(
      { username: input.fromUsername, command: archive.join('\n') },
      { username: input.toUsername, command: extract.join('\n') },
    );
    if (error) throw fail(`the conversation could not be copied to the shared account (${error})`);
  }

  /** Stream the first command's stdout into the second's stdin. Returns what went wrong, or null. */
  private async pipeBetweenAccounts(
    from: { username: string; command: string },
    to: { username: string; command: string },
  ): Promise<string | null> {
    const spawn = this.deps.spawnAsUserImpl ?? spawnAsUser;
    const spawned: Array<{ child: SpawnAsUserResult; username: string }> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const killAll = async (): Promise<void> => {
      await Promise.all(spawned.map(({ child, username }) => this.killCopyProcess(child, username)));
    };
    try {
      // Each side gets its own process group, so that a kill reaches `tar` and not only the shell around it.
      const source = spawn({ username: from.username, command: from.command, cwd: '/', newProcessGroup: true });
      spawned.push({ child: source, username: from.username });
      endStdinSafely(source);
      const sink = spawn({ username: to.username, command: to.command, cwd: '/', newProcessGroup: true });
      spawned.push({ child: sink, username: to.username });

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
      const finished = Promise.all([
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
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.deps.timeouts?.copyMs ?? COPY_TIMEOUT_MS);
      });
      const outcome = await Promise.race([finished, deadline]);
      if (outcome === 'timeout') {
        finished.catch(() => {});
        await killAll();
        return 'timed out';
      }
      const [pumpError, sourceExit, sourceErr, sinkExit, sinkErr] = outcome;
      if (sinkExit !== 0) return `extract exit code ${sinkExit}: ${sinkErr.trim().slice(0, 500)}`;
      if (sourceExit !== 0) return `archive exit code ${sourceExit}: ${sourceErr.trim().slice(0, 500)}`;
      return pumpError;
    } catch (err) {
      await killAll();
      return err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Kill one side of a copy with everything it started, and close its stdin.
   * An elevated side's group belongs to that user, so it is signalled as them.
   */
  private async killCopyProcess(child: SpawnAsUserResult, username: string): Promise<void> {
    const { pid } = child.subprocess;
    const options = { timeoutMs: KILL_TIMEOUT_MS, runAsUserImpl: this.deps.runAsUserImpl };
    try {
      if (child.ownsProcessGroup) {
        process.kill(-pid, 'SIGKILL');
      } else if (child.elevatedGroup) {
        const pgid = await discoverElevatedPgid(pid, username, options);
        if (pgid === null) logger.warn({ username, pid }, 'Could not find the process group of a copy process');
        else await killProcessGroupAsUser(pgid, 'SIGKILL', username, options);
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
  }

  /**
   * The terminal counterpart of the SDK's `probeSdkSession`: as the receiving
   * account, the copied transcript is readable, its last line is JSON, and the
   * last line that names a session names this one. No LLM turn.
   */
  async probeTerminalSession(
    username: string,
    conversation: Conversation,
  ): Promise<{ probe: SdkSessionProbe; detail?: string }> {
    const script = [
      CLAUDE_HOME_ASSIGNMENT,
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
  private async probeSdkSessionAsAccount(username: string, sdkSessionId: string, cwd: string): Promise<SdkSessionProbe> {
    const { bunPath, entryPath } = this.deps.getEmbeddedProbeCommand();
    const command = [bunPath, entryPath, SDK_SESSION_PROBE_ARG, sdkSessionId, cwd].map(shellEscape).join(' ');
    const run = this.deps.runAsUserImpl ?? runAsUser;
    // From `/`, so that bun does not pick up configuration files from the worktree.
    const timeoutMs = this.deps.timeouts?.probeMs ?? PROBE_TIMEOUT_MS;
    const result = await run({ username, command, cwd: '/', timeoutMs });
    if (result.timedOut || result.exitCode !== 0) {
      logger.warn({ username, exitCode: result.exitCode, stderr: result.stderr }, 'SDK session probe did not run');
      return 'error';
    }
    return parseSdkSessionProbeOutput(result.stderr);
  }

  private async removeCopied(username: string, items: string[]): Promise<void> {
    if (items.length === 0) return;
    const script = [
      CLAUDE_HOME_ASSIGNMENT,
      `for p in ${items.map(shellEscape).join(' ')}; do`,
      '  rm -rf -- "$H/$p"',
      'done',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n');
    try {
      const result = await runMarkedScript(username, script, this.scriptTimeoutMs, this.deps.runAsUserImpl);
      if (!result.ok) logger.warn({ username, items, reason: result.reason }, 'Could not remove the copied conversation files');
    } catch (err) {
      logger.warn({ username, items, err }, 'Could not remove the copied conversation files');
    }
  }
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
