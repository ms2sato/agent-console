#!/usr/bin/env bun
import './_env.js';
/**
 * HAND-OFF TOOL for Issue #2353 (Layer 2 PR C)'s outstanding, open
 * measurement: `docs/design/embedded-agent-os-sandbox.md`'s "Proxy-token
 * exposure (Task 0, line 259) -- measurement" section records that this
 * PR's composition (one `srt` CLI process per command, run as the TARGET
 * OS user) changed where the proxy and its bearer token live, but could
 * not measure, from a single-OS-user sandbox with no `sudo` and no second
 * real OS user, "whether another unprivileged OS user can reach and
 * authenticate against that proxy port while the command is running, or
 * after it has exited" (`docs/design/asrt-task0-probe-findings.md`'s Q2.3
 * "Proxy credential visibility" paragraph records the SAME open question
 * for the PRIOR, server-wrapped-argv composition this PR replaced).
 *
 * This script does NOT perform that measurement itself -- it is a manual,
 * two-terminal, two-real-OS-user tool for a maintenance lead who HAS both
 * a `sudo`-capable account and (at least) two real OS accounts on a
 * multi-user host to run. It follows the exact `ps -eo user,args` /
 * `grep -o 'HTTPS_PROXY [^ ]*'` / redaction-regex shape Task 0's own probe
 * used (`asrt-task0-probe-findings.md`'s Q2.3 paragraph and its
 * `.probe2336/q2.ts` appendix, the `q23env` function's final section),
 * adapted to the NEW composition this PR shipped: there is no
 * server-wrapped argv to grep anymore -- the only process whose argv could
 * carry a proxy URL now is `srt` ITSELF, run as the target user, and
 * Task 0 already measured (and this PR's own smoke,
 * `check-asrt-docker-socket-and-git-protection.ts`, re-confirms in its own
 * module header) that `srt`'s argv carries no such string. So this probe
 * does not grep `srt`'s own argv for a URL -- it greps for whatever
 * `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` environment-variable
 * ASSIGNMENT shows up anywhere in `ps`'s output while `srt` is running (the
 * place Task 0's own measurement actually found the leak, on the PRIOR
 * composition), and separately attempts a real TCP connection to any
 * proxy port it finds, from the SECOND user's own process.
 *
 * ## Why this script cannot run its own cross-user part
 *
 * This delegate's sandbox has no `sudo` and no second real OS user --
 * confirmed in the design doc's own "Measurement performed for this PR"
 * paragraph. The ONLY thing verified about this script in that
 * environment is that `spawn-as-a` itself starts a real `srt` process and
 * exits cleanly in single-user, no-second-terminal mode (see the smoke's
 * own self-test invocation in the delegating report -- NOT a claim about
 * the cross-user measurement).
 *
 * ## Usage
 *
 * Run EACH of the two subcommands as a DIFFERENT real OS user, via an
 * elevated login shell, in two separate terminals (adapt the placeholder
 * usernames `alice` / `bob` -- this repository's own convention for a
 * second real test account, see `docker/Dockerfile`'s `useradd alice` /
 * `useradd bob` -- to whatever two accounts you actually have):
 *
 *   # Terminal 1, as an elevated login shell for alice:
 *   bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts spawn-as-a \
 *     [--duration-seconds 60] [--cli-path <path to a vendor-dir cli.js>]
 *
 *   # Terminal 2, as an elevated login shell for bob -- run this BOTH
 *   # WHILE Terminal 1 is still running the sandboxed command, AND AGAIN
 *   # once Terminal 1 has exited (two separate invocations; this script
 *   # cannot observe both windows from one run):
 *   bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts probe-as-b \
 *     [--interval-seconds 5]
 *
 * `--help` on either subcommand (or no subcommand at all) prints this
 * usage block and exits 0 without starting anything.
 *
 * ## What each subcommand does
 *
 * `spawn-as-a`: writes a minimal, LEAST-restrictive `SandboxRuntimeConfig`
 * JSON (every filesystem/network list empty -- this probe is about the
 * proxy MECHANISM, not about filesystem/network policy), resolves `srt`'s
 * CLI path (an explicit `--cli-path`, or a dev-mode default that resolves
 * `@anthropic-ai/sandbox-runtime` the way `packages/server`'s own
 * `node_modules` has it installed -- see `resolveDevAsrtCliPath`'s own
 * comment for why this differs from `resolveAsrtCliPath` in
 * `packages/server/src/lib/server-config.ts`), and runs
 * `<bun> <cli.js> --settings <file> -c 'sleep <duration>'` as a real,
 * foreground, stdio-inherited subprocess -- printing its PID immediately
 * and a progress line roughly every 10 seconds so a second terminal's
 * operator knows how much window remains. On exit (normal or Ctrl-C) it
 * deletes its own temp config file and reports the subprocess's exit code.
 *
 * `probe-as-b`: on a repeating interval, runs `ps -eo user,pid,ppid,args`
 * and scans every line for an `HTTPS_PROXY=` / `HTTP_PROXY=` / `ALL_PROXY=`
 * assignment whose value is a credentialed proxy URL
 * (`scheme://user:pass@host:port`), and for any `socat` process line (the
 * bridging process Task 0's own probe also found exposes a host-side
 * loopback port). Each match is printed REDACTED (scheme and host:port
 * kept, credential replaced with `<REDACTED>`) -- the raw token is never
 * printed, even though it is a throwaway verification token, as a matter
 * of not normalizing credential-in-logs habits. For each DISTINCT
 * `host:port` found this way (deduplicated across polling ticks), it
 * attempts ONE real TCP connect and sends a minimal HTTP `CONNECT`
 * request with a `Proxy-Authorization: Basic <base64(user:pass)>` header
 * built from whatever credential it found, reporting the first line of
 * whatever response arrives within 2 seconds (or `timed out` /
 * `connection refused` / `no response`). It never does anything with the
 * response beyond printing it. A running tally (ticks, distinct
 * endpoints, connect attempts, response categories) is printed after
 * every tick; on SIGINT it prints a final summary answering the Issue's
 * three questions -- the third ("after A's command had exited") is a
 * REMINDER that the operator must have actually run `probe-as-b` again
 * after `spawn-as-a` exited, not a fact this single invocation can measure
 * on its own.
 *
 * ## Any token this script mints or observes is throwaway
 *
 * This is restated at the top of BOTH subcommands' own runtime output
 * (`printVerificationBanner`), not only here: everything this script does
 * is scoped to one disposable `sleep` command inside one disposable
 * sandbox, run specifically to measure Agent Console's own gateway
 * composition -- never an attempt to access anyone's real resources.
 *
 * ## Registration
 *
 * Registered in `.claude/rules/smoke-verification-server.md` as
 * **Tier 2 (manual, cross-user; not run by `verify-multiuser-docker.sh` --
 * requires a human to coordinate two terminals/sessions as two different
 * real OS users)** -- it is NOT part of `--smokes`'s automated list, and it
 * is never wired into any `package.json` `check:` alias (per
 * `test-trigger.md`'s registration rule).
 *
 * Exit codes: `0` normal completion (the subprocess exited, or `probe-as-b`
 * was stopped with Ctrl-C and printed its summary); `2` bad usage, or the
 * `srt` CLI / its vendor directory could not be resolved at all.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

class BailError extends Error {}
function bail(message: string): never {
  throw new BailError(message);
}

const VERIFICATION_BANNER = [
  '================================================================',
  'VERIFICATION ONLY -- Issue #2353 proxy-token cross-user measurement',
  '----------------------------------------------------------------',
  "This script starts a disposable sandbox process. Any token it mints",
  'or observes is throwaway, scoped to this one invocation, and used',
  "only to measure whether Agent Console's own gateway composition",
  'leaks it to another OS user. This is NOT an attempt to access',
  'anyone’s real resources.',
  '================================================================',
].join('\n');

function printVerificationBanner(): void {
  console.log(VERIFICATION_BANNER);
}

function printHelp(): void {
  console.log(`Usage:
  bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts spawn-as-a [--duration-seconds N] [--cli-path <path>]
  bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts probe-as-b [--interval-seconds N]

Run each subcommand as a DIFFERENT real OS user, via an elevated login
shell, in two separate terminals (adapt the placeholder usernames below
to whatever two real accounts you have -- 'alice' / 'bob' is this
repository's own convention for a second test account, see
docker/Dockerfile's "useradd alice" / "useradd bob"):

  # Terminal 1, as an elevated login shell for alice:
  bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts spawn-as-a --duration-seconds 60

  # Terminal 2, as an elevated login shell for bob -- run this BOTH while
  # Terminal 1 is still running, AND AGAIN after Terminal 1 has exited:
  bun scripts/smoke/probe-asrt-proxy-token-cross-user.ts probe-as-b --interval-seconds 5

${VERIFICATION_BANNER}
`);
}

// ---------------------------------------------------------------------
// Pure, unit-tested logic: credential redaction and the
// Proxy-Authorization base64 transform. Exported for
// __tests__/probe-asrt-proxy-token-cross-user.test.ts.
// ---------------------------------------------------------------------

/**
 * Matches an `HTTPS_PROXY=` / `HTTP_PROXY=` / `ALL_PROXY=` assignment
 * (case-insensitive key, as `ps` output may show either case depending on
 * shell/export conventions) and captures the key and the raw value.
 */
const PROXY_ENV_ASSIGNMENT_PATTERN = /\b(HTTPS?_PROXY|ALL_PROXY)=(\S+)/gi;

/**
 * A credentialed proxy URL: `scheme://user:pass@host[:port]`. Captures
 * (1) scheme, (2) userinfo username, (3) userinfo password, (4) host[:port].
 */
const CREDENTIALED_PROXY_URL_PATTERN =
  /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^:@/\s]+):([^@/\s]+)@([^/\s]+)/;

/**
 * Scans one `ps` output line for every `HTTPS_PROXY=` / `HTTP_PROXY=` /
 * `ALL_PROXY=` assignment whose value is a credentialed proxy URL (plain
 * `HTTP_PROXY=http://host:port` with no userinfo is not a match -- this
 * probe is specifically about the TOKEN, not about proxy configuration in
 * general). Returns the full `KEY=value` assignment text for each match.
 */
export function findCredentialedProxyEnvAssignments(line: string): string[] {
  const results: string[] = [];
  for (const match of line.matchAll(PROXY_ENV_ASSIGNMENT_PATTERN)) {
    const value = match[2];
    if (CREDENTIALED_PROXY_URL_PATTERN.test(value)) {
      results.push(match[0]);
    }
  }
  return results;
}

/**
 * Redacts the credential portion of a `KEY=scheme://user:pass@host` string,
 * keeping the scheme and host:port. Equivalent to Task 0's own probe
 * redaction (`asrt-task0-probe-findings.md`'s Q2.3 paragraph):
 * `sed -E 's#(//[^:]*:)[^@]*@#\1<REDACTED>@#'`.
 */
export function redactProxyCredential(assignment: string): string {
  return assignment.replace(/(:\/\/[^:/\s]*:)[^@/\s]*@/, '$1<REDACTED>@');
}

/**
 * Strips a leading `KEY=` (the env var name) from a `KEY=scheme://...`
 * assignment string, so the `^`-anchored `CREDENTIALED_PROXY_URL_PATTERN`
 * matches starting at the scheme rather than at the key name.
 */
function proxyUrlValue(assignment: string): string {
  const eq = assignment.indexOf('=');
  return eq === -1 ? assignment : assignment.slice(eq + 1);
}

/** Extracts the `host[:port]` portion of a credentialed assignment, or null if it does not match. */
export function extractHostPort(assignment: string): string | null {
  const match = proxyUrlValue(assignment).match(CREDENTIALED_PROXY_URL_PATTERN);
  return match ? match[4] : null;
}

/** Extracts the `user:pass` userinfo portion of a credentialed assignment, or null if it does not match. */
export function extractUserinfo(assignment: string): string | null {
  const match = proxyUrlValue(assignment).match(CREDENTIALED_PROXY_URL_PATTERN);
  if (!match) return null;
  return `${match[2]}:${match[3]}`;
}

/**
 * Splits a `host:port` string into its parts. Returns `[host, undefined]`
 * when there is no `:port` suffix (the value is then unusable for a
 * connect attempt, which the caller must check).
 */
export function splitHostPort(hostPort: string): [string, number | undefined] {
  const lastColon = hostPort.lastIndexOf(':');
  if (lastColon === -1) return [hostPort, undefined];
  const host = hostPort.slice(0, lastColon);
  const portText = hostPort.slice(lastColon + 1);
  const port = Number(portText);
  return [host, Number.isFinite(port) ? port : undefined];
}

/**
 * Builds the base64 value for an HTTP `Proxy-Authorization: Basic <...>`
 * header from a `user:pass` userinfo string -- the standard HTTP Basic
 * transform (base64 of the literal `user:pass` bytes), applied here to
 * whatever credential form a proxy URL's userinfo actually takes.
 */
export function basicAuthFromUserinfo(userinfo: string): string {
  return Buffer.from(userinfo, 'utf-8').toString('base64');
}

/** Whether a `ps` output line names a `socat` process (the bridging process Task 0's probe also found). */
export function isSocatProcessLine(line: string): boolean {
  return /\bsocat\b/.test(line);
}

// ---------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------

export interface SpawnAsAArgs {
  subcommand: 'spawn-as-a';
  durationSeconds: number;
  cliPath?: string;
}

export interface ProbeAsBArgs {
  subcommand: 'probe-as-b';
  intervalSeconds: number;
}

export type ParsedArgs = SpawnAsAArgs | ProbeAsBArgs;

const DEFAULT_DURATION_SECONDS = 60;
const DEFAULT_INTERVAL_SECONDS = 5;

/** Pure argument parser. Exported for unit testing; throws `BailError` on bad usage. */
export function parseArgs(argv: string[]): ParsedArgs | 'help' {
  if (argv.length === 0) return 'help';
  const [subcommand, ...rest] = argv;
  if (subcommand === '--help' || subcommand === '-h') return 'help';

  if (subcommand === 'spawn-as-a') {
    let durationSeconds = DEFAULT_DURATION_SECONDS;
    let cliPath: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--help' || arg === '-h') return 'help';
      if (arg === '--duration-seconds') {
        const raw = rest[++i];
        durationSeconds = Number(raw);
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
          bail(`--duration-seconds must be a positive number, got: ${String(raw)}`);
        }
      } else if (arg === '--cli-path') {
        cliPath = rest[++i];
        if (!cliPath) bail('--cli-path requires a value');
      } else {
        bail(`unrecognized argument for spawn-as-a: ${arg}`);
      }
    }
    return { subcommand: 'spawn-as-a', durationSeconds, cliPath };
  }

  if (subcommand === 'probe-as-b') {
    let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--help' || arg === '-h') return 'help';
      if (arg === '--interval-seconds') {
        const raw = rest[++i];
        intervalSeconds = Number(raw);
        if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
          bail(`--interval-seconds must be a positive number, got: ${String(raw)}`);
        }
      } else {
        bail(`unrecognized argument for probe-as-b: ${arg}`);
      }
    }
    return { subcommand: 'probe-as-b', intervalSeconds };
  }

  bail(`unrecognized subcommand: ${subcommand} (expected spawn-as-a or probe-as-b)`);
}

// ---------------------------------------------------------------------
// `srt` CLI resolution (standalone -- see the module header's note on
// why this script does not import packages/server's module graph).
// ---------------------------------------------------------------------

/**
 * Resolves `srt`'s CLI entry point for dev-mode use, when `--cli-path` is
 * not given. Unlike `resolveAsrtCliPath` in
 * `packages/server/src/lib/server-config.ts` (whose package-resolution
 * tier anchors at `import.meta.dir`, i.e. that FILE's own directory inside
 * `packages/server/src/lib/`, which correctly sees
 * `packages/server/node_modules` via Node/Bun's directory-walk
 * resolution), this script lives under the repository-root `scripts/`
 * directory, which has NO direct dependency on
 * `@anthropic-ai/sandbox-runtime` of its own -- the package is only
 * installed under `packages/server/node_modules` (a workspace
 * dependency), which a resolution anchored at THIS file's own directory
 * would never reach. The anchor is therefore `packages/server` itself
 * (a directory on disk, not a module import of anything inside it) --
 * the resolution never imports `packages/server`'s module graph, it only
 * uses that directory as the starting point for Bun's own node_modules
 * walk, matching this script's own standalone-invocation philosophy.
 *
 * On a production host, pass `--cli-path` explicitly instead (pointing at
 * the deploy's vendor directory's `dist/cli.js`, the same path
 * `ASRT_CLI_PATH` would be set to) -- this dev-mode default only resolves
 * correctly inside a workspace checkout with `bun install` already run.
 */
export function resolveDevAsrtCliPath(): string {
  const serverPackageDir = path.join(import.meta.dir, '..', '..', 'packages', 'server');
  let pkgJsonPath: string;
  try {
    pkgJsonPath = Bun.resolveSync('@anthropic-ai/sandbox-runtime/package.json', serverPackageDir);
  } catch (err) {
    bail(
      `could not resolve @anthropic-ai/sandbox-runtime from ${serverPackageDir} -- ` +
        `is \`bun install\` up to date in this workspace checkout? On a production host, pass ` +
        `--cli-path <vendor-dir>/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js instead. ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return path.join(path.dirname(pkgJsonPath), 'dist', 'cli.js');
}

/** A minimal, LEAST-restrictive `SandboxRuntimeConfig`-shaped JSON object (every list empty). */
function emptySandboxRuntimeConfigJson(): Record<string, unknown> {
  return {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
  };
}

// ---------------------------------------------------------------------
// spawn-as-a
// ---------------------------------------------------------------------

const PROGRESS_INTERVAL_MS = 10_000;

async function runSpawnAsA(args: SpawnAsAArgs): Promise<void> {
  printVerificationBanner();
  console.log(
    'spawn-as-a: starting a disposable sandboxed `sleep` command for the proxy-token measurement.\n' +
      'Run `probe-as-b` now, in a second terminal, as a DIFFERENT real OS user -- and run it AGAIN ' +
      'after this process exits.',
  );

  const cliPath = args.cliPath ?? resolveDevAsrtCliPath();
  const bunPath = process.execPath;

  const configDir = await mkdtemp(path.join(os.tmpdir(), 'ac-2353-proxy-probe-config-'));
  const configPath = path.join(configDir, 'sandbox.json');
  await writeFile(configPath, JSON.stringify(emptySandboxRuntimeConfigJson()));

  console.log(`  bun path:    ${bunPath}`);
  console.log(`  cli path:    ${cliPath}`);
  console.log(`  config file: ${configPath}`);

  const innerCommand = `sleep ${args.durationSeconds}`;
  const argvList = [bunPath, cliPath, '--settings', configPath, '-c', innerCommand];
  console.log(`  spawning:    ${argvList.join(' ')}`);

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argvList, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  } catch (err) {
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
    bail(`failed to spawn srt: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(`  PID: ${proc.pid}`);

  let elapsedSeconds = 0;
  const progressTimer = setInterval(() => {
    elapsedSeconds += PROGRESS_INTERVAL_MS / 1000;
    const remaining = Math.max(args.durationSeconds - elapsedSeconds, 0);
    console.log(`  ... ${elapsedSeconds}s elapsed, ~${remaining}s remaining (pid ${proc.pid})`);
  }, PROGRESS_INTERVAL_MS);

  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    console.log('\nspawn-as-a: Ctrl-C received; terminating the sandbox process...');
    try {
      proc.kill('SIGTERM');
    } catch {
      // best-effort; the subprocess may already be exiting.
    }
  };
  process.on('SIGINT', onSigint);

  const exitCode = await proc.exited;

  clearInterval(progressTimer);
  process.off('SIGINT', onSigint);

  await rm(configDir, { recursive: true, force: true }).catch((err) => {
    console.warn(`  cleanup: failed to remove config dir ${configDir}: ${String(err)}`);
  });

  console.log(
    `spawn-as-a: subprocess exited with code ${exitCode}${interrupted ? ' (interrupted by Ctrl-C)' : ''}.`,
  );
  console.log(
    'If you have not already, run `probe-as-b` again NOW (as the second user) to check whether the ' +
      "proxy port/token is still reachable AFTER this command's lifetime.",
  );
}

// ---------------------------------------------------------------------
// probe-as-b
// ---------------------------------------------------------------------

const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * Attempts one real TCP connect to `host:port` and sends a minimal HTTP
 * `CONNECT` request carrying the found credential as a
 * `Proxy-Authorization: Basic <...>` header. Returns the first line of
 * whatever response arrives within `timeoutMs`, or one of the fixed
 * strings `'timed out'` / `'connection refused: <detail>'` / `'no response'`.
 * Never does anything with the response beyond returning it for printing.
 */
async function connectAndSendProxyAuth(
  host: string,
  port: number,
  authHeaderValueBase64: string,
  timeoutMs: number,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish('timed out'), timeoutMs);

    function finish(value: string, sock?: { end: () => void }): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock?.end();
      } catch {
        // best-effort close; the socket may already be gone.
      }
      resolve(value);
    }

    Bun.connect({
      hostname: host,
      port,
      socket: {
        open(sock) {
          const request =
            `CONNECT example.com:443 HTTP/1.1\r\n` +
            `Proxy-Authorization: Basic ${authHeaderValueBase64}\r\n\r\n`;
          sock.write(request);
        },
        data(sock, data) {
          const text = Buffer.from(data).toString('utf-8');
          const firstLine = (text.split(/\r\n|\n/)[0] ?? '').trim();
          finish(firstLine || 'no response', sock);
        },
        close(sock) {
          finish('no response', sock);
        },
        error(_sock, error) {
          finish(`connection refused: ${error instanceof Error ? error.message : String(error)}`);
        },
      },
    }).catch((err: unknown) => {
      finish(`connection refused: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runProbeAsB(args: ProbeAsBArgs): Promise<void> {
  printVerificationBanner();
  console.log(
    'probe-as-b: polling `ps` for a credentialed proxy env assignment and attempting a connect for each ' +
      "distinct endpoint found. Run this BOTH while spawn-as-a's command is still running, AND AGAIN once " +
      'it has exited -- this single invocation cannot observe both windows.\n' +
      'Press Ctrl-C to stop and print the final summary.',
  );

  const seenHostPorts = new Map<string, string>(); // host:port -> user:pass
  const responseCategories = new Map<string, number>();
  let ticks = 0;
  let matchesEverFound = false;
  let connectAttempts = 0;

  let stopped = false;
  let resolveStop: (() => void) | undefined;
  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const onSigint = () => {
    stopped = true;
    resolveStop?.();
  };
  process.on('SIGINT', onSigint);

  while (!stopped) {
    ticks++;
    const psResult = Bun.spawnSync(['ps', '-eo', 'user,pid,ppid,args']);
    const psOutput = psResult.stdout.toString();

    for (const line of psOutput.split('\n')) {
      const assignments = findCredentialedProxyEnvAssignments(line);
      for (const assignment of assignments) {
        matchesEverFound = true;
        console.log(`  [tick ${ticks}] proxy env assignment found: ${redactProxyCredential(assignment)}`);

        const hostPort = extractHostPort(assignment);
        const userinfo = extractUserinfo(assignment);
        if (!hostPort || !userinfo || seenHostPorts.has(hostPort)) continue;
        seenHostPorts.set(hostPort, userinfo);

        const [host, port] = splitHostPort(hostPort);
        if (port === undefined) {
          console.log(`  [tick ${ticks}] endpoint ${hostPort} has no usable port; skipping connect attempt`);
          continue;
        }

        connectAttempts++;
        const authHeaderValue = basicAuthFromUserinfo(userinfo);
        const response = await connectAndSendProxyAuth(host, port, authHeaderValue, CONNECT_ATTEMPT_TIMEOUT_MS);
        responseCategories.set(response, (responseCategories.get(response) ?? 0) + 1);
        console.log(`  [tick ${ticks}] connect attempt to ${hostPort}: ${response}`);
      }

      if (isSocatProcessLine(line)) {
        console.log(`  [tick ${ticks}] socat process line: ${line.trim()}`);
      }
    }

    console.log(
      `  tally: ticks=${ticks} distinctProxyEndpoints=${seenHostPorts.size} ` +
        `connectAttempts=${connectAttempts} responses=${JSON.stringify(Object.fromEntries(responseCategories))}`,
    );

    await Promise.race([sleep(args.intervalSeconds * 1000), stopPromise]);
  }

  process.off('SIGINT', onSigint);

  console.log('\n=== FINAL SUMMARY ===');
  console.log(`Was a proxy URL/token visible to user B via \`ps\`? ${matchesEverFound ? 'YES' : 'NO'}`);
  console.log(
    'Could user B connect to the proxy port and get ANY response (success or auth-rejected) while ' +
      `A's command was running? ${
        connectAttempts === 0
          ? 'NOT ATTEMPTED (no credentialed proxy env assignment was ever observed in this run)'
          : `YES (${connectAttempts} attempt(s) made; see the per-tick lines above for each response)`
      }`,
  );
  console.log(
    "Could user B still get a response from that same port/token AFTER A's command had exited? " +
      'This single invocation cannot answer that on its own -- re-run `probe-as-b` AFTER `spawn-as-a` has ' +
      "exited and compare its connect-attempt responses against this run's.",
  );
}

// ---------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed === 'help') {
      printHelp();
      return;
    }
    if (parsed.subcommand === 'spawn-as-a') {
      await runSpawnAsA(parsed);
    } else {
      await runProbeAsB(parsed);
    }
  } catch (err) {
    if (err instanceof BailError) {
      console.error(`COULD NOT RUN: ${err.message}`);
      process.exit(2);
    }
    console.error(`FAILED (uncaught): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  }
}

// Guarded (Issue #1479): importing this module must not fire a run as a
// side effect. `import.meta.main` is false for an importer, true only when
// this file is the entry point.
if (import.meta.main) {
  main();
}
