/**
 * Which conversation a terminal agent worker is in right now.
 *
 * The stored conversation id is the one the worker was started with; the agent
 * may have moved on inside its own process (`/clear`, `/resume`). Which agent
 * can answer, and from what, is decided here. This module is the only caller of
 * the reader of the CLI's session records.
 */

import { raceWithTimeout } from '../../lib/race-with-timeout.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { readAgentWorkerConfigDir, type AgentWorkerConfigDirInput } from '../claude-config-dir.js';
import { readLiveConversation, type LiveConversation, type ReadLiveConversationInput } from '../claude-live-session.js';
import type { runAsUser } from '../privilege-elevation.js';

export interface CurrentConversationQuestion {
  agentId: string;
  sessionId: string;
  /** The OS user the worker runs as. */
  username: string;
  /** The session's worktree. */
  cwd: string;
  /** Root process of the worker's PTY. */
  ptyPid: number;
  repositoryEnvVars: Record<string, string>;
  /** The worker itself: its configuration directory is kept on it once read. */
  worker: { claudeConfigDir?: string };
  /** Asked before a failed record read is logged, by a caller that asks repeatedly. */
  shouldWarn?: (reason: string) => boolean;
}

export type CurrentConversation =
  | { kind: 'known'; id: string; process: string }
  | {
      kind: 'unknown';
      reason: 'unsupported' | 'no-record' | 'unreadable' | 'elsewhere' | 'refused';
      detail?: string;
    };

/** Never rejects. */
export type AskCurrentConversation = (question: CurrentConversationQuestion) => Promise<CurrentConversation>;

/** Whether an agent's worker can be asked. For any other, nothing is looked up to build a question. */
export function supportsCurrentConversation(agentId: string): boolean {
  return agentId === CLAUDE_CODE_AGENT_ID;
}

/** The reader of a composition that wires none. */
export const unsupportedCurrentConversation: AskCurrentConversation = async () => ({
  kind: 'unknown',
  reason: 'unsupported',
});

/**
 * Claude Code's record of the CLI running in a PTY, for any agent that runs one:
 * no agent gate, and the time bound and configuration directory are the caller's.
 */
export function readClaudeConversationRecord(input: ReadLiveConversationInput): Promise<LiveConversation> {
  return readLiveConversation(input);
}

export interface CurrentConversationDeps {
  /** The spawn a terminal agent worker's PTY goes through. */
  spawnPty: AgentWorkerConfigDirInput['spawnPty'];
  runAsUserImpl?: typeof runAsUser;
  /** Bound of the whole question. */
  timeoutMs?: number;
}

const ANSWER_TIMEOUT_MS = 5_000;

export function createCurrentConversationReader(deps: CurrentConversationDeps): AskCurrentConversation {
  const timeoutMs = deps.timeoutMs ?? ANSWER_TIMEOUT_MS;

  const askClaudeCode = async (question: CurrentConversationQuestion): Promise<CurrentConversation> => {
    const { sessionId, username, cwd, ptyPid, repositoryEnvVars, worker, shouldWarn } = question;
    let configDir = worker.claudeConfigDir;
    if (configDir === undefined) {
      const read = await readAgentWorkerConfigDir({
        spawnPty: deps.spawnPty,
        sessionId,
        username,
        cwd,
        repositoryEnvVars,
        // The built-in agent's command yields no variables.
        templateEnv: {},
        timeoutMs,
      });
      if (!read.ok) return { kind: 'unknown', reason: 'unreadable', detail: read.reason };
      configDir = worker.claudeConfigDir = read.dir;
    }
    const record = await readClaudeConversationRecord({
      username,
      ptyPid,
      cwd,
      configDir,
      timeoutMs,
      runAsUserImpl: deps.runAsUserImpl,
      shouldWarn,
    });
    switch (record.kind) {
      case 'live':
        return { kind: 'known', id: record.sessionId, process: record.process };
      case 'none':
        return record.unreadable === undefined
          ? { kind: 'unknown', reason: 'no-record' }
          : { kind: 'unknown', reason: 'unreadable', detail: record.unreadable };
      case 'elsewhere':
        return { kind: 'unknown', reason: 'elsewhere', detail: record.found };
      case 'refused':
        return { kind: 'unknown', reason: 'refused', detail: record.reason };
      default: {
        const _exhaustive: never = record;
        return _exhaustive;
      }
    }
  };

  return async (question) => {
    if (!supportsCurrentConversation(question.agentId)) return { kind: 'unknown', reason: 'unsupported' };
    try {
      return await raceWithTimeout(askClaudeCode(question), timeoutMs, 'timed out');
    } catch (err) {
      return { kind: 'unknown', reason: 'unreadable', detail: err instanceof Error ? err.message : String(err) };
    }
  };
}
