/**
 * Pure-function coverage for `scripts/smoke/probe-sdk-sandbox-settings-interaction.ts`.
 *
 * The probe is free (stub Anthropic API) but still spawns the real
 * `@anthropic-ai/claude-agent-sdk` and a real `bwrap`-sandboxed `claude` CLI
 * subprocess, so its measurement is never run here. This file imports the
 * exported argument parser and the access-verdict classifiers directly;
 * importing the module runs nothing (the `import.meta.main` guard at the
 * foot of that file).
 */
import { describe, it, expect } from 'bun:test';
import {
  PROBE_EXIT,
  parseArgs,
  shq,
  classifyRead,
  classifyWriteMarker,
  classifyHttp,
  classifySocket,
} from '../probe-sdk-sandbox-settings-interaction.js';

describe('probe-sdk-sandbox-settings-interaction exit codes', () => {
  it('assigns each outcome a distinct code', () => {
    expect(new Set([PROBE_EXIT.MEASURED, PROBE_EXIT.INCONCLUSIVE, PROBE_EXIT.HARNESS]).size).toBe(3);
    expect(PROBE_EXIT.MEASURED).toBe(0);
    expect(PROBE_EXIT.INCONCLUSIVE).toBe(1);
    expect(PROBE_EXIT.HARNESS).toBe(2);
  });
});

describe('parseArgs', () => {
  it('defaults to both groups when no flag is given', () => {
    expect(parseArgs([])).toEqual({ groups: ['m1', 'm2'], help: false });
  });

  it('selects a single group when its flag is given', () => {
    expect(parseArgs(['--m1'])).toEqual({ groups: ['m1'], help: false });
    expect(parseArgs(['--m2'])).toEqual({ groups: ['m2'], help: false });
  });

  it('selects both groups when both flags are given, regardless of order', () => {
    expect(parseArgs(['--m2', '--m1'])).toEqual({ groups: ['m1', 'm2'], help: false });
  });

  it('short-circuits to help and ignores other flags when --help is present', () => {
    expect(parseArgs(['--help'])).toEqual({ groups: [], help: true });
    expect(parseArgs(['--m1', '-h'])).toEqual({ groups: [], help: true });
  });

  it('throws on an unrecognized flag', () => {
    expect(() => parseArgs(['--bogus'])).toThrow('unrecognized argument: --bogus');
  });
});

describe('shq', () => {
  it('wraps a plain path in single quotes', () => {
    expect(shq('/tmp/foo')).toBe("'/tmp/foo'");
  });

  it('escapes an embedded single quote', () => {
    expect(shq("it's/a/path")).toBe(`'it'\\''s/a/path'`);
  });
});

describe('classifyRead', () => {
  const marker = 'MY-MARKER';

  it('reads ALLOWED when the marker is present', () => {
    expect(classifyRead('MY-MARKER\n', marker)).toBe('ALLOWED');
  });

  it('reads DENIED on a Permission denied phrase (file-level deny)', () => {
    expect(classifyRead('cat: /x: Permission denied', marker)).toBe('DENIED');
  });

  it('reads DENIED on a No such file or directory phrase (directory-level deny, measured ENOENT shape)', () => {
    expect(classifyRead('cat: /x/y: No such file or directory', marker)).toBe('DENIED');
  });

  it('reads UNEXPECTED when neither the marker nor a recognized denial phrase appears', () => {
    expect(classifyRead('something else entirely', marker)).toBe('UNEXPECTED');
  });
});

describe('classifyWriteMarker', () => {
  it('reads ALLOWED on the WRITE_OK marker', () => {
    expect(classifyWriteMarker('WRITE_OK')).toBe('ALLOWED');
  });

  it('reads DENIED on the WRITE_DENIED marker', () => {
    expect(classifyWriteMarker('WRITE_DENIED')).toBe('DENIED');
  });

  it('reads UNEXPECTED when neither marker appears', () => {
    expect(classifyWriteMarker('some unrelated output')).toBe('UNEXPECTED');
  });
});

describe('classifyHttp', () => {
  it('reads OK on a bare 200', () => {
    expect(classifyHttp('200')).toBe('OK');
  });

  it('reads BLOCKED on a bare 403', () => {
    expect(classifyHttp('403')).toBe('BLOCKED');
  });

  it('reads BLOCKED on the measured sandbox-denial shape (curl exit 56 plus a <sandbox_violations> tag, not a bare 000)', () => {
    const measured =
      '[is_error] Exit code 56 | curl: (56) CONNECT tunnel failed, response 403\n000\n<sandbox_violations>\ndeny network-outbound example.org:443 (host is not on the allow list)\n</sandbox_violations>';
    expect(classifyHttp(measured)).toBe('BLOCKED');
  });

  it('reads UNEXPECTED on an unrecognized shape', () => {
    expect(classifyHttp('curl: (6) Could not resolve host')).toBe('UNEXPECTED');
  });
});

describe('classifySocket', () => {
  it('reads ALLOWED on the SOCKET_OK marker', () => {
    expect(classifySocket('SOCKET_OK')).toBe('ALLOWED');
  });

  it('reads DENIED on anything else, including a PermissionError traceback', () => {
    expect(classifySocket('PermissionError: [Errno 1] Operation not permitted')).toBe('DENIED');
  });
});
