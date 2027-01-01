/**
 * A model of what a terminal shows, built from its output stream. A terminal
 * program repaints only the cells that changed, so what is on the screen cannot
 * be read from the end of the stream.
 *
 * Writes and resizes are queued in order; the terminal library processes them
 * on a timer.
 */

import { Terminal } from '@xterm/headless';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('terminal-screen');

/** How many rows, ending at the last non-empty one, {@link TerminalScreen.readTail} reads. */
export const SCREEN_TAIL_ROWS = 12;

export interface TerminalSize {
  cols: number;
  rows: number;
}

export class TerminalScreen {
  /** Null once disposed. */
  private terminal: Terminal | null;
  private refusedWriteLogged = false;

  constructor({ cols, rows }: TerminalSize) {
    // `buffer` is a proposed API of the library.
    this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  }

  write(data: string): void {
    try {
      this.terminal?.write(data);
    } catch (err) {
      // The library refuses a write while too much is pending. The data is
      // missing from the screen until the program repaints.
      this.logRefusedWrite(err);
    }
  }

  resize(cols: number, rows: number): void {
    this.afterPendingWrites((terminal) => terminal.resize(Math.floor(cols), Math.floor(rows)));
  }

  /**
   * Give the last rows of the screen to `onRead` once the writes queued so far
   * are processed. `onRead` is not called after {@link dispose}.
   */
  readTail(onRead: (text: string) => void): void {
    this.afterPendingWrites((terminal) => onRead(tailOf(terminal)));
  }

  dispose(): void {
    this.terminal?.dispose();
    this.terminal = null;
  }

  private afterPendingWrites(run: (terminal: Terminal) => void): void {
    const terminal = this.terminal;
    if (!terminal) return;
    const runUnlessDisposed = (): void => {
      if (this.terminal !== terminal) return;
      // The library stops processing writes for good when its callback throws.
      try {
        run(terminal);
      } catch (err) {
        logger.error({ err }, 'A queued terminal model operation failed');
      }
    };
    try {
      terminal.write('', runUnlessDisposed);
    } catch (err) {
      // Nothing can be queued behind the pending writes, so act on the screen as it is.
      this.logRefusedWrite(err);
      runUnlessDisposed();
    }
  }

  private logRefusedWrite(err: unknown): void {
    if (this.refusedWriteLogged) return;
    this.refusedWriteLogged = true;
    logger.warn({ err }, 'The terminal model refused a write; its screen is incomplete until the next repaint');
  }
}

/**
 * The last {@link SCREEN_TAIL_ROWS} rows as lines of text. Rows that the
 * terminal wrapped are joined into one line, and only a line's end is trimmed.
 */
function tailOf(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const rows: { text: string; continuesPrevious: boolean }[] = [];
  for (let y = 0; y < buffer.length; y++) {
    const row = buffer.getLine(y);
    rows.push({ text: row?.translateToString(false) ?? '', continuesPrevious: row?.isWrapped ?? false });
  }
  let end = rows.length;
  while (end > 0 && rows[end - 1]!.text.trim() === '') end--;
  const lines: string[] = [];
  for (const { text, continuesPrevious } of rows.slice(Math.max(0, end - SCREEN_TAIL_ROWS), end)) {
    if (continuesPrevious && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.map((line) => line.trimEnd()).join('\n');
}
