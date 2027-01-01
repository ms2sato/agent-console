/**
 * Feeds terminal output through the real ActivityDetector, configured with the
 * built-in Claude Code patterns, to check when a question reads as "asking".
 *
 * Fixtures under ./fixtures are recorded terminal chunks with their original
 * boundaries. `dialog-*`, `short-question-1` and `long-question-1` end with a
 * question on screen. `over-*` is the output after that question is answered
 * or dismissed. The `*-number-*` pairs are answered with a number key alone.
 * The size these were recorded at is not known; they are replayed at the size
 * an agent terminal starts with. `claude-code-asking-screen.test.ts` uses
 * recordings that carry their size.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import type { AgentActivityState } from '@agent-console/shared';
import { ActivityDetector } from '../../activity-detector.js';
import { travel, type TimeController } from '../../../test/time-travel.js';
import { claudeCodeAgent } from '../claude-code.js';
import { startupQuestionPatternsFor } from '../startup-question-patterns.js';

const DEBOUNCE_MS = 20;
// Longer than the debounce and the detector's default no-output idle check
const SETTLE_MS = 5000;
const CURRENT_FOOTER = '↑/↓ to navigate · enter to select · esc to cancel';

// Bun.file reads the real disk even when another test file in the same process
// has replaced node:fs with memfs
async function loadChunks(name: string): Promise<string[]> {
  const path = join(import.meta.dir, 'fixtures', `${name}.json`);
  const { chunks }: { chunks: string[] } = await Bun.file(path).json();
  // An empty recording would let every "not asking" expectation pass
  expect(chunks.length).toBeGreaterThan(0);
  return chunks;
}

describe('Claude Code asking footer', () => {
  let detector: ActivityDetector;
  let stateChanges: AgentActivityState[];

  beforeEach(() => {
    stateChanges = [];
    detector = new ActivityDetector({
      activityPatterns: claudeCodeAgent.activityPatterns,
      startupQuestionPatterns: startupQuestionPatternsFor(claudeCodeAgent),
      debounceMs: DEBOUNCE_MS,
      terminalSize: { cols: 120, rows: 30 },
      onStateChange: (state) => stateChanges.push(state),
    });
  });

  afterEach(() => {
    detector.dispose();
  });

  function withTime(run: (time: TimeController) => void): void {
    travel(new Date('2025-01-01T00:00:00Z'), run);
  }

  function feed(time: TimeController, chunks: string[]): void {
    for (const chunk of chunks) {
      detector.processOutput(chunk);
    }
    time.tick(SETTLE_MS);
  }

  describe('a question on screen', () => {
    it.each([
      'short-question-1',
      'long-question-1',
      'dialog-last-answer',
      'dialog-esc',
      'dialog-arrows',
      'dialog-approve',
      'dialog-deny',
    ])('%s reads as asking', async (name) => {
      const question = await loadChunks(name);

      withTime((time) => {
        feed(time, question);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('stays asking when the next question of a dialog appears', async () => {
      const first = await loadChunks('long-question-1-before-2');
      const second = await loadChunks('long-question-1-to-2');

      withTime((time) => {
        feed(time, first);
        // Enter
        detector.clearUserTyping(false);
        feed(time, second);

        expect(detector.getState()).toBe('asking');
      });
    });

    it.each([
      { transition: 'from a short question 1 to 2', before: 'short-question-1-before-2', after: 'short-question-1-to-2' },
      { transition: 'from the long last question to the submit screen', before: 'long-question-last', after: 'long-question-last-to-submit' },
    ])('stays asking $transition', async ({ before, after }) => {
      const first = await loadChunks(before);
      const second = await loadChunks(after);

      withTime((time) => {
        feed(time, first);
        expect(detector.getState()).toBe('asking');

        // Enter
        detector.clearUserTyping(false);
        feed(time, second);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('stays asking while the cursor moves through the options', async () => {
      const dialog = await loadChunks('dialog-arrows');
      const moves = await loadChunks('long-question-arrows');

      withTime((time) => {
        feed(time, dialog);
        expect(detector.getState()).toBe('asking');

        // Arrow keys
        detector.setUserTyping();
        feed(time, moves);

        expect(detector.getState()).toBe('asking');
      });
    });
  });

  describe('a question that is over', () => {
    it.each([
      { ending: 'last-answer', key: 'Enter', fromEsc: false },
      { ending: 'esc', key: 'Esc', fromEsc: true },
      { ending: 'approve', key: 'Enter', fromEsc: false },
      { ending: 'deny', key: 'Esc', fromEsc: true },
    ])('reads as idle after $ending ($key)', async ({ ending, fromEsc }) => {
      const question = await loadChunks(`dialog-${ending}`);
      const after = await loadChunks(`over-${ending}`);

      withTime((time) => {
        feed(time, question);
        expect(detector.getState()).toBe('asking');

        detector.clearUserTyping(fromEsc);
        feed(time, after);

        expect(detector.getState()).toBe('idle');
      });
    });
  });

  describe('the start-up question', () => {
    it.each(['folder', 'repository'])('the %s trust dialog reads as asking its start-up question', async (kind) => {
      const question = await loadChunks(`startup-trust-${kind}`);

      withTime((time) => {
        feed(time, question);

        expect(detector.getState()).toBe('asking');
        expect(detector.isStartupQuestion()).toBe(true);
      });
    });

    it('a permission prompt is not the start-up question', async () => {
      const question = await loadChunks('dialog-approve');

      withTime((time) => {
        feed(time, question);

        expect(detector.getState()).toBe('asking');
        expect(detector.isStartupQuestion()).toBe(false);
      });
    });

    // "No" leaves the question on the screen and ends the program.
    it.each([
      ['folder', 'Enter', false],
      ['repository', 'Enter', false],
      ['folder', 'Esc', true],
      ['repository', 'Esc', true],
    ] as const)('the %s dialog answered with %s reads as asking while the process lives, and not once it has ended', async (kind, _key, fromEsc) => {
      const question = await loadChunks(`startup-trust-${kind}`);
      const after = await loadChunks(`startup-trust-${kind}-no`);

      withTime((time) => {
        feed(time, question);
        expect(detector.getState()).toBe('asking');

        detector.clearUserTyping(fromEsc);
        expect(detector.getState()).toBe('idle');
        feed(time, after);
        expect(detector.getState()).toBe('asking');

        detector.processEnded();
        time.tick(SETTLE_MS);

        expect(detector.getState()).toBe('idle');
        expect(detector.isStartupQuestion()).toBe(false);
      });
    });
  });

  describe('a dialog that is submitted', () => {
    it('reads as idle after the submit screen is answered with Enter', async () => {
      const lastQuestion = await loadChunks('long-question-last');
      const submitScreen = await loadChunks('long-question-last-to-submit');
      const after = await loadChunks('over-submit');

      withTime((time) => {
        feed(time, lastQuestion);
        detector.clearUserTyping(false);
        feed(time, submitScreen);
        expect(detector.getState()).toBe('asking');

        detector.clearUserTyping(false);
        feed(time, after);

        expect(detector.getState()).toBe('idle');
      });
    });
  });

  describe('a question answered with a number key, without Enter', () => {
    it.each(['question', 'permission'])('reads as idle after answering a %s', async (kind) => {
      const question = await loadChunks(`dialog-number-${kind}`);
      const after = await loadChunks(`over-number-${kind}`);

      withTime((time) => {
        feed(time, question);
        expect(detector.getState()).toBe('asking');

        // The '1' keystroke
        detector.setUserTyping();
        feed(time, after);

        expect(detector.getState()).toBe('idle');
      });
    });
  });

  describe('output after answering with Enter', () => {
    async function answerThenFeed(chunks: string[], expected: AgentActivityState): Promise<void> {
      const question = await loadChunks('short-question-1');

      withTime((time) => {
        feed(time, question);
        expect(detector.getState()).toBe('asking');

        detector.clearUserTyping(false);
        feed(time, chunks);

        expect(detector.getState()).toBe(expected);
      });
    }

    it('stays idle with no output', async () => {
      await answerThenFeed([], 'idle');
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
    it('leaves the state unchanged on empty output', () => {
      withTime((time) => {
        feed(time, ['']);
        expect(detector.getState()).toBe('idle');
        expect(stateChanges).toEqual([]);

        feed(time, [CURRENT_FOOTER]);
        feed(time, ['']);
        expect(detector.getState()).toBe('asking');
        expect(stateChanges).toEqual(['asking']);
      });
    });

    it('detects the footer split across two chunks', () => {
      withTime((time) => {
        feed(time, ['↑/↓ to navigate · enter to ', 'select · esc to cancel']);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('detects the footer of a dialog with several questions', () => {
      withTime((time) => {
        feed(time, ['↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel']);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('ignores a footer followed by 12 other rows', () => {
      withTime((time) => {
        feed(time, [CURRENT_FOOTER, '\r\nx'.repeat(12)]);

        expect(detector.getState()).toBe('idle');
      });
    });
  });
});
