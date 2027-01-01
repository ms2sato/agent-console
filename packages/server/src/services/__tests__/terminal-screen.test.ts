import { describe, it, expect, spyOn } from 'bun:test';
import { rootLogger } from '../../lib/logger.js';
import { travel } from '../../test/time-travel.js';
import { SCREEN_TAIL_ROWS, TerminalScreen } from '../terminal-screen.js';

const read = (screen: TerminalScreen) => new Promise<string>((resolve) => screen.readTail(resolve));

describe('TerminalScreen', () => {
  it('reads an empty screen as an empty string', async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 5 });

    expect(await read(screen)).toBe('');
    screen.dispose();
  });

  it('cuts trailing spaces and the empty rows below the last text, and keeps the ones between', async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 10 });

    screen.write('one   \r\n\r\ntwo   ');

    expect(await read(screen)).toBe('one\n\ntwo');
    screen.dispose();
  });

  it(`reads the ${SCREEN_TAIL_ROWS} rows that end at the last non-empty one`, async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 40 });
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);

    screen.write(lines.join('\r\n'));

    expect(await read(screen)).toBe(lines.slice(-SCREEN_TAIL_ROWS).join('\n'));
    screen.dispose();
  });

  it('reads a wrapped question as one line, the same at a narrow and a wide size', async () => {
    const question = 'Do you want to read the file that was changed?';
    const readAt = async (cols: number) => {
      const screen = new TerminalScreen({ cols, rows: 10 });
      screen.write(`above\r\n${question}   \r\nbelow`);
      const text = await read(screen);
      screen.dispose();
      return text;
    };

    // The 20th column holds a space, so a trimmed row would join two words.
    expect(question[19]).toBe(' ');
    expect(await readAt(20)).toBe(`above\n${question}\nbelow`);
    expect(await readAt(120)).toBe(`above\n${question}\nbelow`);
  });

  it(`counts the ${SCREEN_TAIL_ROWS} rows of the screen, not lines of text`, async () => {
    const screen = new TerminalScreen({ cols: 10, rows: 40 });

    screen.write(`first\r\n${'x'.repeat(SCREEN_TAIL_ROWS * 10)}`);

    expect(await read(screen)).toBe('x'.repeat(SCREEN_TAIL_ROWS * 10));
    screen.dispose();
  });

  it('applies a resize after the writes queued before it and before those queued after it', async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 5 });

    screen.write('\x1b[1;18Hab');
    screen.resize(40, 5);
    screen.write('\x1b[2;30Hcd');

    expect(await read(screen)).toBe(`${' '.repeat(17)}ab\n${' '.repeat(29)}cd`);
    screen.dispose();
  });

  it('takes a size that is not a whole number', async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 5 });

    screen.resize(10.5, 5.5);
    // The cursor stops at the last column and row the terminal has.
    screen.write('\x1b[30;30Hx');

    expect(await read(screen)).toBe(`\n\n\n\n${' '.repeat(9)}x`);
    screen.dispose();
  });

  it('does not call back for a read that was waiting when it was disposed', () => {
    travel(new Date('2025-01-01T00:00:00Z'), (c) => {
      const disposed = new TerminalScreen({ cols: 20, rows: 5 });
      const live = new TerminalScreen({ cols: 20, rows: 5 });
      const disposedReads: string[] = [];
      const liveReads: string[] = [];

      disposed.write('text');
      disposed.readTail((text) => disposedReads.push(text));
      live.write('text');
      live.readTail((text) => liveReads.push(text));
      disposed.dispose();
      disposed.write('more');
      disposed.readTail((text) => disposedReads.push(text));
      c.tick(20);

      expect(liveReads).toEqual(['text']);
      expect(disposedReads).toEqual([]);
      live.dispose();
    });
  });

  it.each([
    ['a read callback throws', (screen: TerminalScreen) => screen.readTail(() => {
      throw new Error('reader failed');
    })],
    ['a resize is refused', (screen: TerminalScreen) => screen.resize(Number.NaN, 5)],
  ])('logs an error and keeps processing writes when %s', (_name, fail) => {
    travel(new Date('2025-01-01T00:00:00Z'), (c) => {
      const errorSpy = spyOn(rootLogger, 'error');
      const screen = new TerminalScreen({ cols: 20, rows: 5 });
      try {
        const reads: string[] = [];

        fail(screen);
        c.tick(20);
        screen.write('later');
        screen.readTail((text) => reads.push(text));
        c.tick(20);

        expect(reads).toEqual(['later']);
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
        screen.dispose();
      }
    });
  });

  // The library refuses writes while more than 50 MB are pending.
  it('does not throw when the library refuses a write, and still reads the screen', () => {
    travel(new Date('2025-01-01T00:00:00Z'), () => {
      const screen = new TerminalScreen({ cols: 20, rows: 5 });
      screen.write('x'.repeat(50_000_001));
      const reads: string[] = [];

      expect(() => {
        screen.write('refused');
        screen.resize(30, 5);
        screen.readTail((text) => reads.push(text));
      }).not.toThrow();
      // No timer ran: the read could not wait and saw the screen as it was.
      expect(reads).toEqual(['']);
      screen.dispose();
    });
  });
});
