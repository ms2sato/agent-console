import type { AgentDefinition } from '@agent-console/shared';
import { CLAUDE_CODE_AGENT_ID, STARTUP_QUESTION_PATTERNS } from './claude-code.js';

/**
 * Which of an agent's asking patterns mean its start-up question. Claude Code only for the time being; the one
 * place that names the built-in agent for this purpose.
 */
export function startupQuestionPatternsFor(agent: Pick<AgentDefinition, 'id'>): string[] {
  return agent.id === CLAUDE_CODE_AGENT_ID ? [...STARTUP_QUESTION_PATTERNS] : [];
}
