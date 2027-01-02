/**
 * When a terminal agent counts as having replied to a message it was sent: PTY
 * output seen after the message's Enter, then no output for a quiet time, with
 * the activity detector not at `asking` at that moment. Spec:
 * docs/design/shared-orchestrator-session.md, "Preparing".
 *
 * The detector's `active` state is not used: it needs a rate of output that a
 * short or fast reply does not reach.
 */

import type { AgentActivityState } from '@agent-console/shared';

/** The silence that ends a reply. */
export const TERMINAL_REPLY_QUIET_MS = 3_000;

/** What of an agent worker the watch reads. */
export interface TerminalReplySource {
  /** Null once the worker's process is gone. */
  readonly pty: unknown;
  readonly activityState: AgentActivityState;
  /** Called on every chunk of output, and once more when the process is gone. */
  readonly postInjectionOutputWaiters: Set<(chunk?: string) => void>;
}

/**
 * Watch for the reply. Call it once the Enter has been written. Returns the
 * function that stops the watch; `onReplied` and `onGone` are called after it
 * has stopped itself.
 */
export function watchTerminalReply(
  worker: TerminalReplySource,
  quietMs: number,
  listeners: { onReplied: () => void; onGone: () => void },
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    worker.postInjectionOutputWaiters.delete(onOutput);
  };
  const onOutput = (): void => {
    clearTimeout(timer);
    if (!worker.pty) {
      stop();
      listeners.onGone();
      return;
    }
    timer = setTimeout(() => {
      // Waiting for an answer is not a reply: the next output starts the quiet time again.
      if (worker.activityState === 'asking') return;
      stop();
      listeners.onReplied();
    }, quietMs);
  };
  worker.postInjectionOutputWaiters.add(onOutput);
  return stop;
}
