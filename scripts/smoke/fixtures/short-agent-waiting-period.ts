/**
 * Preloaded (`bun --preload`) into the disposable server of `check-startup-question.ts`: sets the period of
 * the agent-waiting log to 20 s, so that the smoke does not wait ten minutes for two lines. The server has no
 * setting for the period; only the constructor takes one, and this overwrites what it stored.
 */
import { AgentWaitingLog } from '../../../packages/server/src/services/agent-waiting-log.js';

export const SMOKE_AGENT_WAITING_PERIOD_MS = 20_000;

const observe = AgentWaitingLog.prototype.observe;
AgentWaitingLog.prototype.observe = function (this: AgentWaitingLog, ...args: Parameters<typeof observe>) {
  Object.assign(this, { periodMs: SMOKE_AGENT_WAITING_PERIOD_MS });
  observe.apply(this, args);
};
