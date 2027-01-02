/**
 * Logs in a fixed form that a terminal agent has waited for a person, so that a log watcher can raise an
 * alarm on a server nobody looks at.
 *
 * One spell per worker, from entering `asking` until the worker leaves `asking`, its terminal ends, or the
 * server shuts down. A warn line per full period of a spell, and one info line when a spell that warned is
 * over. Shutdown logs nothing.
 *
 * See docs/design/session-worker-design.md "Noticing that an agent waits for a person".
 */
import type { AgentActivityState } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('agent-waiting-log');

export const AGENT_WAITING_PERIOD_MS = 5 * 60_000;

const MINUTE_MS = 60_000;

export interface AgentWaitingLogDeps {
  /** The agent of a terminal agent worker; undefined for every other worker. */
  getAgentId: (sessionId: string, workerId: string) => string | undefined;
  /** Time to the first warn line and between the later ones. */
  periodMs?: number;
}

interface Spell {
  sessionId: string;
  agentId: string;
  startedAt: number;
  /** Warn lines logged so far. */
  periods: number;
  timer: ReturnType<typeof setInterval>;
}

export class AgentWaitingLog {
  private readonly spells = new Map<string, Spell>();
  private readonly periodMs: number;
  private disposed = false;

  constructor(private readonly deps: AgentWaitingLogDeps) {
    this.periodMs = deps.periodMs ?? AGENT_WAITING_PERIOD_MS;
  }

  /**
   * Called on every activity state change of a terminal worker. `isStartupQuestion` is read when a line is
   * logged, not now.
   */
  observe(sessionId: string, workerId: string, state: AgentActivityState, isStartupQuestion: () => boolean): void {
    if (state !== 'asking') {
      this.end(workerId, 'state-changed');
      return;
    }
    if (this.disposed || this.spells.has(workerId)) return;
    const agentId = this.deps.getAgentId(sessionId, workerId);
    if (agentId === undefined) return;
    const spell: Spell = {
      sessionId,
      agentId,
      startedAt: Date.now(),
      periods: 0,
      timer: setInterval(() => {
        spell.periods += 1;
        logger.warn(
          {
            event: 'agent_worker_waiting',
            sessionId,
            workerId,
            agentId,
            // From the period count, not the clock: a timer that fires early must not round a minute away.
            minutes: Math.floor((spell.periods * this.periodMs) / MINUTE_MS),
            startupQuestion: isStartupQuestion(),
          },
          'Agent worker waiting for a person',
        );
      }, this.periodMs),
    };
    this.spells.set(workerId, spell);
  }

  /** The worker's terminal ended. */
  cancel(workerId: string): void {
    this.end(workerId, 'terminal-ended');
  }

  /** Server shutdown. Nothing is logged and no timer is armed afterwards. */
  dispose(): void {
    this.disposed = true;
    for (const spell of this.spells.values()) clearInterval(spell.timer);
    this.spells.clear();
  }

  private end(workerId: string, ended: 'state-changed' | 'terminal-ended'): void {
    const spell = this.spells.get(workerId);
    if (!spell) return;
    clearInterval(spell.timer);
    this.spells.delete(workerId);
    if (spell.periods === 0) return;
    const { sessionId, agentId, startedAt } = spell;
    logger.info(
      {
        event: 'agent_worker_waiting_ended',
        sessionId,
        workerId,
        agentId,
        minutes: Math.floor((Date.now() - startedAt) / MINUTE_MS),
        ended,
      },
      'Agent worker no longer waiting',
    );
  }
}
