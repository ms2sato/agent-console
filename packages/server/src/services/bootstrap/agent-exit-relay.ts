/**
 * Carries unexpected agent exits from the session manager to the session keeper. The keeper is made only
 * after the start-up session pass, which can take minutes, and an agent can end during that time (also
 * during the automatic resume that comes before it): until then the latest exit of each worker is held.
 */
import type { AgentExit } from '../worker-manager.js';

export interface UnexpectedAgentExit {
  sessionId: string;
  workerId: string;
  exit: AgentExit;
}

export class AgentExitRelay {
  private listener: ((event: UnexpectedAgentExit) => void) | null = null;
  private readonly held = new Map<string, UnexpectedAgentExit>();
  private closed = false;

  push(event: UnexpectedAgentExit): void {
    if (this.closed) return;
    if (this.listener !== null) this.listener(event);
    else this.held.set(JSON.stringify([event.sessionId, event.workerId]), event);
  }

  /** Hand over the held exits, then every later one, to `listener`. */
  connect(listener: (event: UnexpectedAgentExit) => void): void {
    if (this.closed) return;
    this.listener = listener;
    const held = [...this.held.values()];
    this.held.clear();
    for (const event of held) listener(event);
  }

  /** There is no keeper, or it has stopped: drop what is held and keep nothing more. */
  close(): void {
    this.closed = true;
    this.listener = null;
    this.held.clear();
  }

  /** @internal Exported for testing. */
  heldCount(): number {
    return this.held.size;
  }
}
