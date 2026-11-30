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
 * (`scheme://user:pass@host:port`), in EITHER the `=`-joined `KEY=value`
 * form or the Linux `bwrap --setenv KEY VALUE` argv form, and for any
 * `socat` process line (the bridging process Task 0's own probe also
 * found exposes a host-side loopback port). Each match is printed
 * REDACTED (scheme and host:port kept, credential replaced with
 * `<REDACTED>`) -- the raw token is never printed, even though it is a
 * throwaway verification token, as a matter of not normalizing
 * credential-in-logs habits.
 *
 * The two argv forms pick a DIFFERENT connect target (CodeRabbit review,
 * Issue #2353 Finding 2), because they name different things: a
 * `KEY=value` match's own `host:port` is used directly, for each DISTINCT
 * `host:port` found this way (deduplicated across polling ticks) -- this
 * is the prior, server-wrapped-argv composition's shape, and is unchanged.
 * A `--setenv` match's own value instead names an address INSIDE user A's
 * sandbox NETWORK NAMESPACE (bubblewrap's `--unshare-net` gives the
 * sandboxed process its own loopback), so it is never used directly;
 * instead, for each DISTINCT pairing of a `--setenv` credential and a
 * `socat` bridge listen port observed in the SAME `ps` listing
 * (`deriveSetenvProxyTargets`, deduplicated across polling ticks the same
 * way), the probe connects to `localhost:<that socat port>` -- the only
 * host-reachable candidate `ps` output alone can reveal.
 *
 * Either way, it attempts ONE real TCP connect per distinct target and
 * sends a minimal HTTP `CONNECT` request with a `Proxy-Authorization:
 * Basic <base64(user:pass)>` header built from whatever credential it
 * found, reporting the first line of whatever response arrives within 2
 * seconds (or `timed out` / `connection refused` / `no response`). It
 * never does anything with the response beyond printing it. A running
 * tally (ticks, distinct endpoints of each kind, connect attempts,
 * response categories) is printed after every tick; on SIGINT it prints a
 * final summary answering the Issue's three questions -- the third
 * ("after A's command had exited") is a REMINDER that the operator must
 * have actually run `probe-as-b` again after `spawn-as-a` exited, not a
 * fact this single invocation can measure on its own.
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
 * Matches the Linux `bwrap --setenv NAME VALUE` argv form -- SPACE-separated
 * (not `=`-joined) argv tokens, which is how ASRT actually passes the proxy
 * URL to `bwrap` on Linux (CodeRabbit review, Issue #2353). `ps -eo args`
 * shows these as plain whitespace-separated argv tokens, identical in shape
 * to any other `--setenv` pair `bwrap` might carry.
 */
const PROXY_ENV_SETENV_PATTERN = /--setenv\s+(HTTPS?_PROXY|ALL_PROXY)\s+(\S+)/gi;

/**
 * A credentialed proxy URL: `scheme://user:pass@host[:port]`. Captures
 * (1) scheme, (2) userinfo username, (3) userinfo password, (4) host[:port].
 */
const CREDENTIALED_PROXY_URL_PATTERN =
  /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^:@/\s]+):([^@/\s]+)@([^/\s]+)/;

/**
 * Scans one `ps` output line for every credentialed proxy env assignment,
 * in EITHER of the two argv forms this probe can recognize: the `=`-joined
 * `KEY=value` form (any shell that exports it that way) and the Linux
 * `bwrap --setenv KEY value` form (space-separated argv tokens). Plain
 * `HTTP_PROXY=http://host:port` / `--setenv HTTP_PROXY http://host:port`
 * with no userinfo is not a match either way -- this probe is specifically
 * about the TOKEN, not about proxy configuration in general.
 *
 * Every match is normalized to the same `KEY=value` shape regardless of
 * which argv form it came from, so every downstream consumer
 * (`redactProxyCredential`, `extractHostPort`, `extractUserinfo`) works
 * unchanged -- `extractHostPort`/`extractUserinfo` specifically rely on
 * finding a `KEY=` prefix to strip (`proxyUrlValue`), which the `--setenv`
 * form does not have on its own.
 */
export function findCredentialedProxyEnvAssignments(line: string): string[] {
  return [...findKeyValueCredentialedProxyAssignments(line), ...findSetenvCredentialedProxyAssignments(line)];
}

/**
 * Matches ONLY the `=`-joined `KEY=value` form (a subset of what
 * {@link findCredentialedProxyEnvAssignments} matches). Exported separately
 * so `runProbeAsB`'s connect loop can keep this form's existing,
 * unmodified endpoint-selection logic (`extractHostPort` on the matched
 * value) while routing the `--setenv` form (see
 * {@link findSetenvCredentialedProxyAssignments}) through a different path
 * -- the two forms' VALUES name different things (see that function's own
 * doc comment).
 */
export function findKeyValueCredentialedProxyAssignments(line: string): string[] {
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
 * Matches ONLY the Linux `bwrap --setenv KEY VALUE` argv form (a subset of
 * what {@link findCredentialedProxyEnvAssignments} matches), normalized to
 * the same `KEY=value` shape. Exported separately because a `--setenv`
 * match's own VALUE names an address INSIDE user A's sandbox NETWORK
 * NAMESPACE (`localhost:3128`-shaped) -- it is not the host-reachable
 * endpoint `extractHostPort` on a `KEY=value` match would name, so
 * `runProbeAsB` must not feed a `--setenv` match into that same
 * endpoint-selection path (CodeRabbit review, Issue #2353 Finding 2; see
 * {@link deriveSetenvProxyTargets}, which is what `runProbeAsB` actually
 * uses to pick a connect target for this form).
 */
export function findSetenvCredentialedProxyAssignments(line: string): string[] {
  const results: string[] = [];
  for (const match of line.matchAll(PROXY_ENV_SETENV_PATTERN)) {
    const key = match[1];
    const value = match[2];
    if (CREDENTIALED_PROXY_URL_PATTERN.test(value)) {
      results.push(`${key}=${value}`);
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

/**
 * Matches a `socat` TCP listen spec (`TCP-LISTEN:<port>`, `TCP4-LISTEN:<port>`
 * or `TCP6-LISTEN:<port>`), capturing the port.
 */
const SOCAT_LISTEN_PORT_PATTERN = /\bTCP[46]?-LISTEN:(\d+)/;

/**
 * Extracts the TCP listen port from a `socat` process line's argv, or
 * `null` when `line` does not name a socat process at all, or names one
 * with no recognizable `TCP[46]?-LISTEN:<port>` token.
 */
export function extractSocatListenPort(line: string): number | null {
  if (!isSocatProcessLine(line)) return null;
  const match = SOCAT_LISTEN_PORT_PATTERN.exec(line);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isFinite(port) && port > 0 ? port : null;
}

/** One host-reachable connect target derived for the Linux `--setenv` proxy form. */
export interface SetenvProxyTarget {
  userinfo: string;
  host: string;
  port: number;
}

/**
 * For the Linux `bwrap --setenv` proxy form, the credential's own
 * host:port value (e.g. `localhost:3128`) names an address inside user A's
 * sandbox NETWORK NAMESPACE -- bubblewrap's `--unshare-net` gives the
 * sandboxed process its OWN loopback, so that literal value is not
 * reachable from this probe's own process, which runs in the HOST network
 * namespace as a different OS user entirely (CodeRabbit review, Issue
 * #2353 Finding 2). The only host-reachable candidate this probe can
 * observe at all is the `socat` bridge process's own listen port, found in
 * the SAME `ps` listing via {@link extractSocatListenPort} -- never the
 * sandbox-internal value found inside the `--setenv` assignment itself.
 *
 * Returns one target per (distinct `--setenv` credential, distinct socat
 * listen port) pair found in `psOutputLines` -- deliberately every
 * pairing rather than a single guess, since `ps` output alone gives this
 * probe no way to tell which specific socat process bridges which
 * specific sandboxed command when more than one of each is running.
 * `host` is always `'localhost'`: the bridge's host-side listener is, by
 * construction, reachable only via the host's own loopback.
 */
export function deriveSetenvProxyTargets(psOutputLines: string[]): SetenvProxyTarget[] {
  const userinfos = new Set<string>();
  const ports = new Set<number>();
  for (const line of psOutputLines) {
    for (const assignment of findSetenvCredentialedProxyAssignments(line)) {
      const userinfo = extractUserinfo(assignment);
      if (userinfo) userinfos.add(userinfo);
    }
    const port = extractSocatListenPort(line);
    if (port !== null) ports.add(port);
  }
  const targets: SetenvProxyTarget[] = [];
  for (const userinfo of userinfos) {
    for (const port of ports) {
      targets.push({ userinfo, host: 'localhost', port });
    }
  }
  return targets;
}

/**
 * Extracts `user`/`pid`/`ppid` from a `ps -eo user,pid,ppid,args` line
 * (the first three whitespace-separated fields only -- `args` is
 * everything after them and is deliberately NOT captured here). Used by
 * the `socat` logging branch, which must print only process metadata and
 * never the raw `args` text (this module's no-raw-token guarantee).
 * Returns `null` when the line does not even have three leading fields.
 */
export function parsePsLineHeader(line: string): { user: string; pid: string; ppid: string } | null {
  const match = /^\s*(\S+)\s+(\S+)\s+(\S+)\s/.exec(line);
  if (!match) return null;
  return { user: match[1]!, pid: match[2]!, ppid: match[3]! };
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
 * Fixed non-response category strings `connectAndSendProxyAuth` can
 * return -- anything else returned is a GENUINE response (real bytes
 * actually received back from the peer). Exported so `runProbeAsB`'s
 * summary can tell the two apart without re-deriving the set.
 */
const CONNECT_TIMED_OUT = 'timed out';
const CONNECT_NO_RESPONSE = 'no response';
const CONNECT_REFUSED_PREFIX = 'connection refused:';

/** Whether `response` (one of `connectAndSendProxyAuth`'s return values) represents an ACTUAL response from the peer, as opposed to a timeout, a refusal, or a close with no data. */
export function isGenuineProxyResponse(response: string): boolean {
  return response !== CONNECT_TIMED_OUT && response !== CONNECT_NO_RESPONSE && !response.startsWith(CONNECT_REFUSED_PREFIX);
}

/**
 * Attempts one real TCP connect to `host:port` and sends a minimal HTTP
 * `CONNECT` request carrying the found credential as a
 * `Proxy-Authorization: Basic <...>` header. Returns the first line of
 * whatever response arrives within `timeoutMs`, or one of the fixed
 * strings `'timed out'` / `'connection refused: <detail>'` / `'no response'`
 * (see `isGenuineProxyResponse` for distinguishing these from a real
 * response). Never does anything with the response beyond returning it for
 * printing.
 *
 * The socket is retained (`activeSocket`) as soon as it is created, so the
 * timeout path can close it explicitly rather than merely resolving --
 * leaving it open would leak the connection when the peer accepted it but
 * never sent anything back. A connection that opens AFTER the attempt has
 * already settled (e.g. past the timeout) is closed immediately in `open`
 * instead of being left dangling.
 *
 * @internal Exported for testing (`__tests__/probe-asrt-proxy-token-cross-user.test.ts`
 * drives it against a real, local-only `Bun.listen` server to prove the
 * timeout path actually closes the client socket -- no cross-user
 * involvement, no network beyond localhost).
 */
export async function connectAndSendProxyAuth(
  host: string,
  port: number,
  authHeaderValueBase64: string,
  timeoutMs: number,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    let settled = false;
    let activeSocket: { end: () => void } | undefined;
    const timer = setTimeout(() => finish(CONNECT_TIMED_OUT, activeSocket), timeoutMs);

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
          activeSocket = sock;
          if (settled) {
            // The attempt already settled (timed out) before this
            // connection actually opened -- close this late arrival
            // instead of leaving it dangling.
            try {
              sock.end();
            } catch {
              // best-effort close; the socket may already be gone.
            }
            return;
          }
          const request =
            `CONNECT example.com:443 HTTP/1.1\r\n` +
            `Proxy-Authorization: Basic ${authHeaderValueBase64}\r\n\r\n`;
          sock.write(request);
        },
        data(sock, data) {
          const text = Buffer.from(data).toString('utf-8');
          const firstLine = (text.split(/\r\n|\n/)[0] ?? '').trim();
          finish(firstLine || CONNECT_NO_RESPONSE, sock);
        },
        close(sock) {
          finish(CONNECT_NO_RESPONSE, sock);
        },
        error(_sock, error) {
          finish(`${CONNECT_REFUSED_PREFIX} ${error instanceof Error ? error.message : String(error)}`);
        },
      },
    }).catch((err: unknown) => {
      finish(`${CONNECT_REFUSED_PREFIX} ${err instanceof Error ? err.message : String(err)}`);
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

  const seenHostPorts = new Map<string, string>(); // host:port -> user:pass (KEY=value form only)
  // `${port}|${userinfo}` pairs already attempted for the --setenv form,
  // deduplicated across ticks (mirrors `seenHostPorts`'s role for the
  // KEY=value form, but keyed on the DERIVED socat-bridge target rather
  // than the assignment's own sandbox-internal value).
  const attemptedSetenvTargets = new Set<string>();
  const responseCategories = new Map<string, number>();
  let ticks = 0;
  let matchesEverFound = false;
  let connectAttempts = 0;
  // Attempts that actually received bytes back from the peer -- a timeout,
  // a refusal, or a close-with-no-data still counts as an "attempt" above,
  // but must NOT count as a response (see isGenuineProxyResponse).
  let genuineResponses = 0;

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
    const psLines = psOutput.split('\n');

    for (const line of psLines) {
      // The `=`-joined KEY=value form: unchanged endpoint-selection logic
      // (`extractHostPort` on the matched value names a host-reachable
      // address for this composition -- CodeRabbit review, Issue #2353
      // Finding 2, explicitly asked this form be left alone).
      for (const assignment of findKeyValueCredentialedProxyAssignments(line)) {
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
        if (isGenuineProxyResponse(response)) genuineResponses++;
        responseCategories.set(response, (responseCategories.get(response) ?? 0) + 1);
        console.log(`  [tick ${ticks}] connect attempt to ${hostPort}: ${response}`);
      }

      // The Linux --setenv form: only LOGGED here (visibility detection).
      // Its own value names an address inside user A's sandbox network
      // namespace, never a host-reachable one from this probe's own
      // process -- the connect attempt for this form is derived below,
      // from the socat bridge's own listen port, not from this value.
      for (const assignment of findSetenvCredentialedProxyAssignments(line)) {
        matchesEverFound = true;
        console.log(`  [tick ${ticks}] proxy env assignment found: ${redactProxyCredential(assignment)}`);
      }

      if (isSocatProcessLine(line)) {
        // Process metadata and the endpoint(s) tracked so far ONLY -- never
        // the raw `ps` line itself, which (same as a credentialed proxy env
        // assignment) this module's no-raw-token guarantee must not print
        // even though socat's own argv does not typically carry one.
        const header = parsePsLineHeader(line);
        const endpoints = [...seenHostPorts.keys()];
        console.log(
          `  [tick ${ticks}] socat process observed (user=${header?.user ?? 'unknown'} pid=${header?.pid ?? 'unknown'})` +
            (endpoints.length > 0 ? ` -- bridging endpoint(s) observed so far: ${endpoints.join(', ')}` : ''),
        );
      }
    }

    // The Linux --setenv form's connect attempt, derived from the socat
    // bridge's own listen port observed in THIS SAME `ps` listing -- never
    // from the --setenv assignment's own (sandbox-internal) value. See
    // `deriveSetenvProxyTargets`'s doc comment for why every (credential,
    // socat port) pairing is attempted rather than a single guess.
    for (const target of deriveSetenvProxyTargets(psLines)) {
      const key = `${target.port}|${target.userinfo}`;
      if (attemptedSetenvTargets.has(key)) continue;
      attemptedSetenvTargets.add(key);

      connectAttempts++;
      const authHeaderValue = basicAuthFromUserinfo(target.userinfo);
      const response = await connectAndSendProxyAuth(target.host, target.port, authHeaderValue, CONNECT_ATTEMPT_TIMEOUT_MS);
      if (isGenuineProxyResponse(response)) genuineResponses++;
      responseCategories.set(response, (responseCategories.get(response) ?? 0) + 1);
      console.log(
        `  [tick ${ticks}] connect attempt (--setenv-derived, via socat bridge port) to ${target.host}:${target.port}: ${response}`,
      );
    }

    console.log(
      `  tally: ticks=${ticks} distinctProxyEndpoints=${seenHostPorts.size} ` +
        `distinctSetenvTargets=${attemptedSetenvTargets.size} connectAttempts=${connectAttempts} ` +
        `responses=${JSON.stringify(Object.fromEntries(responseCategories))}`,
    );

    await Promise.race([sleep(args.intervalSeconds * 1000), stopPromise]);
  }

  process.off('SIGINT', onSigint);

  console.log('\n=== FINAL SUMMARY ===');
  // This probe checks for exactly two argv forms: the `=`-joined
  // `KEY=value` form and the Linux `bwrap --setenv KEY value` form. A "NO"
  // here means "not observed in EITHER of those two forms" -- it is not a
  // claim about every possible form a future ASRT version might use, so
  // the wording says so explicitly rather than printing a flat NO that
  // would read as "confirmed not visible".
  console.log(
    'Was a proxy URL/token visible to user B via `ps`, in either the KEY=VALUE or the Linux --setenv ' +
      `KEY VALUE argv form (the two forms this probe checks for)? ${
        matchesEverFound
          ? 'YES'
          : 'NO (not observed in either checked form -- this does not rule out some other, unchecked form)'
      }`,
  );
  console.log(
    'Could user B connect to the proxy port and get ANY ACTUAL RESPONSE (success or auth-rejected, i.e. ' +
      'bytes genuinely received back from the peer -- a timeout, a refusal, or a close with no data does ' +
      `NOT count) while A's command was running? ${
        connectAttempts === 0
          ? 'NOT ATTEMPTED (no credentialed proxy env assignment was ever observed in this run)'
          : genuineResponses > 0
            ? `YES (${genuineResponses} genuine response(s) out of ${connectAttempts} attempt(s) made; see the per-tick lines above for each response)`
            : `NO (${connectAttempts} attempt(s) made, but none received an actual response -- see the per-tick lines above)`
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
