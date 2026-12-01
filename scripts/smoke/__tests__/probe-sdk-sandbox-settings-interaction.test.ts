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
  classifyBind,
  classifyReadToolDenial,
  withoutWidenGuards,
  findMissingTools,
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

  it('--d2 is EXPLICIT-ONLY: never part of the default, selectable alone or combined', () => {
    expect(parseArgs(['--d2'])).toEqual({ groups: ['d2'], help: false });
    expect(parseArgs(['--m1', '--d2'])).toEqual({ groups: ['m1', 'd2'], help: false });
    // The bare default must stay exactly ['m1', 'm2'] -- unchanged by --d2's existence.
    expect(parseArgs([])).toEqual({ groups: ['m1', 'm2'], help: false });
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

  it('reads UNEXPECTED, not BLOCKED, on a bare undiagnosed 403 -- it could be the DESTINATION\'s own 403, not the sandbox\'s (CodeRabbit finding, PR #2364 4th review)', () => {
    expect(classifyHttp('403')).toBe('UNEXPECTED');
  });

  it('reads BLOCKED on the measured sandbox-denial shape (curl exit 56 plus a <sandbox_violations> tag, not a bare 000)', () => {
    const measured =
      '[is_error] Exit code 56 | curl: (56) CONNECT tunnel failed, response 403\n000\n<sandbox_violations>\ndeny network-outbound example.org:443 (host is not on the allow list)\n</sandbox_violations>';
    expect(classifyHttp(measured)).toBe('BLOCKED');
  });

  it('reads UNEXPECTED on an unrecognized shape', () => {
    expect(classifyHttp('curl: (6) Could not resolve host')).toBe('UNEXPECTED');
  });

  it('reads UNEXPECTED, not BLOCKED, on an ordinary curl failure that also ends in a bare 000 (CodeRabbit finding, PR #2358)', () => {
    // A DNS resolution failure ends with %{http_code}=000 too, exactly like
    // a real sandbox denial, but carries no sandbox-specific diagnostic.
    // Misclassifying this as BLOCKED could produce a false
    // settings-precedence finding in runM1Override.
    const dnsFailure = '[is_error] Exit code 6 | curl: (6) Could not resolve host: example.invalid\n000';
    expect(classifyHttp(dnsFailure)).toBe('UNEXPECTED');
  });
});

describe('classifySocket', () => {
  it('reads ALLOWED on the SOCKET_OK marker', () => {
    expect(classifySocket('SOCKET_OK')).toBe('ALLOWED');
  });

  it('reads DENIED on a PermissionError traceback', () => {
    expect(classifySocket('PermissionError: [Errno 1] Operation not permitted')).toBe('DENIED');
  });

  it('reads DENIED on a bare "Permission denied" phrase', () => {
    expect(classifySocket('socket.error: Permission denied')).toBe('DENIED');
  });

  it('reads UNEXPECTED on an empty string, never a false DENIED (CodeRabbit finding, PR #2358)', () => {
    // An empty tool_result (the turn never produced one) must not be
    // misread as a sandbox denial.
    expect(classifySocket('')).toBe('UNEXPECTED');
  });

  it('reads UNEXPECTED on an unrelated error', () => {
    expect(classifySocket('TypeError: something unrelated blew up')).toBe('UNEXPECTED');
  });
});

describe('classifyBind', () => {
  it('reads ALLOWED on the BIND_OK marker', () => {
    expect(classifyBind('BIND_OK')).toBe('ALLOWED');
  });

  it('reads DENIED on the bind()-scoped BIND_DENIED marker', () => {
    expect(classifyBind("BIND_DENIED: [Errno 1] Operation not permitted")).toBe('DENIED');
  });

  it('reads UNEXPECTED on a bare PermissionError traceback (socket CREATION failed, outside the bind()-scoped try/except -- must not be read as a bind() denial)', () => {
    expect(classifyBind('PermissionError: [Errno 1] Operation not permitted')).toBe('UNEXPECTED');
  });

  it('reads UNEXPECTED on an empty string, never a false DENIED', () => {
    expect(classifyBind('')).toBe('UNEXPECTED');
  });
});

describe('classifyReadToolDenial', () => {
  const marker = 'MY-MARKER';

  it('reads ALLOWED when the marker is present', () => {
    expect(classifyReadToolDenial('MY-MARKER\n', marker)).toBe('ALLOWED');
  });

  it('reads DENIED on the Read tool\'s exact measured denial text (asrt-task0-probe-findings.md line 331)', () => {
    expect(
      classifyReadToolDenial('<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>', marker),
    ).toBe('DENIED');
  });

  it('reads UNEXPECTED when neither the marker nor the denial text appears', () => {
    expect(classifyReadToolDenial('something else entirely', marker)).toBe('UNEXPECTED');
  });
});

describe('withoutWidenGuards', () => {
  it('removes allowAllUnixSockets and allowLocalBinding from network, and disabled from filesystem', () => {
    const opts = {
      enabled: true,
      network: { allowedDomains: ['x.com'], allowAllUnixSockets: false, allowLocalBinding: false },
      filesystem: { denyWrite: ['/a'], disabled: false },
    };
    const result = withoutWidenGuards(opts);
    expect('allowAllUnixSockets' in (result.network as object)).toBe(false);
    expect('allowLocalBinding' in (result.network as object)).toBe(false);
    expect('disabled' in (result.filesystem as object)).toBe(false);
    // Everything else passes through unchanged.
    expect((result.network as { allowedDomains: string[] }).allowedDomains).toEqual(['x.com']);
    expect((result.filesystem as { denyWrite: string[] }).denyWrite).toEqual(['/a']);
    expect(result.enabled).toBe(true);
  });

  it('does not mutate the input object', () => {
    const opts = { network: { allowAllUnixSockets: true }, filesystem: { disabled: true } };
    withoutWidenGuards(opts);
    expect(opts.network.allowAllUnixSockets).toBe(true);
    expect(opts.filesystem.disabled).toBe(true);
  });

  it('tolerates a missing network/filesystem key', () => {
    expect(() => withoutWidenGuards({})).not.toThrow();
  });
});

describe('findMissingTools', () => {
  it('returns an empty array when every tool resolves', () => {
    expect(findMissingTools(() => '/usr/bin/fake')).toEqual([]);
  });

  it('names each tool that does not resolve', () => {
    const which = (name: string) => (name === 'curl' ? null : '/usr/bin/fake');
    expect(findMissingTools(which)).toEqual(['curl']);
  });

  it('names every missing tool when none resolve', () => {
    expect(findMissingTools(() => null)).toEqual(['bwrap', 'curl', 'python3']);
  });
});
