/**
 * The life of the session keeper within one server run: exits are relayed from before the automatic
 * resume, the keeper is made when the session pass is done, and shutdown ends both, also during the pass.
 * Created only where a keeper can be (a config file, single-user mode, no dry run).
 */
import { AgentExitRelay } from './agent-exit-relay.js';
import type { ManagedSessionKeeper, ManagedSessionRecord } from './managed-session-keeper.js';

export class ManagedSessions {
  readonly relay = new AgentExitRelay();
  private keeper: ManagedSessionKeeper | null = null;
  private stopped = false;

  /** `records` is null when the pass applied no sessions: then there is no keeper. */
  start(
    records: readonly ManagedSessionRecord[] | null,
    create: (records: readonly ManagedSessionRecord[]) => ManagedSessionKeeper,
  ): void {
    if (this.stopped) return;
    if (records === null) {
      this.relay.close();
      return;
    }
    const keeper = create(records);
    this.keeper = keeper;
    this.relay.connect((event) => keeper.handleExit(event));
  }

  getKeeper(): ManagedSessionKeeper | null {
    return this.keeper;
  }

  /** First at shutdown: no waiting start is made afterwards. */
  stop(): void {
    this.stopped = true;
    this.relay.close();
    this.keeper?.stop();
  }
}
