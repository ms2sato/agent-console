import { describe, it, expect } from 'bun:test';
import {
  BOOTSTRAP_DECISIONS,
  buildBootstrapReport,
  logBootstrapReport,
  type BootstrapEntryResult,
  type BootstrapLogger,
} from '../report.js';

function capture() {
  const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  const logger: BootstrapLogger = {
    info: (obj, msg) => void lines.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj, msg) => void lines.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => void lines.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };
  return { lines, logger };
}

const ENTRIES: BootstrapEntryResult[] = [
  { kind: 'repository', key: 'a', decision: 'exists', resourceId: 'r1' },
  { kind: 'repository', key: 'b', decision: 'create', resourceId: 'r2' },
  { kind: 'repository', key: 'c', decision: 'adopt', resourceId: 'r3' },
  { kind: 'repository', key: 'd', decision: 'recreate', resourceId: 'r4' },
  { kind: 'repository', key: 'e', decision: 'failed', reason: 'path does not exist' },
  { kind: 'inboundWebhook', key: 'ep', decision: 'skipped', reason: 'repository "e" failed' },
];

describe('buildBootstrapReport', () => {
  it('counts every decision, including the ones with zero entries', () => {
    const report = buildBootstrapReport(false, ENTRIES, []);
    expect(report.counts).toEqual({ exists: 1, create: 1, adopt: 1, recreate: 1, failed: 1, skipped: 1, deferred: 0 });
    expect(Object.keys(buildBootstrapReport(true, [], []).counts)).toEqual([...BOOTSTRAP_DECISIONS]);
  });
});

describe('logBootstrapReport', () => {
  it('a child entry line carries the parent link change and its failures', () => {
    const lines: object[] = [];
    const logger = { info: (obj: object) => void lines.push(obj), warn: () => {}, error: () => {} };
    const link = {
      parentLinkUpdated: true,
      parentLinkWouldChange: true,
      previousParentSessionId: 'old',
      parentSessionId: 'new',
      parentLinkFailed: true,
      parentMessageFailed: true,
    };

    logBootstrapReport(logger, buildBootstrapReport(false, [{ kind: 'session', key: 'helper', decision: 'exists', ...link }], []));

    expect(lines[0]).toEqual({ kind: 'session', key: 'helper', ...link });
  });

  it('real run: one line per entry with its own level and wording', () => {
    const { lines, logger } = capture();
    logBootstrapReport(logger, buildBootstrapReport(false, ENTRIES, []));
    expect(lines.slice(0, 6).map((l) => [l.level, l.msg])).toEqual([
      ['info', 'Bootstrap: exists'],
      ['info', 'Bootstrap: created'],
      ['info', 'Bootstrap: adopted'],
      ['warn', 'Bootstrap: recreated'],
      ['error', 'Bootstrap: entry failed'],
      ['warn', 'Bootstrap: entry skipped'],
    ]);
    expect(lines[4]!.obj).toEqual({ kind: 'repository', key: 'e', reason: 'path does not exist' });
  });

  it('dry run: the same decisions are worded would create / would adopt / would recreate', () => {
    const { lines, logger } = capture();
    logBootstrapReport(logger, buildBootstrapReport(true, ENTRIES, []));
    expect(lines.slice(1, 4).map((l) => l.msg)).toEqual([
      'Bootstrap: would create',
      'Bootstrap: would adopt',
      'Bootstrap: would recreate',
    ]);
  });

  it('ends with a start report listing every key, kind and decision with counts', () => {
    const { lines, logger } = capture();
    logBootstrapReport(
      logger,
      buildBootstrapReport(false, ENTRIES, [{ kind: 'repository', key: 'old', resourceId: 'r9' }]),
    );
    const last = lines[lines.length - 1]!;
    expect(last.msg).toBe('Bootstrap: start report');
    expect(last.obj.entries).toEqual(ENTRIES.map((e) => ({ kind: e.kind, key: e.key, decision: e.decision })));
    expect(last.obj.notInConfig).toBe(1);
    expect(lines.some((l) => l.msg === 'Bootstrap: bound but no longer in the config, left as is')).toBe(true);
  });

  it('an exists line carries the restart prompt flag that is set, and only that one', () => {
    const { lines, logger } = capture();
    logBootstrapReport(
      logger,
      buildBootstrapReport(
        false,
        [
          { kind: 'session', key: 'sent', decision: 'exists', restartPromptSent: true },
          { kind: 'session', key: 'waiting', decision: 'exists', restartPromptQueued: true },
          { kind: 'session', key: 'paused', decision: 'exists', restartPromptSkipped: true },
          { kind: 'session', key: 'bad', decision: 'exists', restartPromptFailed: true },
          { kind: 'session', key: 'none', decision: 'exists' },
        ],
        [],
      ),
    );
    expect(lines.slice(0, 5).map((l) => l.obj)).toEqual([
      { kind: 'session', key: 'sent', restartPromptSent: true },
      { kind: 'session', key: 'waiting', restartPromptQueued: true },
      { kind: 'session', key: 'paused', restartPromptSkipped: true },
      { kind: 'session', key: 'bad', restartPromptFailed: true },
      { kind: 'session', key: 'none' },
    ]);
  });

  it('an entry line never carries the reason of a non-failed decision or an unset resource id', () => {
    const { lines, logger } = capture();
    logBootstrapReport(logger, buildBootstrapReport(false, [{ kind: 'repository', key: 'x', decision: 'create', reason: 'MARKER-reason' }], []));
    expect(lines[0]!.obj).toEqual({ kind: 'repository', key: 'x' });
    expect(JSON.stringify(lines)).not.toContain('MARKER-reason');
  });
});
