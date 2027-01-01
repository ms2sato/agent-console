import { describe, it, expect } from 'bun:test';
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
    screen.write('0123456789ab');

    expect(await read(screen)).toBe('0123456789\nab');
    screen.dispose();
  });

  it('does not call back for a read that was waiting when it was disposed', async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 5 });
    let calls = 0;

    screen.write('text');
    screen.readTail(() => calls++);
    screen.dispose();
    screen.write('more');
    screen.readTail(() => calls++);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(calls).toBe(0);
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
