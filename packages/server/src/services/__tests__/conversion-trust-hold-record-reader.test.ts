/**
 * The hold with no record reader injected: it reads through the default one.
 * Only the run as the session's account is stubbed.
 */
import {
  installConversionHoldHarness,
  h,
  resumed,
  held,
  rowsOf,
  typed,
  ready,
  settle,
  until,
} from './conversion-hold-harness.js';
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as elevation from '../privilege-elevation.js';
import { SCRIPT_END_MARKER } from '../claude-conversation-tip.js';
import { rootLogger } from '../../lib/logger.js';
import type { ConversionTrustHoldSeams } from '../conversion-trust-hold.js';

const READER_WARNING = "Could not read the CLI's session records";

/** What the record script prints for a CLI that is the PTY's root process. */
function printedRecord(command: string): string {
  const pid = Number(/awk -v r=(\d+)/.exec(command)![1]);
  const record = { pid, sessionId: 'conversation-1', cwd: '/test/path', procStart: '7', kind: 'interactive' };
  return ['AC_EXPECTED:/cfg', 'AC_HOME:/cfg', `AC_PROC:${pid}:7:`, `AC_RECORD:${JSON.stringify(record)}`, SCRIPT_END_MARKER, ''].join('\n');
}

describe('holding the completion message with the default record reader', () => {
  installConversionHoldHarness();

  let readable: boolean;
  let reads: number;
  let runs: ReturnType<typeof spyOn<typeof elevation, 'runAsUser'>>;

  beforeEach(() => {
    // The harness always injects a reader; take it out so that the default one is used.
    const holds = h.manager['conversionHolds'] as unknown as { deps: ConversionTrustHoldSeams };
    delete holds.deps.readLive;
    readable = true;
    reads = 0;
    runs = spyOn(elevation, 'runAsUser').mockImplementation(async (opts) => {
      reads++;
      return {
        stdout: readable ? printedRecord(opts.command) : '',
        stderr: '',
        exitCode: readable ? 0 : 3,
        timedOut: false,
        cwdFailed: false,
      };
    });
  });

  afterEach(() => {
    runs.mockRestore();
  });

  it('delivers once the record it reads is live', async () => {
    const { session, pty, from } = await resumed();

    await until(async () => (await rowsOf(session.id)).length === 0);
    expect(typed(pty, from)[0]).toContain('CONVERSION-NOTICE');
    expect(reads).toBeGreaterThan(0);
    expect(runs.mock.calls[0]![0]).toMatchObject({ username: 'shared1', timeoutMs: 30_000 });
  });

  it('warns once about a read that keeps failing', async () => {
    readable = false;
    const warn = spyOn(rootLogger, 'warn');
    try {
      const { pty } = await held();
      await settle();
      const before = reads;
      ready(pty);
      await until(() => reads > before);
      await settle();

      expect(warn.mock.calls.filter((call) => call[1] === READER_WARNING)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});
