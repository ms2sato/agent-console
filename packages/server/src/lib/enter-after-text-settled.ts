/**
 * When the Enter of a notice typed into an agent terminal is written: after the text has finished
 * appearing. See docs/design/session-pause-resume.md, "Enter after the text has settled".
 */
import type { AgentActivityState } from '@agent-console/shared';

export interface NotificationEnterTiming {
  /** The Enter is never written sooner than this after the text. */
  minMs: number;
  /** Silence, after visible output, that means the text has settled. */
  quietMs: number;
  /** With no visible output for this long after the text, the Enter is written anyway. */
  noEchoMs: number;
  /** With output never quiet for this long after the first visible output, the Enter is written anyway. */
  echoCapMs: number;
}

export type EnterReason = 'quiet' | 'no-echo' | 'echo-cap' | 'asking-skipped' | 'not-written';

/** CSI, OSC, then ESC + intermediate bytes + one final byte (so `ESC ( B` leaves no `B`). */
const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;
const NOT_VISIBLE = /[\s\x00-\x1f\x7f-\x9f]/g;

export function hasVisibleOutput(chunk: string): boolean {
  return chunk.replace(ESCAPE_SEQUENCES, '').replace(NOT_VISIBLE, '') !== '';
}

export interface EnterAfterTextSettledOptions {
  /** The worker's output waiters: called with each chunk, and with none when its process is gone. */
  waiters: Set<(chunk?: string) => void>;
  timing: NotificationEnterTiming;
  /** True once the terminal that took the text is gone or was replaced. */
  isTerminalGone: () => boolean;
  /** False while nothing may be typed: the session is pausing or being deleted, or the worker is gone. */
  mayWrite: () => boolean;
  activityState: () => AgentActivityState;
  /** Writes the Enter; false when the terminal did not take it. */
  writeEnter: () => boolean;
  log: {
    info: (context: object, message: string) => void;
    warn: (context: object, message: string) => void;
  };
  logContext: { sessionId: string; workerId: string; kind: string; rowId?: string };
  /** Called exactly once, with whether the Enter was written. */
  onDone: (written: boolean) => void;
}

/**
 * Wait for the text just written to settle, then write its Enter. Call it right after the text write.
 * Returns the function that gives the wait up (no Enter, no log line). Once the wait has ended, by
 * either way, no timer and no waiter is left.
 */
export function enterAfterTextSettled(options: EnterAfterTextSettledOptions): () => void {
  const { waiters, timing, log, logContext } = options;
  const writtenAt = Date.now();
  let done = false;
  let sawVisible = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let capTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    done = true;
    clearTimeout(quietTimer);
    clearTimeout(capTimer);
    waiters.delete(onOutput);
  };

  const decide = (reason: 'quiet' | 'no-echo' | 'echo-cap' | 'gone'): void => {
    if (done) return;
    stop();
    let enterReason: EnterReason = 'not-written';
    if (reason !== 'gone' && !options.isTerminalGone() && options.mayWrite()) {
      if (options.activityState() === 'asking') {
        enterReason = 'asking-skipped';
      } else {
        try {
          if (options.writeEnter()) enterReason = reason;
        } catch {
          // The terminal was disposed under us; reported as not written.
        }
      }
    }
    const context = { ...logContext, enterReason, waitMs: Date.now() - writtenAt };
    if (enterReason === 'asking-skipped') {
      log.warn(context, 'Enter not written: the agent is asking a question');
    } else if (enterReason === 'no-echo') {
      log.warn(context, 'Enter written without any visible output after the text');
    } else {
      log.info(context, enterReason === 'not-written' ? 'Enter of a notification was not written' : 'Enter of a notification written');
    }
    options.onDone(enterReason === 'quiet' || enterReason === 'no-echo' || enterReason === 'echo-cap');
  };

  function onOutput(chunk?: string): void {
    if (options.isTerminalGone()) {
      decide('gone');
      return;
    }
    if (chunk === undefined) return;
    if (!sawVisible) {
      if (!hasVisibleOutput(chunk)) return;
      sawVisible = true;
      // The no-echo clock ends here and the echo cap starts.
      clearTimeout(capTimer);
      capTimer = setTimeout(() => decide('echo-cap'), timing.echoCapMs);
    }
    clearTimeout(quietTimer);
    const untilMinimum = writtenAt + timing.minMs - Date.now();
    quietTimer = setTimeout(() => decide('quiet'), Math.max(timing.quietMs, untilMinimum));
  }

  capTimer = setTimeout(() => decide('no-echo'), timing.noEchoMs);
  waiters.add(onOutput);

  return () => {
    if (done) return;
    stop();
    options.onDone(false);
  };
}
