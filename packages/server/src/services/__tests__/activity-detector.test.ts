import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { ActivityDetector, KEY_REREAD_DELAY_MS } from '../activity-detector.js';
import type { AgentActivityState, AgentActivityPatterns } from '@agent-console/shared';
import { travel } from '../../test/time-travel.js';

// Sample asking patterns for the detector; not the built-in agent's list
const CLAUDE_CODE_PATTERNS: AgentActivityPatterns = {
  askingPatterns: [
    'Enter to select.*to navigate.*Esc to cancel',
    'Esc to cancel.*Tab to add',
    'Do you want to.*\\?',
    '\\[y\\].*\\[n\\]',
    '\\[a\\].*always',
    'Allow.*\\?',
    '\\[A\\].*\\[B\\]',
    '\\[1\\].*\\[2\\]',
    '❯\\s+\\d+\\.\\s',
    '╰─+╯\\s*>\\s*$',
  ],
};

// Short timeouts for testing
const TEST_TIMEOUTS = {
  rateWindowMs: 50,
  noOutputIdleMs: 50,
  userTypingTimeoutMs: 100,
  debounceMs: 20,
};

describe('ActivityDetector', () => {
  let detector: ActivityDetector;
  let stateChanges: AgentActivityState[];

  beforeEach(() => {
    stateChanges = [];
    detector = new ActivityDetector({
      onStateChange: (state) => stateChanges.push(state),
      activityPatterns: CLAUDE_CODE_PATTERNS,
      terminalSize: { cols: 120, rows: 30 },
      ...TEST_TIMEOUTS,
    });
  });

  afterEach(() => {
    detector.dispose();
  });

  describe('initial state', () => {
    it('should start with idle state', () => {
      expect(detector.getState()).toBe('idle');
    });
  });

  describe('state transitions', () => {
    it('should transition to active when output count exceeds threshold', () => {
      // Generate 20+ outputs quickly (threshold is 20 in rateWindowMs)
      for (let i = 0; i < 25; i++) {
        detector.processOutput('some output');
      }

      expect(detector.getState()).toBe('active');
      expect(stateChanges).toContain('active');
    });

    it('should transition from active to idle after no output', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // First become active
        for (let i = 0; i < 25; i++) {
          detector.processOutput('output');
        }
        expect(detector.getState()).toBe('active');

        // Advance time past idle timeout
        c.tick(TEST_TIMEOUTS.noOutputIdleMs + 150);

        expect(detector.getState()).toBe('idle');
        expect(stateChanges).toContain('idle');
      });
    });

    it('should detect asking state from permission prompt pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // Simulate permission prompt output
        detector.processOutput('Do you want to create this file?');

        // Advance time past debounce
        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Enter/Tab/Esc menu pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Enter to select, Tab to navigate, Esc to cancel');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Enter/arrow/Esc menu pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Enter to select · ↑/↓ to navigate · Esc to cancel');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Bash command confirmation footer', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Esc to cancel · Tab to add additional instructions');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from permission prompt with space-padded TUI output', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // Simulate Claude Code TUI output where each line is padded to terminal width (120 cols)
        const pad = (text: string) => text.padEnd(120);
        const lines = [
          pad(' Bash command'),
          pad(''),
          pad('   pnpm build 2>&1'),
          pad('   Build all packages'),
          pad(''),
          pad(' This command requires approval'),
          pad(''),
          pad(' Do you want to proceed?'),
          pad(' ❯ 1. Yes'),
          pad('   2. Yes, and don\'t ask again for: pnpm build:*'),
          pad('   3. No'),
          pad(''),
          pad(' Esc to cancel · Tab to amend · ctrl+e to explain'),
        ];
        detector.processOutput(lines.join('\n'));

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from TUI cursor-positioned text (no spaces)', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // TUI renders text via ANSI cursor positioning, so after ANSI stripping
        // spaces between words are lost. This simulates the actual buffer content
        // observed from real Claude Code permission prompts.
        detector.processOutput(
          'Createfiletest123.txt\n' +
          '1test\n' +
          'Doyouwanttocreatetest123.txt?\n' +
          '❯1.Yes\n' +
          '2.Yes,allowalleditsduringthissession(shift+tab)\n' +
          '3.No\n' +
          '\n' +
          'Esctocancel·Tabtoamend\n'
        );

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Yes/No selection pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('[y] Yes  [n] No');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Always allow pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Allow once  [a] Always allow');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from Allow X? pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Allow reading file.txt?');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from A/B selection pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('[A] Option A  [B] Option B');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from numbered selection pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('[1] First choice  [2] Second choice');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from numbered selection menu with cursor', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('❯ 1. Yes\n  2. Yes, and don\'t ask again for www.npmjs.com\n  3. No, and tell Claude what to do differently (esc)');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state from box bottom with prompt pattern', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('╰─────────────────────────────────╯ > ');

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(detector.getState()).toBe('asking');
      });
    });

    it('should detect asking state even with many ANSI sequences (buffer overflow prevention)', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // Simulate prompt output
        detector.processOutput('Do you want to proceed?\n❯ 1. Yes\n  2. No');

        // Simulate TUI sending lots of ANSI sequences that would overflow buffer
        // if raw data was stored instead of clean data
        for (let i = 0; i < 50; i++) {
          // Typical ANSI sequences: cursor move, color codes, clear line
          detector.processOutput('\x1B[2K\x1B[1G\x1B[0;32m>\x1B[0m \x1B[1m1. Yes\x1B[0m\x1B[K\x1B[?25h');
        }

        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        // Should detect asking state because buffer contains clean text
        // (ANSI stripped before adding to buffer)
        expect(detector.getState()).toBe('asking');
      });
    });

    it('should keep asking state until user responds (suppressRateDetection)', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // First enter asking state
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        expect(detector.getState()).toBe('asking');

        // Generate high output - should NOT transition to active due to suppressRateDetection
        for (let i = 0; i < 25; i++) {
          detector.processOutput('working...');
        }

        // Should stay in asking state until user explicitly responds
        expect(detector.getState()).toBe('asking');
      });
    });

    it('should transition from asking to idle when user responds, reading the screen again after it', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // First enter asking state
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        expect(detector.getState()).toBe('asking');

        // User responds (e.g., pressing Enter)
        detector.clearUserTyping(false);

        expect(detector.getState()).toBe('idle');

        // The question is still on the screen
        detector.processOutput('next');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        expect(detector.getState()).toBe('asking');
      });
    });

    it('should transition from asking to idle when user cancels with ESC', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // First enter asking state
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        expect(detector.getState()).toBe('asking');

        // User cancels (pressing ESC)
        detector.clearUserTyping(true);

        expect(detector.getState()).toBe('idle');
      });
    });

    it('should not change state if not in asking state when clearUserTyping is called with isCancel', () => {
      // Start in idle state
      expect(detector.getState()).toBe('idle');

      // Call clearUserTyping with isCancel=true - should stay idle
      detector.clearUserTyping(true);

      expect(detector.getState()).toBe('idle');
    });
  });

  describe('user typing', () => {
    it('isUserTyping is true inside the typing window and false after it or after a submit', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        expect(detector.isUserTyping()).toBe(false);
        detector.setUserTyping();
        expect(detector.isUserTyping()).toBe(true);
        detector.clearUserTyping();
        expect(detector.isUserTyping()).toBe(false);
        detector.setUserTyping();
        c.tick(TEST_TIMEOUTS.userTypingTimeoutMs + 50);
        expect(detector.isUserTyping()).toBe(false);
      });
    });

    it('should not transition to active while user is typing', () => {
      detector.setUserTyping();

      // Generate high output
      for (let i = 0; i < 25; i++) {
        detector.processOutput('echo output');
      }

      // Should stay idle because user is typing
      expect(detector.getState()).toBe('idle');
    });

    it('should clear output history when user starts typing', () => {
      // Generate some output first
      for (let i = 0; i < 10; i++) {
        detector.processOutput('output');
      }

      // Start typing - should clear history
      detector.setUserTyping();

      // Now generate more output (but less than threshold)
      for (let i = 0; i < 15; i++) {
        detector.processOutput('more output');
      }

      // Should still be idle because we cleared history
      expect(detector.getState()).toBe('idle');
    });

    it('should transition to idle when user submits (clearUserTyping)', () => {
      // First become active
      for (let i = 0; i < 25; i++) {
        detector.processOutput('output');
      }
      expect(detector.getState()).toBe('active');

      // User submits
      detector.clearUserTyping();

      expect(detector.getState()).toBe('idle');
    });

    it('should timeout user typing after configured timeout', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.setUserTyping();

        // Advance time past typing timeout
        c.tick(TEST_TIMEOUTS.userTypingTimeoutMs + 50);

        // Generate high output now
        for (let i = 0; i < 25; i++) {
          detector.processOutput('output');
        }

        // Should become active since typing timed out
        expect(detector.getState()).toBe('active');
      });
    });
  });

  describe('screen', () => {
    function show(tick: (ms: number) => void, target: ActivityDetector, text: string): void {
      target.processOutput(text);
      tick(TEST_TIMEOUTS.debounceMs + 50);
    }

    const question = 'Do you want to proceed?';

    it('reads a question that a cursor move left on the screen, far from the end of the output', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        const repaint = '\x1b[3;1H' + 'spinner '.repeat(10);
        show((ms) => c.tick(ms), detector, question + repaint.repeat(20));

        expect(detector.getState()).toBe('asking');
      });
    });

    it('reads a question drawn high on a tall screen', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        const tall = new ActivityDetector({
          activityPatterns: CLAUDE_CODE_PATTERNS,
          terminalSize: { cols: 120, rows: 100 },
          ...TEST_TIMEOUTS,
        });
        show((ms) => c.tick(ms), tall, '\x1b[2J\x1b[H' + question);

        expect(tall.getState()).toBe('asking');
        tall.dispose();
      });
    });

    it.each([
      [11, 'asking'],
      [12, 'idle'],
    ] as const)('with %i later rows below an old question, reads %s', (later, expected) => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        show((ms) => c.tick(ms), detector, question + '\r\nx'.repeat(later));

        expect(detector.getState()).toBe(expected);
      });
    });

    it('follows a resize made between two chunks', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        // The question mark goes to column 100, then the question is written from column 1. Where column 100
        // exists the mark ends the question's line; a 20-column screen clamps it to column 20, and the
        // question written over it wraps and loses it.
        const drawn = '\x1b[2J\x1b[1;100H?\x1b[1;1HDo you want to proceed';
        show((ms) => c.tick(ms), detector, 'x');
        detector.resize(20, 30);
        show((ms) => c.tick(ms), detector, drawn);

        expect(detector.getState()).toBe('idle');
        detector.resize(120, 30);
        show((ms) => c.tick(ms), detector, drawn);
        expect(detector.getState()).toBe('asking');
      });
    });

    it('holds no screen without asking patterns', () => {
      const plain = new ActivityDetector({ terminalSize: { cols: 80, rows: 24 } });

      expect(plain['screen']).toBeNull();
      expect(detector['screen']).not.toBeNull();
      plain.dispose();
    });
  });

  describe('after Enter or Esc', () => {
    const keys = [
      ['Enter', false],
      ['Esc', true],
    ] as const;

    function askThenPress(tick: (ms: number) => void, fromEsc: boolean): void {
      detector.processOutput('Do you want to proceed?');
      tick(TEST_TIMEOUTS.debounceMs + 50);
      expect(detector.getState()).toBe('asking');
      detector.clearUserTyping(fromEsc);
      expect(detector.getState()).toBe('idle');
    }

    it.each(keys)('%s with no output reads a dialog that is still shown as asking again', (_key, fromEsc) => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        askThenPress((ms) => c.tick(ms), fromEsc);

        c.tick(KEY_REREAD_DELAY_MS - 1);
        expect(detector.getState()).toBe('idle');
        // The read waits for the screen on a timer of its own
        c.tick(2);

        expect(detector.getState()).toBe('asking');
      });
    });

    it.each(keys)('%s stays idle when the dialog is erased', (_key, fromEsc) => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        askThenPress((ms) => c.tick(ms), fromEsc);

        // No visible text, so only the read that the key scheduled sees it
        detector.processOutput('\x1b[2J\x1b[H');
        c.tick(KEY_REREAD_DELAY_MS + 50);

        expect(detector.getState()).toBe('idle');
        expect(stateChanges).toEqual(['asking', 'idle']);
      });
    });

    it.each(keys)('%s schedules no read for an agent without asking patterns', (_key, fromEsc) => {
      const plain = new ActivityDetector({ terminalSize: { cols: 80, rows: 24 }, ...TEST_TIMEOUTS });

      plain.clearUserTyping(fromEsc);

      expect(plain['debounceTimer']).toBeNull();
      plain.dispose();
    });
  });

  describe('the end of the terminal', () => {
    it('leaves asking once the process has ended, and reads nothing afterwards', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        detector.processEnded();
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);

        expect(stateChanges).toEqual(['asking', 'idle']);
        expect(detector['screen']).toBeNull();
      });
    });

    it('leaves no timer once the process has ended', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        // A key leaves a read waiting, and typing its own timeout
        detector.clearUserTyping(false);
        detector.processOutput('Do you want to proceed?');
        c.tick(TEST_TIMEOUTS.debounceMs + 50);
        detector.setUserTyping();

        detector.processEnded();
        detector.clearUserTyping(false);

        expect(detector.getState()).toBe('idle');
        expect([detector['debounceTimer'], detector['idleCheckTimer'], detector['userTypingTimer']]).toEqual([null, null, null]);
      });
    });

    it('does not move a state other than asking when the process ends', () => {
      detector.processEnded();

      expect(stateChanges).toEqual([]);
    });

    // The first tick runs the debounce, which leaves a read waiting for the writes.
    it('reports nothing after dispose, whether the analysis is waiting for its timer or for the screen', () => {
      for (const ticked of [0, TEST_TIMEOUTS.debounceMs]) {
        travel(new Date('2025-01-01T00:00:00Z'), (c) => {
          const target = new ActivityDetector({
            activityPatterns: CLAUDE_CODE_PATTERNS,
            terminalSize: { cols: 120, rows: 30 },
            onStateChange: (state) => stateChanges.push(state),
            ...TEST_TIMEOUTS,
          });
          target.processOutput('Do you want to proceed?');
          c.tick(ticked);
          target.dispose();
          c.tick(TEST_TIMEOUTS.debounceMs + 50);

          expect(target['screen']).toBeNull();
        });
      }

      expect(stateChanges).toEqual([]);
    });
  });

  describe('start-up question', () => {
    let startup: ActivityDetector;

    beforeEach(() => {
      startup = new ActivityDetector({
        activityPatterns: { askingPatterns: ['Trust it now', 'Continue anyway'] },
        startupQuestionPatterns: ['Trust it now'],
        terminalSize: { cols: 120, rows: 30 },
        ...TEST_TIMEOUTS,
      });
    });

    afterEach(() => {
      startup.dispose();
    });

    function show(tick: (ms: number) => void, text: string): void {
      startup.processOutput(text);
      tick(TEST_TIMEOUTS.debounceMs + 1);
    }

    it('tells the start-up question apart from another question', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        show((ms) => c.tick(ms), 'Continue anyway');
        expect(startup.getState()).toBe('asking');
        expect(startup.isStartupQuestion()).toBe(false);

        // A screen positioned by cursor moves loses the spaces between words.
        show((ms) => c.tick(ms), '\x1b[2J\x1b[HTrustitnow');
        expect(startup.getState()).toBe('asking');
        expect(startup.isStartupQuestion()).toBe(true);
      });
    });

    it('is false once the question is left', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        show((ms) => c.tick(ms), 'Trust it now');
        startup.clearUserTyping(false);
        expect(startup.isStartupQuestion()).toBe(false);
      });
    });

    it.each(['Trust it now', 'Continue anyway'])('reads %s as asking again while it stays on the screen after Enter', (text) => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        show((ms) => c.tick(ms), text);
        startup.clearUserTyping(false);
        expect(startup.getState()).toBe('idle');
        show((ms) => c.tick(ms), '\r\n$ ');

        expect(startup.getState()).toBe('asking');
      });
    });

    it('reads as idle once the screen no longer shows the question', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        show((ms) => c.tick(ms), 'Trust it now');
        startup.clearUserTyping(false);
        show((ms) => c.tick(ms), '\x1b[2J\x1b[H$ ');

        expect(startup.getState()).toBe('idle');
      });
    });
  });

  describe('getTimeSinceLastOutput', () => {
    it('should return time since last output', () => {
      travel(new Date('2025-01-01T00:00:00Z'), (c) => {
        detector.processOutput('test');
        c.tick(100);
        expect(detector.getTimeSinceLastOutput()).toBe(100);
      });
    });
  });
});
