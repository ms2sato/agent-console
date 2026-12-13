/**
 * Orders the saves of a session against the pause or the deletion of it.
 *
 * A pause writes the session row as paused, and a deletion removes the row. A
 * save is an upsert, so one that runs after either write puts the live shape
 * back or recreates the deleted row. Both therefore wait for the saves in
 * flight, then refuse every later one.
 */

import type { InternalSession } from './internal-types.js';
import { SessionDeletingError, SessionPausingError } from '../lib/errors.js';

/** What sealed a session; it decides the error a refused save gets. */
export type SealReason = 'pause' | 'deletion';

export class SessionSaveGate {
  /** Saves in flight, by session id. An entry exists only while it is non-empty. */
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>();

  /**
   * Keyed by the session OBJECT: a resume builds a new one, so the old object
   * (and whoever captured it) stays refused without any per-session state left
   * to clear. A copy passed straight to `persistSession` is therefore not
   * sealed; today's only copy save is covered because `removeWorkerAndPersist`
   * tracks the original first.
   */
  private readonly sealed = new WeakMap<InternalSession, SealReason>();

  /**
   * Run a save of `session` and count it as in flight until it settles. A
   * sealed session rejects, with `SessionPausingError` or
   * `SessionDeletingError` according to what sealed it, and `run` is not
   * called. `run` is invoked, and counted, before this returns.
   */
  track<T>(session: InternalSession, run: () => Promise<T>): Promise<T> {
    const reason = this.sealed.get(session);
    if (reason) {
      const Refusal = reason === 'deletion' ? SessionDeletingError : SessionPausingError;
      return Promise.reject(new Refusal(session.id));
    }

    const running = (async () => run())();
    const saves = this.inFlight.get(session.id) ?? new Set<Promise<unknown>>();
    saves.add(running);
    this.inFlight.set(session.id, saves);
    const settle = () => {
      saves.delete(running);
      if (saves.size === 0) this.inFlight.delete(session.id);
    };
    void running.then(settle, settle);
    return running;
  }

  /**
   * Wait until no save of the session is in flight, including saves started
   * during the wait, then take the snapshot and seal the object in one tick.
   *
   * No timeout: a save that never settles already blocks the caller's own save
   * on the same connection, so a timeout would only turn a hang into a wrong row.
   */
  async sealWhenIdle<T>(session: InternalSession, takeSnapshot: () => T, reason: SealReason = 'pause'): Promise<T> {
    let saves = this.inFlight.get(session.id);
    while (saves) {
      await Promise.allSettled(saves);
      saves = this.inFlight.get(session.id);
    }
    // No await from here on. A snapshot that throws leaves the session unsealed.
    const snapshot = takeSnapshot();
    this.sealed.set(session, reason);
    return snapshot;
  }

  /** Accept saves of this object again (the pause or the deletion failed to write the row). */
  unseal(session: InternalSession): void {
    this.sealed.delete(session);
  }

  /** @internal Exported for testing. Whether anything is held for the session id. */
  hasEntry(sessionId: string): boolean {
    return this.inFlight.has(sessionId);
  }
}
