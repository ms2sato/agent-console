/**
 * Replays terminal recordings that carry their size through the real
 * ActivityDetector with the built-in Claude Code patterns.
 *
 * Each `screen-*.json` fixture is {cols, rows, chunks, after?}. `chunks` ends
 * with a dialog on the screen, except `screen-answer-*`. `after` is the output
 * after the keys sent to that dialog: an answer for the dialog kinds, `ended-*`
 * and `trust*`, keys that stay inside the dialog for `keys-*`.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { join } from 'node:path';
import type { AgentActivityState } from '@agent-console/shared';
import { ActivityDetector } from '../../activity-detector.js';
import { travel } from '../../../test/time-travel.js';
import { claudeCodeAgent } from '../claude-code.js';
import { startupQuestionPatternsFor } from '../startup-question-patterns.js';

const SETTLE_MS = 5000;
const SIZES = ['120x30', '100x40'];
const CURRENT_FOOTER = '↑/↓ to navigate · enter to select · esc to cancel';

// What the detector is told when a key is sent
const KEYS = {
  enter: (detector: ActivityDetector) => detector.clearUserTyping(false),
  esc: (detector: ActivityDetector) => detector.clearUserTyping(true),
  other: (detector: ActivityDetector) => detector.setUserTyping(),
};

const DIALOGS = ['bash', 'edit', 'write', 'webfetch', 'mcp', 'question', 'twoquestions', 'longquestion', 'plan'];
const TRUST = [
  { name: 'trustfolder-no', key: 'enter' },
  { name: 'trustrepo-no', key: 'enter' },
  { name: 'trustfolder-esc', key: 'esc' },
  { name: 'trustrepo-esc', key: 'esc' },
] as const;
const OVER = [
  ...DIALOGS.map((name) => ({ name, key: 'enter' as const })),
  { name: 'ended-bash-esc', key: 'esc' },
  { name: 'ended-question-esc', key: 'esc' },
  { name: 'ended-longquestion-esc', key: 'esc' },
  { name: 'ended-bash-digit', key: 'other' },
  { name: 'ended-question-digit', key: 'other' },
] as const;
const IN_DIALOG = [
  { name: 'keys-bash-arrows', key: 'other' },
  { name: 'keys-question-arrows', key: 'other' },
  { name: 'keys-longquestion-arrows', key: 'other' },
  { name: 'keys-twoquestions-next', key: 'enter' },
  { name: 'keys-twolong-next', key: 'enter' },
  { name: 'keys-twolong-submit', key: 'enter' },
] as const;

const atEverySize = <T extends { name: string }>(cases: readonly T[]): T[] =>
  cases.flatMap((c) => SIZES.map((size) => ({ ...c, name: `${c.name}-${size}` })));

interface Recording {
  cols: number;
  rows: number;
  chunks: string[];
  after?: string[];
}

// Bun.file reads the real disk even when another test file in the same process
// has replaced node:fs with memfs
async function load(name: string): Promise<Recording> {
  const recording: Recording = await Bun.file(join(import.meta.dir, 'fixtures', `screen-${name}.json`)).json();
  // An empty recording would let every "not asking" expectation pass
  expect(recording.chunks.length).toBeGreaterThan(0);
  return recording;
}

describe('Claude Code asking, read from the screen', () => {
  let detector: ActivityDetector;
  let stateChanges: AgentActivityState[];

  afterEach(() => {
    detector.dispose();
  });

  function replay(
    { cols, rows }: Pick<Recording, 'cols' | 'rows'>,
    run: (feed: (chunks: string[]) => void) => void,
  ): void {
    stateChanges = [];
    detector = new ActivityDetector({
      activityPatterns: claudeCodeAgent.activityPatterns,
      startupQuestionPatterns: startupQuestionPatternsFor(claudeCodeAgent),
      terminalSize: { cols, rows },
      onStateChange: (state) => stateChanges.push(state),
    });
    travel(new Date('2025-01-01T00:00:00Z'), (time) => {
      run((chunks) => {
        for (const chunk of chunks) detector.processOutput(chunk);
        time.tick(SETTLE_MS);
      });
    });
  }

  it.each(atEverySize([...DIALOGS.map((name) => ({ name })), ...TRUST]))(
    '$name: the dialog reads as asking, and as the start-up question only when it is the trust question',
    async ({ name }) => {
      const recording = await load(name);

      replay(recording, (feed) => {
        feed(recording.chunks);

        expect(detector.getState()).toBe('asking');
        expect(detector.isStartupQuestion()).toBe(name.startsWith('trust'));
      });
    },
  );

  it('answer-120x30: a finished answer reads as idle', async () => {
    const recording = await load('answer-120x30');

    replay(recording, (feed) => {
      feed(recording.chunks);

      expect(detector.getState()).toBe('idle');
    });
  });

  it.each(atEverySize(OVER))(
    '$name: after the dialog is over ($key), with the process alive, does not read as asking',
    async ({ name, key }) => {
      const recording = await load(name);
      expect(recording.after?.length).toBeGreaterThan(0);

      replay(recording, (feed) => {
        feed(recording.chunks);
        expect(detector.getState()).toBe('asking');

        KEYS[key](detector);
        feed(recording.after!);

        expect(detector.getState()).not.toBe('asking');
      });
    },
  );

  it.each(atEverySize(IN_DIALOG))('$name: keys that stay inside the dialog keep it asking', async ({ name, key }) => {
    const recording = await load(name);
    expect(recording.after?.length).toBeGreaterThan(0);

    replay(recording, (feed) => {
      feed(recording.chunks);
      expect(detector.getState()).toBe('asking');

      KEYS[key](detector);
      feed(recording.after!);

      expect(detector.getState()).toBe('asking');
    });
  });

  // "No" and Esc leave the question on the screen and end the program.
  it.each(atEverySize(TRUST))(
    '$name: the question stays on the screen until the process has ended',
    async ({ name, key }) => {
      const recording = await load(name);
      expect(recording.after?.length).toBeGreaterThan(0);

      replay(recording, (feed) => {
        feed(recording.chunks);
        KEYS[key](detector);
        expect(detector.getState()).toBe('idle');
        feed(recording.after!);
        expect(detector.getState()).toBe('asking');

        detector.processEnded();

        expect(detector.getState()).toBe('idle');
        expect(detector.isStartupQuestion()).toBe(false);
      });
    },
  );

  it('edit-120x30: stays asking when the terminal is resized between chunks', async () => {
    const recording = await load('edit-120x30');
    const half = Math.floor(recording.chunks.length / 2);

    replay(recording, (feed) => {
      feed(recording.chunks.slice(0, half));
      detector.resize(recording.cols, 40);
      feed(recording.chunks.slice(half));

      expect(detector.getState()).toBe('asking');
    });
  });

  describe('output after answering with Enter', () => {
    async function answerThenFeed(chunks: string[], expected: AgentActivityState): Promise<void> {
      const recording = await load('twoquestions-120x30');

      replay(recording, (feed) => {
        feed(recording.chunks);
        expect(detector.getState()).toBe('asking');

        detector.clearUserTyping(false);
        feed(chunks);

        expect(detector.getState()).toBe(expected);
      });
    }

    it('reads as asking again with no output, the question still shown', async () => {
      await answerThenFeed([], 'asking');
    });

    // The answered question's footer is still on the screen.
    it('reads as asking again after 100 characters and then silence', async () => {
      await answerThenFeed(['x'.repeat(100)], 'asking');
    });

    it('reads as idle after 12 later rows without a pattern', async () => {
      // From the last row, so that the new rows are below everything shown
      await answerThenFeed(['\x1b[30;1H' + '\r\nx'.repeat(12)], 'idle');
    });
  });

  describe('boundaries', () => {
    const size = { cols: 120, rows: 30 };

    it('leaves the state unchanged on empty output', () => {
      replay(size, (feed) => {
        feed(['']);
        expect(detector.getState()).toBe('idle');
        expect(stateChanges).toEqual([]);

        feed([CURRENT_FOOTER]);
        feed(['']);
        expect(detector.getState()).toBe('asking');
        expect(stateChanges).toEqual(['asking']);
      });
    });

    it('detects the footer split across two chunks', () => {
      replay(size, (feed) => {
        feed(['↑/↓ to navigate · enter to ', 'select · esc to cancel']);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('detects the footer of a dialog with several questions', () => {
      replay(size, (feed) => {
        feed(['↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel']);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('ignores a footer followed by 12 other rows', () => {
      replay(size, (feed) => {
        feed([CURRENT_FOOTER, '\r\nx'.repeat(12)]);

        expect(detector.getState()).toBe('idle');
      });
    });
  });
});
