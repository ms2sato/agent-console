/**
 * Whether a terminal agent worker's conversation exists on the agent's side.
 *
 * The console stores a conversation id before the agent has begun the
 * conversation, so the stored id alone says nothing. Callers know only the
 * three answers; which agent can answer, and from what, is decided here.
 */

import { raceWithTimeout } from '../../lib/race-with-timeout.js';
import { createLogger } from '../../lib/logger.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { readAgentWorkerConfigDir, type AgentWorkerConfigDirInput } from '../claude-config-dir.js';
import { resolveConversationTip } from '../claude-conversation-tip.js';
import type { runAsUser } from '../privilege-elevation.js';

const logger = createLogger('conversation-existence');

/** `unknown` covers every case without a certain answer, a failed or slow read included. */
export type ConversationExistence = 'exists' | 'absent' | 'unknown';

export interface ConversationExistenceQuestion {
  agentId: string;
  sessionId: string;
  conversationId: string;
  /** The OS user the worker runs as. */
  username: string;
  /** The session's worktree. */
  cwd: string;
  repositoryEnvVars: Record<string, string>;
}

/** Never rejects. */
export type AskConversationExistence = (question: ConversationExistenceQuestion) => Promise<ConversationExistence>;

export interface ConversationExistenceDeps {
  /** The spawn a terminal agent worker's PTY goes through. */
  spawnPty: AgentWorkerConfigDirInput['spawnPty'];
  runAsUserImpl?: typeof runAsUser;
  /** Bound of the whole question. */
  timeoutMs?: number;
}

const ANSWER_TIMEOUT_MS = 5_000;

/** The reader of a composition that wires none: nothing is read, and nothing changes on its answer. */
export const unknownConversationExistence: AskConversationExistence = async () => 'unknown';

export function createConversationExistenceReader(deps: ConversationExistenceDeps): AskConversationExistence {
  const timeoutMs = deps.timeoutMs ?? ANSWER_TIMEOUT_MS;

  /** Claude Code's own record: the transcript in the config directory the worker would use. */
  const askClaudeCode = async (question: ConversationExistenceQuestion): Promise<ConversationExistence> => {
    const { sessionId, conversationId, username, cwd, repositoryEnvVars } = question;
    const configDir = await readAgentWorkerConfigDir({
      spawnPty: deps.spawnPty,
      sessionId,
      username,
      cwd,
      repositoryEnvVars,
      // The built-in agent's command yields no variables.
      templateEnv: {},
      timeoutMs,
    });
    if (!configDir.ok) {
      logger.warn({ sessionId, reason: configDir.reason }, 'Could not read the agent configuration directory');
      return 'unknown';
    }
    const tip = await resolveConversationTip({
      storedSessionId: conversationId,
      username,
      configDir: configDir.dir,
      timeoutMs,
      runAsUserImpl: deps.runAsUserImpl,
    });
    switch (tip.kind) {
      case 'found':
        return 'exists';
      case 'no-conversation':
        return 'absent';
      case 'failed':
        logger.warn({ sessionId, reason: tip.reason }, 'Could not tell whether the conversation exists');
        return 'unknown';
      default: {
        const _exhaustive: never = tip;
        return _exhaustive;
      }
    }
  };

  return async (question) => {
    if (question.agentId !== CLAUDE_CODE_AGENT_ID) return 'unknown';
    try {
      return await raceWithTimeout(askClaudeCode(question), timeoutMs, 'timed out');
    } catch (err) {
      logger.warn({ sessionId: question.sessionId, err }, 'Could not tell whether the conversation exists');
      return 'unknown';
    }
  };
}
