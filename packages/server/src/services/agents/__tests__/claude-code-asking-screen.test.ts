/**
 * Replays terminal recordings that carry their size through the real
 * ActivityDetector with the built-in Claude Code patterns.
 *
 * Each `screen-*.json` fixture is {cols, rows, chunks, after?}. `chunks` ends
 * with a dialog on the screen, except `screen-answer-*`. `after` is the output
 * after the keys named by the fixture: an answer for the dialog kinds and for
 * `ended-*`, keys that stay inside the dialog for `keys-*`.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { join } from 'node:path';
import { ActivityDetector } from '../../activity-detector.js';
import { travel } from '../../../test/time-travel.js';
import { claudeCodeAgent } from '../claude-code.js';
import { startupQuestionPatternsFor } from '../startup-question-patterns.js';

const SETTLE_MS = 5000;
const SIZES = ['120x30', '100x40'];
const DIALOGS = ['bash', 'edit', 'write', 'webfetch', 'mcp', 'question', 'twoquestions', 'longquestion', 'plan'];
const TRUST_DIALOGS = ['trustfolder-no', 'trustrepo-no'];
const ENDED = ['bash-esc', 'question-esc', 'bash-digit', 'question-digit'];
const IN_DIALOG = ['bash-arrows', 'question-arrows', 'twoquestions-next'];

const atEverySize = (names: string[]) => names.flatMap((name) => SIZES.map((size) => `${name}-${size}`));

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

  afterEach(() => {
    detector.dispose();
  });

  function replay(
    { cols, rows }: Recording,
    run: (feed: (chunks: string[]) => void) => void,
  ): void {
    detector = new ActivityDetector({
      activityPatterns: claudeCodeAgent.activityPatterns,
      startupQuestionPatterns: startupQuestionPatternsFor(claudeCodeAgent),
      terminalSize: { cols, rows },
    });
    travel(new Date('2025-01-01T00:00:00Z'), (time) => {
      run((chunks) => {
        for (const chunk of chunks) detector.processOutput(chunk);
        time.tick(SETTLE_MS);
      });
    });
  }

  it.each(atEverySize([...DIALOGS, ...TRUST_DIALOGS]))('%s: the dialog reads as asking', async (name) => {
    const recording = await load(name);

    replay(recording, (feed) => {
      feed(recording.chunks);

      expect(detector.getState()).toBe('asking');
    });
  });

  it('answer-120x30: a finished answer reads as idle', async () => {
    const recording = await load('answer-120x30');

    replay(recording, (feed) => {
      feed(recording.chunks);

      expect(detector.getState()).toBe('idle');
    });
  });

  it.each(atEverySize([...DIALOGS, ...ENDED.map((name) => `ended-${name}`)]))(
    '%s: after the dialog is over, with the process alive, does not read as asking',
    async (name) => {
      const recording = await load(name);

      replay(recording, (feed) => {
        feed(recording.chunks);
        expect(detector.getState()).toBe('asking');

        feed(recording.after ?? []);

        expect(recording.after?.length).toBeGreaterThan(0);
        expect(detector.getState()).not.toBe('asking');
      });
    },
  );

  it.each(atEverySize(IN_DIALOG.map((name) => `keys-${name}`)))(
    '%s: keys that stay inside the dialog keep it asking',
    async (name) => {
      const recording = await load(name);

      replay(recording, (feed) => {
        feed(recording.chunks);
        expect(detector.getState()).toBe('asking');

        feed(recording.after ?? []);

        expect(recording.after?.length).toBeGreaterThan(0);
        expect(detector.getState()).toBe('asking');
      });
    },
  );

  it.each(atEverySize(TRUST_DIALOGS))(
    '%s: the question stays on the screen until the process has ended',
    async (name) => {
      const recording = await load(name);

      replay(recording, (feed) => {
        feed(recording.chunks);
        feed(recording.after ?? []);
        expect(detector.getState()).toBe('asking');

        detector.processEnded();

        expect(recording.after?.length).toBeGreaterThan(0);
        expect(detector.getState()).toBe('idle');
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
});
