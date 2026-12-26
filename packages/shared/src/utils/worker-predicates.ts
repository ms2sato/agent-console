import type { AgentWorker, TerminalWorker, EmbeddedAgentWorker, Worker } from '../schemas/app-server-message.js';

/**
 * Workers backed by a PTY: they take raw terminal input. This predicate is
 * about the DELIVERY MECHANISM (a PTY write), not about which workers may be
 * the target of something the server sends on its own -- a plain terminal is
 * PTY-backed and is never such a target. Use {@link canReceiveNotifications}
 * for that.
 */
export function isPtyBackedWorker(w: Worker): w is AgentWorker | TerminalWorker {
  return w.type === 'agent' || w.type === 'terminal';
}

/**
 * Workers that may be the target of anything the server sends on its own:
 * timer, conditional-wakeup, process and TODO notifications,
 * send_session_message and inbound messages. A plain terminal worker is not
 * one: nothing is typed into it. git-diff workers are excluded too, as they
 * represent no running process. An embedded-agent worker has no PTY; delivery
 * reaches it through EmbeddedAgentWorkerService instead.
 */
export function canReceiveNotifications(w: Worker): w is AgentWorker | EmbeddedAgentWorker {
  return w.type === 'agent' || w.type === 'embedded-agent';
}
