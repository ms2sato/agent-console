/**
 * The built-in agent's asking patterns against the recorded screens.
 *
 * The `screen-*.json` recordings are of Claude Code 2.1.358. `chunks` of a
 * dialog recording ends with a dialog on the screen and the process alive.
 * `screen-answer-*` and `screen-prose-*` end with a finished answer (`-short`:
 * the screen is not yet full, `-full`: it is full). The recordings are made
 * again when the CLI's menu changes.
 *
 * Measured reach over the finished answers. With the six sentence-like patterns
 * put back, prose-a-full, prose-b-full and prose-c-full fail at both sizes. The
 * other finished answers pass either way: the `-short` ones have no answer text
 * in the rows read, and prose-d-full has its two numbers on separate lines.
 * With the menu cursor pattern removed, both plan cases fail.
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import type { AgentActivityState } from '@agent-console/shared';
import { ActivityDetector, type ActivityDetectorOptions } from '../../activity-detector.js';
import { travel } from '../../../test/time-travel.js';
import { claudeCodeAgent } from '../claude-code.js';

const SETTLE_MS = 5000;
const FIXTURES = join(import.meta.dir, 'fixtures');
const SIZES = ['120x30', '100x40'];
const PATTERNS = claudeCodeAgent.activityPatterns?.askingPatterns ?? [];

const FOOTER = 'to navigate.*enter to select.*esc to cancel';
const CURSOR = '❯\\s+\\d+\\.\\s';
const TRUST = 'Yes, I trust this folder';

// Each dialog recording and the patterns that match it
const DIALOGS: Record<string, string[]> = {
  bash: [CURSOR],
  edit: [CURSOR],
  write: [CURSOR],
  webfetch: [CURSOR],
  mcp: [CURSOR],
  plan: [CURSOR],
  question: [FOOTER, CURSOR],
  twoquestions: [FOOTER, CURSOR],
  longquestion: [FOOTER],
  'ended-bash-digit': [CURSOR],
  'ended-bash-esc': [CURSOR],
  'ended-question-digit': [FOOTER, CURSOR],
  'ended-question-esc': [FOOTER, CURSOR],
  'ended-longquestion-esc': [FOOTER],
  'keys-bash-arrows': [CURSOR],
  'keys-question-arrows': [FOOTER, CURSOR],
  'keys-longquestion-arrows': [FOOTER],
  'keys-twoquestions-next': [FOOTER, CURSOR],
  'keys-twolong-next': [FOOTER],
  'keys-twolong-submit': [FOOTER],
  'trustfolder-esc': [TRUST],
  'trustfolder-no': [TRUST],
  'trustrepo-esc': [TRUST],
  'trustrepo-no': [TRUST],
};

const FINISHED_ANSWERS = [
  'answer-120x30',
  ...['a', 'b', 'c', 'd'].flatMap((answer) =>
    ['short', 'full'].flatMap((fill) => SIZES.map((size) => `prose-${answer}-${fill}-${size}`)),
  ),
];

const CASES = [
  ...Object.entries(DIALOGS).flatMap(([dialog, matching]) =>
    SIZES.map((size) => ({ name: `${dialog}-${size}`, matching, state: 'asking' as AgentActivityState })),
  ),
  ...FINISHED_ANSWERS.map((name) => ({ name, matching: [] as string[], state: 'idle' as AgentActivityState })),
];

interface Recording {
  cols: number;
  rows: number;
  chunks: string[];
}

/** The state each detector has after the same output. */
function statesAfter(
  terminalSize: ActivityDetectorOptions['terminalSize'],
  patternLists: string[][],
  chunks: string[],
): AgentActivityState[] {
  const detectors = patternLists.map(
    (askingPatterns) => new ActivityDetector({ activityPatterns: { askingPatterns }, terminalSize }),
  );
  try {
    travel(new Date('2025-01-01T00:00:00Z'), (time) => {
      for (const detector of detectors) {
        for (const chunk of chunks) detector.processOutput(chunk);
      }
      time.tick(SETTLE_MS);
    });
    return detectors.map((detector) => detector.getState());
  } finally {
    for (const detector of detectors) detector.dispose();
  }
}

describe("Claude Code's asking patterns (recordings of Claude Code 2.1.358)", () => {
  it('are this list', () => {
    expect(
      PATTERNS,
      'A pattern must match something only a dialog draws. A sentence that an answer can contain is not a pattern (see the comment above ASKING_PATTERNS).',
    ).toEqual([
      'Enter to select.*to navigate.*Esc to cancel',
      FOOTER,
      'Esc to cancel.*Tab to add',
      CURSOR,
      '╰─+╯\\s*>\\s*$',
      TRUST,
      'Yes, I trust this repository',
    ]);
  });

  it('have a case for every recording', () => {
    // Not node:fs, which is the fake file system once another file in this process has loaded it.
    const recorded = [...new Bun.Glob('screen-*.json').scanSync(FIXTURES)].map((file) =>
      file.slice('screen-'.length, -'.json'.length),
    );

    expect(CASES.map((c) => c.name).sort()).toEqual(recorded.sort());
  });

  it.each(CASES)('$name: $state, matched by $matching', async ({ name, matching, state }) => {
    const { cols, rows, chunks }: Recording = await Bun.file(join(FIXTURES, `screen-${name}.json`)).json();
    // An empty recording would let every "idle" expectation pass
    expect(chunks.length).toBeGreaterThan(0);

    const [whole, ...single] = statesAfter({ cols, rows }, [PATTERNS, ...PATTERNS.map((p) => [p])], chunks);

    expect(whole).toBe(state);
    expect(PATTERNS.filter((_, i) => single[i] === 'asking')).toEqual(matching);
  });

  describe('the 12 rows that are read', () => {
    const size = { cols: 120, rows: 30 };
    const stateOf = (screen: string) => statesAfter(size, [PATTERNS], [screen])[0];
    const MENU_ROW = '❯ 1. Yes';

    it('a menu-like row in a finished answer, above the last 12 rows, is not asking', () => {
      expect(stateOf(`${MENU_ROW}${'\r\ntext'.repeat(12)}`)).toBe('idle');
      // The same row as the first of the 12 is read
      expect(stateOf(`${MENU_ROW}${'\r\ntext'.repeat(11)}`)).toBe('asking');
    });

    it('a dialog whose footer is out of the rows but whose cursor row is in them is asking', () => {
      expect(stateOf(`A question\r\n${MENU_ROW}\r\n  2. No`)).toBe('asking');
    });
  });
});
