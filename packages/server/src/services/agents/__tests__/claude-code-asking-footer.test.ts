/**
 * Feeds terminal output through the real ActivityDetector, configured with the
 * built-in Claude Code patterns, to check when a question reads as "asking".
 *
 * Fixtures under ./fixtures are recorded terminal chunks with their original
 * boundaries. `dialog-*`, `short-question-1` and `long-question-1` end with a
 * question on screen. `over-*` is the output after that question is answered
 * or dismissed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import type { AgentActivityState } from '@agent-console/shared';
import { ActivityDetector } from '../../activity-detector.js';
import { travel, type TimeController } from '../../../test/time-travel.js';
import { claudeCodeAgent } from '../claude-code.js';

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
      debounceMs: DEBOUNCE_MS,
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

    it('ignores a footer followed by more than 500 other characters', () => {
      withTime((time) => {
        feed(time, [CURRENT_FOOTER, 'x'.repeat(501)]);

        expect(detector.getState()).toBe('idle');
      });
    });
  });
});
