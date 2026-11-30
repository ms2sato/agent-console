import { describe, it, expect } from 'bun:test';
import {
  findCredentialedProxyEnvAssignments,
  findKeyValueCredentialedProxyAssignments,
  findSetenvCredentialedProxyAssignments,
  redactProxyCredential,
  extractHostPort,
  extractUserinfo,
  extractSocatListenPort,
  deriveSetenvProxyTargets,
  splitHostPort,
  basicAuthFromUserinfo,
  isSocatProcessLine,
  parsePsLineHeader,
  isGenuineProxyResponse,
  connectAndSendProxyAuth,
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

  // Issue #2353 CodeRabbit review: on Linux, ASRT passes the proxy URL to
  // `bwrap` as separate `--setenv NAME VALUE` argv tokens (space-separated,
  // not `=`-joined) -- the form `ps -eo args` actually shows.
  describe('the Linux --setenv KEY VALUE argv form', () => {
    it('finds a credentialed HTTPS_PROXY in --setenv form, normalized to the same KEY=value shape', () => {
      const line =
        'alice 1234 1 bwrap --unshare-user --setenv HTTPS_PROXY http://srt.abc123:s3cr3t-token@localhost:3128 -- sleep 60';
      const result = findCredentialedProxyEnvAssignments(line);
      expect(result).toEqual(['HTTPS_PROXY=http://srt.abc123:s3cr3t-token@localhost:3128']);
    });

    it('finds HTTP_PROXY and ALL_PROXY in --setenv form too, and is case-insensitive on the key', () => {
      const line =
        'root 1 0 bwrap --setenv http_proxy http://u:p@host:1 --setenv ALL_PROXY socks5://u2:p2@host2:2 -- true';
      const result = findCredentialedProxyEnvAssignments(line);
      expect(result).toEqual(['http_proxy=http://u:p@host:1', 'ALL_PROXY=socks5://u2:p2@host2:2']);
    });

    it('does NOT match a --setenv proxy URL with no userinfo (boundary: same rule as the KEY=value form)', () => {
      const result = findCredentialedProxyEnvAssignments('bwrap --setenv HTTPS_PROXY http://localhost:3128 -- true');
      expect(result).toEqual([]);
    });

    it('a normalized --setenv match round-trips through extractHostPort/extractUserinfo exactly like a KEY=value match', () => {
      const line = 'alice 1 0 bwrap --setenv HTTPS_PROXY http://srt.abc123:s3cr3t-token@localhost:3128 -- true';
      const [assignment] = findCredentialedProxyEnvAssignments(line);
      expect(assignment).toBeDefined();
      expect(extractHostPort(assignment!)).toBe('localhost:3128');
      expect(extractUserinfo(assignment!)).toBe('srt.abc123:s3cr3t-token');
      expect(redactProxyCredential(assignment!)).toBe('HTTPS_PROXY=http://srt.abc123:<REDACTED>@localhost:3128');
    });

    it('finds both forms in the same line, if somehow both are present', () => {
      const line =
        'alice 1 0 wrapper HTTPS_PROXY=http://a:b@host1:1 bwrap --setenv ALL_PROXY socks5://c:d@host2:2 -- true';
      const result = findCredentialedProxyEnvAssignments(line);
      expect(result).toEqual(['HTTPS_PROXY=http://a:b@host1:1', 'ALL_PROXY=socks5://c:d@host2:2']);
    });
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

// Issue #2353 CodeRabbit review (Finding 2): the Linux --setenv proxy form
// must connect to the socat bridge's own HOST-SIDE listen port, never to
// the sandbox-internal value found inside the --setenv assignment itself.
describe('findKeyValueCredentialedProxyAssignments / findSetenvCredentialedProxyAssignments', () => {
  it('findKeyValueCredentialedProxyAssignments matches only the KEY=value form', () => {
    const line =
      'alice 1 0 wrapper HTTPS_PROXY=http://a:b@host1:1 bwrap --setenv ALL_PROXY socks5://c:d@host2:2 -- true';
    expect(findKeyValueCredentialedProxyAssignments(line)).toEqual(['HTTPS_PROXY=http://a:b@host1:1']);
  });

  it('findSetenvCredentialedProxyAssignments matches only the --setenv form', () => {
    const line =
      'alice 1 0 wrapper HTTPS_PROXY=http://a:b@host1:1 bwrap --setenv ALL_PROXY socks5://c:d@host2:2 -- true';
    expect(findSetenvCredentialedProxyAssignments(line)).toEqual(['ALL_PROXY=socks5://c:d@host2:2']);
  });

  it('together they reconstruct findCredentialedProxyEnvAssignments exactly, in the same order', () => {
    const line =
      'alice 1 0 wrapper HTTPS_PROXY=http://a:b@host1:1 bwrap --setenv ALL_PROXY socks5://c:d@host2:2 -- true';
    expect([...findKeyValueCredentialedProxyAssignments(line), ...findSetenvCredentialedProxyAssignments(line)]).toEqual(
      findCredentialedProxyEnvAssignments(line),
    );
  });
});

describe('extractSocatListenPort', () => {
  it('extracts the port from a TCP6-LISTEN socat line', () => {
    expect(extractSocatListenPort('alice 999 1 socat TCP6-LISTEN:3128,fork TCP:localhost:4000')).toBe(3128);
  });

  it('extracts the port from a plain TCP-LISTEN socat line', () => {
    expect(extractSocatListenPort('alice 999 1 socat TCP-LISTEN:45123,reuseaddr,fork UNIX-CONNECT:/tmp/x.sock')).toBe(
      45123,
    );
  });

  it('returns null for a non-socat line (boundary)', () => {
    expect(extractSocatListenPort('alice 999 1 sleep 60')).toBeNull();
  });

  it('returns null for a socat line with no recognizable LISTEN token (boundary)', () => {
    expect(extractSocatListenPort('alice 999 1 socat - TCP:localhost:4000')).toBeNull();
  });
});

describe('deriveSetenvProxyTargets', () => {
  it('derives the socat bridge port as the connect target, NOT the sandbox-internal --setenv value (the CodeRabbit-reported bug)', () => {
    const lines = [
      'alice 1234 1 bwrap --unshare-user --setenv HTTPS_PROXY http://srt.abc123:s3cr3t-token@localhost:3128 -- sleep 60',
      'alice 1235 1 socat TCP-LISTEN:45123,reuseaddr,fork TCP:localhost:3128',
    ];
    const targets = deriveSetenvProxyTargets(lines);
    expect(targets).toEqual([{ userinfo: 'srt.abc123:s3cr3t-token', host: 'localhost', port: 45123 }]);
    // The bug this fix removes: the derived target must NOT be the
    // sandbox-internal port (3128) the --setenv value itself carried.
    expect(targets.some((t) => t.port === 3128)).toBe(false);
  });

  it('returns no targets when no socat bridge port is observed (boundary: credential alone is not enough)', () => {
    const lines = [
      'alice 1234 1 bwrap --setenv HTTPS_PROXY http://srt.abc123:s3cr3t-token@localhost:3128 -- sleep 60',
    ];
    expect(deriveSetenvProxyTargets(lines)).toEqual([]);
  });

  it('returns no targets when no --setenv credential is observed (boundary: socat alone is not enough)', () => {
    const lines = ['alice 1235 1 socat TCP-LISTEN:45123,reuseaddr,fork TCP:localhost:3128'];
    expect(deriveSetenvProxyTargets(lines)).toEqual([]);
  });

  it('pairs every distinct credential with every distinct socat port found in the same listing', () => {
    const lines = [
      'alice 1 1 bwrap --setenv HTTPS_PROXY http://u1:p1@localhost:3128 -- sleep 60',
      'bob 2 1 bwrap --setenv HTTPS_PROXY http://u2:p2@localhost:3129 -- sleep 60',
      'alice 3 1 socat TCP-LISTEN:45123,fork TCP:localhost:3128',
      'bob 4 1 socat TCP-LISTEN:45124,fork TCP:localhost:3129',
    ];
    const targets = deriveSetenvProxyTargets(lines);
    expect(targets).toHaveLength(4);
    expect(targets).toEqual(
      expect.arrayContaining([
        { userinfo: 'u1:p1', host: 'localhost', port: 45123 },
        { userinfo: 'u1:p1', host: 'localhost', port: 45124 },
        { userinfo: 'u2:p2', host: 'localhost', port: 45123 },
        { userinfo: 'u2:p2', host: 'localhost', port: 45124 },
      ]),
    );
  });

  it('ignores a --setenv value with no credential, even alongside a real socat port (boundary)', () => {
    const lines = [
      'alice 1 1 bwrap --setenv HTTPS_PROXY http://localhost:3128 -- sleep 60',
      'alice 2 1 socat TCP-LISTEN:45123,fork TCP:localhost:3128',
    ];
    expect(deriveSetenvProxyTargets(lines)).toEqual([]);
  });
});

// Issue #2353 CodeRabbit review: the socat logging branch must print only
// process metadata (user/pid), never the raw `ps` line (which, for OTHER
// process lines, may carry a credential) -- parsePsLineHeader is the
// extraction this depends on.
describe('parsePsLineHeader', () => {
  it('extracts user/pid/ppid from a ps -eo user,pid,ppid,args line, leaving args uncaptured', () => {
    expect(parsePsLineHeader('alice 999 1 socat TCP6-LISTEN:3128,fork TCP:localhost:4000')).toEqual({
      user: 'alice',
      pid: '999',
      ppid: '1',
    });
  });

  it('tolerates extra leading whitespace (ps column padding)', () => {
    expect(parsePsLineHeader('   root     1    0 /sbin/init')).toEqual({ user: 'root', pid: '1', ppid: '0' });
  });

  it('returns null for a line with fewer than three fields (boundary)', () => {
    expect(parsePsLineHeader('alice 999')).toBeNull();
    expect(parsePsLineHeader('')).toBeNull();
  });
});

// Issue #2353 CodeRabbit review: the final summary must base its "did user
// B get a response" answer on GENUINE responses, not on connection
// attempts -- a timeout or a refusal is still an "attempt" but must not
// count as a response.
describe('isGenuineProxyResponse', () => {
  it('is false for the fixed non-response categories', () => {
    expect(isGenuineProxyResponse('timed out')).toBe(false);
    expect(isGenuineProxyResponse('no response')).toBe(false);
    expect(isGenuineProxyResponse('connection refused: ECONNREFUSED')).toBe(false);
  });

  it('is true for an actual response line (e.g. an HTTP status line)', () => {
    expect(isGenuineProxyResponse('HTTP/1.1 407 Proxy Authentication Required')).toBe(true);
    expect(isGenuineProxyResponse('HTTP/1.1 200 Connection Established')).toBe(true);
  });

  it('boundary: an empty string is still a genuine response (connectAndSendProxyAuth never returns one, but the predicate itself does not special-case it)', () => {
    expect(isGenuineProxyResponse('')).toBe(true);
  });
});

// Issue #2353 CodeRabbit review: the timeout path left the socket open
// when the peer accepted the connection but sent nothing back. Driven
// against a REAL, local-only `Bun.listen` server (no cross-user
// involvement, no network beyond localhost) so the fix is proven against
// an actual socket pair, not merely asserted from the return value.
describe('connectAndSendProxyAuth: closes the socket on timeout', () => {
  it('closes the client socket when the peer accepts but never responds, instead of leaving it open past the timeout', async () => {
    let resolveServerClose: (() => void) | undefined;
    const serverClosed = new Promise<void>((resolve) => {
      resolveServerClose = resolve;
    });
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {
          // Accept the connection; deliberately send nothing back -- this
          // is exactly the "peer accepted but never responded" shape the
          // fix must handle.
        },
        close() {
          resolveServerClose?.();
        },
        data() {},
        error() {
          resolveServerClose?.();
        },
      },
    });

    try {
      const authHeaderValue = basicAuthFromUserinfo('alice:wonderland');
      const response = await connectAndSendProxyAuth('127.0.0.1', server.port, authHeaderValue, 50);
      expect(response).toBe('timed out');

      // The server-side observation that the connection actually closed is
      // the proof the CLIENT end was closed by the timeout path -- before
      // the fix, `finish('timed out')` never touched the socket, so the
      // server would see the connection sit open indefinitely (bounded
      // here so a regression fails the test instead of hanging it).
      await Promise.race([
        serverClosed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('server never observed the client closing the connection')), 2000),
        ),
      ]);
    } finally {
      server.stop(true);
    }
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
