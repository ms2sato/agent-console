import { describe, it, expect } from 'bun:test';
import {
  findCredentialedProxyEnvAssignments,
  redactProxyCredential,
  extractHostPort,
  extractUserinfo,
  splitHostPort,
  basicAuthFromUserinfo,
  isSocatProcessLine,
  parseArgs,
  resolveDevAsrtCliPath,
} from '../probe-asrt-proxy-token-cross-user.ts';

/**
 * Pure-logic coverage for `probe-asrt-proxy-token-cross-user.ts`, the Issue
 * #2353 hand-off tool. This file deliberately does NOT exercise either
 * subcommand's runtime behavior (spawning `srt`, polling `ps`, opening a
 * real TCP connection) -- that is a manual, two-real-OS-user tool by
 * design, not something a CI-shaped unit test can or should drive. What it
 * covers is every pure, exported function: credential detection, redaction,
 * the Proxy-Authorization base64 transform, host:port splitting, argument
 * parsing, and `srt` CLI path resolution.
 */

const SAMPLE_PS_LINE_WITH_CREDENTIAL =
  'alice  1234  1  bash -c HTTPS_PROXY=http://srt.abc123:s3cr3t-token@localhost:3128 sleep 60';

describe('findCredentialedProxyEnvAssignments', () => {
  it('finds a credentialed HTTPS_PROXY assignment in a ps-shaped line', () => {
    const result = findCredentialedProxyEnvAssignments(SAMPLE_PS_LINE_WITH_CREDENTIAL);
    expect(result).toEqual(['HTTPS_PROXY=http://srt.abc123:s3cr3t-token@localhost:3128']);
  });

  it('finds HTTP_PROXY and ALL_PROXY assignments too', () => {
    const line = 'HTTP_PROXY=http://u:p@host:1 ALL_PROXY=socks5://u2:p2@host2:2';
    const result = findCredentialedProxyEnvAssignments(line);
    expect(result).toEqual(['HTTP_PROXY=http://u:p@host:1', 'ALL_PROXY=socks5://u2:p2@host2:2']);
  });

  it('is case-insensitive on the env var key', () => {
    const result = findCredentialedProxyEnvAssignments('https_proxy=http://u:p@host:1');
    expect(result).toEqual(['https_proxy=http://u:p@host:1']);
  });

  it('does NOT match a plain proxy URL with no userinfo (boundary: not every HTTPS_PROXY is a credential leak)', () => {
    const result = findCredentialedProxyEnvAssignments('HTTPS_PROXY=http://localhost:3128');
    expect(result).toEqual([]);
  });

  it('returns an empty array for a line with no proxy assignment at all (boundary: empty input)', () => {
    expect(findCredentialedProxyEnvAssignments('')).toEqual([]);
    expect(findCredentialedProxyEnvAssignments('alice 1234 1 bash -c sleep 60')).toEqual([]);
  });
});

describe('redactProxyCredential', () => {
  it('replaces only the credential, keeping the scheme, key and host:port', () => {
    const redacted = redactProxyCredential('HTTPS_PROXY=http://srt.abc123:s3cr3t-token@localhost:3128');
    expect(redacted).toBe('HTTPS_PROXY=http://srt.abc123:<REDACTED>@localhost:3128');
    expect(redacted).not.toContain('s3cr3t-token');
  });

  it('is the equivalent of Task 0\'s own sed redaction pattern (asrt-task0-probe-findings.md Q2.3)', () => {
    // sed -E 's#(//[^:]*:)[^@]*@#\1<REDACTED>@#'
    const redacted = redactProxyCredential('HTTPS_PROXY http://srt.someid:atoken@localhost:3128');
    expect(redacted).toBe('HTTPS_PROXY http://srt.someid:<REDACTED>@localhost:3128');
  });
});

describe('extractHostPort / extractUserinfo', () => {
  it('extracts host:port and userinfo from a credentialed assignment', () => {
    const assignment = 'HTTPS_PROXY=http://srt.abc123:s3cr3t-token@localhost:3128';
    expect(extractHostPort(assignment)).toBe('localhost:3128');
    expect(extractUserinfo(assignment)).toBe('srt.abc123:s3cr3t-token');
  });

  it('returns null for an assignment with no credential (boundary)', () => {
    expect(extractHostPort('HTTPS_PROXY=http://localhost:3128')).toBeNull();
    expect(extractUserinfo('HTTPS_PROXY=http://localhost:3128')).toBeNull();
  });
});

describe('splitHostPort', () => {
  it('splits a host:port string', () => {
    expect(splitHostPort('localhost:3128')).toEqual(['localhost', 3128]);
  });

  it('returns an undefined port when there is no :port suffix (boundary)', () => {
    expect(splitHostPort('localhost')).toEqual(['localhost', undefined]);
  });

  it('returns an undefined port for a non-numeric suffix (boundary: malformed input)', () => {
    expect(splitHostPort('localhost:notaport')).toEqual(['localhost', undefined]);
  });
});

describe('basicAuthFromUserinfo', () => {
  it('base64-encodes the literal user:pass bytes (standard HTTP Basic transform)', () => {
    expect(basicAuthFromUserinfo('alice:wonderland')).toBe(Buffer.from('alice:wonderland').toString('base64'));
    // Known value, independently computed, so a regression in the transform
    // itself (not just a round-trip with Buffer) is caught.
    expect(basicAuthFromUserinfo('alice:wonderland')).toBe('YWxpY2U6d29uZGVybGFuZA==');
  });

  it('round-trips through base64 decoding back to the original userinfo', () => {
    const encoded = basicAuthFromUserinfo('srt.abc123:s3cr3t-token');
    expect(Buffer.from(encoded, 'base64').toString('utf-8')).toBe('srt.abc123:s3cr3t-token');
  });
});

describe('isSocatProcessLine', () => {
  it('matches a line naming a socat process', () => {
    expect(isSocatProcessLine('alice 999 1 socat TCP6-LISTEN:3128,fork TCP:localhost:4000')).toBe(true);
  });

  it('does not match an unrelated line (boundary)', () => {
    expect(isSocatProcessLine('alice 999 1 sleep 60')).toBe(false);
  });
});

describe('parseArgs', () => {
  it('returns "help" for no arguments', () => {
    expect(parseArgs([])).toBe('help');
  });

  it('returns "help" for --help / -h at the top level', () => {
    expect(parseArgs(['--help'])).toBe('help');
    expect(parseArgs(['-h'])).toBe('help');
  });

  it('parses spawn-as-a with defaults', () => {
    expect(parseArgs(['spawn-as-a'])).toEqual({ subcommand: 'spawn-as-a', durationSeconds: 60, cliPath: undefined });
  });

  it('parses spawn-as-a with --duration-seconds and --cli-path', () => {
    expect(parseArgs(['spawn-as-a', '--duration-seconds', '30', '--cli-path', '/opt/asrt/dist/cli.js'])).toEqual({
      subcommand: 'spawn-as-a',
      durationSeconds: 30,
      cliPath: '/opt/asrt/dist/cli.js',
    });
  });

  it('rejects a non-positive --duration-seconds (boundary)', () => {
    expect(() => parseArgs(['spawn-as-a', '--duration-seconds', '0'])).toThrow(/positive number/);
    expect(() => parseArgs(['spawn-as-a', '--duration-seconds', 'notanumber'])).toThrow(/positive number/);
  });

  it('parses probe-as-b with defaults', () => {
    expect(parseArgs(['probe-as-b'])).toEqual({ subcommand: 'probe-as-b', intervalSeconds: 5 });
  });

  it('parses probe-as-b with --interval-seconds', () => {
    expect(parseArgs(['probe-as-b', '--interval-seconds', '10'])).toEqual({
      subcommand: 'probe-as-b',
      intervalSeconds: 10,
    });
  });

  it('rejects a non-positive --interval-seconds (boundary)', () => {
    expect(() => parseArgs(['probe-as-b', '--interval-seconds', '-1'])).toThrow(/positive number/);
  });

  it('rejects an unrecognized subcommand', () => {
    expect(() => parseArgs(['not-a-real-subcommand'])).toThrow(/unrecognized subcommand/);
  });

  it('rejects an unrecognized flag within a known subcommand', () => {
    expect(() => parseArgs(['spawn-as-a', '--bogus-flag'])).toThrow(/unrecognized argument/);
    expect(() => parseArgs(['probe-as-b', '--bogus-flag'])).toThrow(/unrecognized argument/);
  });
});

describe('resolveDevAsrtCliPath', () => {
  it('resolves to a real, existing dist/cli.js in this workspace checkout', async () => {
    // This repository's own workspace has @anthropic-ai/sandbox-runtime
    // installed under packages/server/node_modules (Issue #2353); this is
    // a filesystem-resolution check, not a claim about a production host.
    const cliPath = resolveDevAsrtCliPath();
    expect(cliPath.endsWith('dist/cli.js')).toBe(true);
    expect(await Bun.file(cliPath).exists()).toBe(true);
  });
});
