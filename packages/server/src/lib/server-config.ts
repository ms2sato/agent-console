import * as path from 'node:path';
import { parseOptionalBoolean, parseIntWithDefault, parsePositiveIntWithDefault } from './env-parser.js';

/**
 * Centralized server-specific environment configuration.
 *
 * All server-only environment variables should be defined here.
 * This serves as a single source of truth and enables automatic
 * generation of BLOCKED_ENV_VARS for child processes.
 *
 * IMPORTANT: Variables that should be passed to child processes
 * (e.g., PATH, HOME, API keys for child tools) should NOT be added here.
 * Only add variables that are specific to the server's operation.
 */

export const serverConfig = {
  /** Server's environment mode (development/production) */
  NODE_ENV: process.env.NODE_ENV,
  /** Server's port binding */
  PORT: process.env.PORT || '3457',
  /**
   * Server's host binding.
   * Defaults to 0.0.0.0 (all interfaces) to avoid IPv4/IPv6 resolution issues.
   * On macOS, 'localhost' may resolve to IPv6 only (::1), causing browsers
   * that connect via IPv4 to fail.
   */
  HOST: process.env.HOST || '0.0.0.0',
  /** Log level (trace, debug, info, warn, error, fatal) */
  LOG_LEVEL: process.env.LOG_LEVEL,
  /**
   * Maximum size of output buffer per worker (in bytes).
   * This buffer stores terminal output for reconnection history.
   * Default: 100KB (100000 bytes)
   */
  WORKER_OUTPUT_BUFFER_SIZE: parsePositiveIntWithDefault(process.env.WORKER_OUTPUT_BUFFER_SIZE, 100000),
  /**
   * Maximum size of worker output file (in bytes).
   * When the live output file exceeds this, the oldest ~20% is archived into a
   * gzip segment (not destroyed) and the live file is rewritten to the remainder.
   * Default: 10MB (10 * 1024 * 1024 bytes)
   */
  WORKER_OUTPUT_FILE_MAX_SIZE: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_FILE_MAX_SIZE,
    10 * 1024 * 1024,
  ),
  /**
   * Maximum number of archived gzip segments retained per worker.
   * When exceeded after a cut, the oldest segments are deleted (their history
   * becomes unreachable). `0` opts into unlimited retention.
   * Default: 100 segments (~200MB raw / ~20MB gz at the default segment size).
   *
   * Deliberately parseIntWithDefault, not parsePositiveIntWithDefault: the
   * consumer, `worker-output-file.ts`'s `WorkerOutputFileManager.selectPrunableSegments`
   * (`maxSegments: number` field at ~L129, the method's own `cap <= 0` check
   * at ~L934-938), treats `0` AND any negative value as the "unlimited
   * retention" sentinel, not a parse failure -- same reasoning as
   * `EMBEDDED_AGENT_IDLE_EVICTION_MS` below.
   */
  WORKER_OUTPUT_MAX_SEGMENTS: parseIntWithDefault(process.env.WORKER_OUTPUT_MAX_SEGMENTS, 100),
  /**
   * Server-side cap on the bytes served in a single `history-range` response
   * (backwards paging). The client's `maxBytes` hint is min'd against this; the
   * server also clamps to a single storage unit (one segment or the live file),
   * so a response never stitches across a boundary (terminal-history-paging.md §5.2).
   * Default: 256KB (256 * 1024 bytes)
   */
  WORKER_OUTPUT_RANGE_MAX_BYTES: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_RANGE_MAX_BYTES,
    256 * 1024,
  ),
  /**
   * Maximum number of unresolved history requests (`request-history` and
   * `request-history-range` share one counter) per worker WebSocket connection.
   * A request over the cap is answered immediately with `HISTORY_LOAD_FAILED`.
   * A legitimate client is single-flight per channel (at most 2 outstanding),
   * so the default leaves headroom for a reconnect/resync overlap
   * (terminal-history-paging.md §5.1).
   * Default: 4
   */
  WORKER_WS_HISTORY_MAX_IN_FLIGHT: parsePositiveIntWithDefault(
    process.env.WORKER_WS_HISTORY_MAX_IN_FLIGHT,
    4,
  ),

  /**
   * Time box (ms) for a repository's pause / resume command. The command never
   * blocks the pause or resume itself, but a hung command must not hold the
   * request open indefinitely.
   */
  SESSION_HOOK_COMMAND_TIMEOUT_MS: parsePositiveIntWithDefault(
    process.env.SESSION_HOOK_COMMAND_TIMEOUT_MS,
    60_000,
  ),

  /**
   * Ceiling on how far restore walks BACK through archived segments looking
   * for a compaction boundary. Generous by default: the walk stops at a
   * boundary or the true start in the ordinary case, and this only bounds the
   * pathological history that has neither. Exceeding it is treated exactly as
   * a pruned history -- partial restore from the first `user-message` within
   * what was read -- because uncapped, a very long history would be assembled
   * into memory and then into the `init` payload.
   */
  WORKER_OUTPUT_RESTORE_MAX_BYTES: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_RESTORE_MAX_BYTES,
    16 * 1024 * 1024,
  ),
  /**
   * Ceiling on how far the DISPLAY read (`readHistoryForDisplay`) walks BACK
   * through archived segments filling `WORKER_OUTPUT_INITIAL_HISTORY_LINES`
   * (R2, #1506). Same shape as `WORKER_OUTPUT_RESTORE_MAX_BYTES` but a
   * distinct knob -- the two answer different questions (how much
   * reconstruction context is safe to hand a fresh conversation vs. how much
   * archive I/O one client's initial-load request may cost) and are not
   * guaranteed to want the same value going forward. Exceeding it (or
   * exhausting every segment, or hitting a pruned/absent segment) simply
   * stops the walk early: the caller renders whatever was assembled, trimmed
   * to the line budget -- unlike restore, there is no distinct discriminated
   * verdict reported to a display consumer for why the walk stopped.
   */
  WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES,
    16 * 1024 * 1024,
  ),
  /**
   * Interval for flushing buffered output to file (in milliseconds).
   * Default: 100ms
   */
  WORKER_OUTPUT_FLUSH_INTERVAL: parsePositiveIntWithDefault(process.env.WORKER_OUTPUT_FLUSH_INTERVAL, 100),
  /**
   * Threshold for flushing buffered output to file (in bytes).
   * When buffer exceeds this size, it's flushed immediately.
   * Default: 64KB (64 * 1024 bytes)
   */
  WORKER_OUTPUT_FLUSH_THRESHOLD: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_FLUSH_THRESHOLD,
    64 * 1024,
  ),
  /**
   * Line budget of the display window sent on initial connection.
   * Full history is still saved; only a recent window is sent. The window is
   * the LONGER of the last N lines (this knob) and the last M bytes
   * (`WORKER_OUTPUT_INITIAL_HISTORY_MIN_BYTES`), line-head aligned.
   * Default: 5000 lines. Line count alone says little about size: measured on
   * Claude Code (Ink-style) streams, lines average ~18 bytes, so 5000 lines is
   * only ~82-98 KB -- not the "500KB-1MB" a plain-text estimate suggests.
   */
  WORKER_OUTPUT_INITIAL_HISTORY_LINES: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_INITIAL_HISTORY_LINES,
    5000,
  ),
  /**
   * Byte floor of the display window sent on initial connection. The window is
   * the LONGER of the last `WORKER_OUTPUT_INITIAL_HISTORY_LINES` lines and the
   * last M bytes, where the byte window's start is moved BACKWARD to the
   * nearest line head (never forward, which would shrink it below the floor).
   * Short-line streams (~18 bytes/line measured) otherwise yield a window of
   * under 100 KB, too small for a terminal to hold several screens of recent
   * output. Display read only; the restore reader is unaffected.
   * Default: 512KB (512 * 1024 bytes)
   */
  WORKER_OUTPUT_INITIAL_HISTORY_MIN_BYTES: parsePositiveIntWithDefault(
    process.env.WORKER_OUTPUT_INITIAL_HISTORY_MIN_BYTES,
    512 * 1024,
  ),
  /**
   * Largest number of content bytes the file viewer returns for one file
   * (`GET .../files/content`). A larger file comes back cut to this many bytes
   * with `truncated: true`. Positive-only: `0` or a negative value would turn
   * the bound into "return nothing", so it falls back to the default.
   * Default: 1MiB (1024 * 1024 bytes)
   */
  FILE_VIEWER_MAX_BYTES: parsePositiveIntWithDefault(process.env.FILE_VIEWER_MAX_BYTES, 1024 * 1024),
  /**
   * Days a `completed` job row is kept before the queue's retention sweep deletes it.
   * `stalled` rows are never swept.
   * Default: 30
   */
  JOB_COMPLETED_RETENTION_DAYS: parsePositiveIntWithDefault(process.env.JOB_COMPLETED_RETENTION_DAYS, 30),
  /*
   * Memory bound of the three INBOUND_WEBHOOK_ATTACHMENT_* limits below. Every file fetched for one
   * message is held in memory until all target sessions have their copy, so one job can hold up to
   * MAX_COUNT x MAX_BYTES (10 x 25 MiB = 250 MiB by default). The job queue runs 4 jobs at a time by
   * default (`jobConcurrency` in app-context.ts), so the per-process worst case is that times the
   * concurrency, about 1 GiB. This is an accepted bound: the fan-out is one repository's designated
   * sessions and attachments are few and small in practice. Raising MAX_COUNT or MAX_BYTES scales it
   * linearly. There is deliberately no total-bytes cap.
   */
  /**
   * Inbound webhook attachments: time allowed for ONE file (connect, headers and body together).
   * A file that is not complete by then is skipped, never retried.
   * Default: 10 seconds
   */
  INBOUND_WEBHOOK_ATTACHMENT_TIMEOUT_MS: parsePositiveIntWithDefault(
    process.env.INBOUND_WEBHOOK_ATTACHMENT_TIMEOUT_MS,
    10_000,
  ),
  /**
   * Inbound webhook attachments: largest size of ONE file. Checked against the declared size and
   * `Content-Length` first, and enforced while streaming; a file over the cap is skipped.
   * Default: 25MiB (25 * 1024 * 1024 bytes)
   */
  INBOUND_WEBHOOK_ATTACHMENT_MAX_BYTES: parsePositiveIntWithDefault(
    process.env.INBOUND_WEBHOOK_ATTACHMENT_MAX_BYTES,
    25 * 1024 * 1024,
  ),
  /**
   * Inbound webhook attachments: most files attempted per message, in payload order. The rest are
   * skipped and counted.
   * Default: 10
   */
  INBOUND_WEBHOOK_ATTACHMENT_MAX_COUNT: parsePositiveIntWithDefault(
    process.env.INBOUND_WEBHOOK_ATTACHMENT_MAX_COUNT,
    10,
  ),
  /**
   * Inbound webhook signed replies: time allowed for ONE reply attempt (connect, headers and body
   * read together). An attempt not complete by then is reported to the caller, never retried here.
   * Default: 10 seconds
   */
  INBOUND_WEBHOOK_REPLY_TIMEOUT_MS: parsePositiveIntWithDefault(
    process.env.INBOUND_WEBHOOK_REPLY_TIMEOUT_MS,
    10_000,
  ),
  /**
   * Base URL for the application.
   * Used to generate URLs in outbound notifications (e.g., Slack "Open Session" button).
   * If not set, notifications will show a warning about missing configuration.
   * Example: APP_URL=https://agent-console.example.com
   */
  APP_URL: process.env.APP_URL || '',
  /**
   * GitHub webhook secret for verifying webhook signatures.
   * Required for inbound GitHub integration. If not set, webhooks are dropped.
   */
  GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET ?? '',
  /**
   * Authentication mode.
   * - 'none': Single-user mode (default). No login required.
   * - 'multi-user': Multi-user mode with OS authentication.
   *
   * Validated once at module load, for boot-time wiring. Call-time checks
   * (the spawn / elevation path, whose tests flip the mode per call) use
   * `isMultiUserAuthMode()` in `services/privilege-elevation.ts` instead.
   */
  AUTH_MODE: (() => {
    const mode = process.env.AUTH_MODE ?? 'none';
    if (mode !== 'none' && mode !== 'multi-user') {
      throw new Error(`Invalid AUTH_MODE: '${mode}'. Must be 'none' or 'multi-user'.`);
    }
    return mode as 'none' | 'multi-user';
  })(),
  /**
   * Operator switch for the OS sandbox, `off` unless set to `on`. With `off`,
   * the settings inspection reads Bash permission rules only, so no resolved
   * config is ever `enabled`. `on` is for development and experiments.
   */
  AGENT_CONSOLE_OS_SANDBOX: (() => {
    const mode = process.env.AGENT_CONSOLE_OS_SANDBOX ?? 'off';
    if (mode !== 'on' && mode !== 'off') {
      throw new Error(`Invalid AGENT_CONSOLE_OS_SANDBOX: '${mode}'. Must be 'on' or 'off'.`);
    }
    return mode as 'on' | 'off';
  })(),
  /**
   * OS username of the shared account for shared-session creation.
   * When set in AUTH_MODE=multi-user, enables shared-session creation.
   * Ignored in AUTH_MODE=none.
   * See docs/design/shared-orchestrator-session.md.
   *
   * Empty string is treated as unset (operator-friendly).
   */
  AGENT_CONSOLE_SHARED_USERNAME: process.env.AGENT_CONSOLE_SHARED_USERNAME || undefined,
  /**
   * Controls the Secure attribute on the auth session cookie. Tri-state:
   * - unset (undefined or empty string): current behavior, secure = (NODE_ENV === 'production').
   *   Empty string is treated as unset (operator-friendly).
   * - 'false': never set Secure. For trusted-network plain-HTTP deployments
   *   (e.g. Cloudflare WARP / VPN internal networks) where the browser would
   *   otherwise drop the Secure cookie over HTTP. Disabling on an untrusted
   *   network enables session hijack.
   * - 'true': always set Secure.
   *
   * Any other non-empty value throws (fail-fast). Case-sensitive.
   */
  AUTH_COOKIE_SECURE: (() => {
    try {
      return parseOptionalBoolean(process.env.AUTH_COOKIE_SECURE);
    } catch (e) {
      throw new Error(`Invalid AUTH_COOKIE_SECURE: ${(e as Error).message}`);
    }
  })(),
  /**
   * PTY backend selector.
   * - 'bun-terminal' (default): use `Bun.spawn({ terminal: ... })` (Bun >= 1.3.5).
   * - 'bun-pty': use the bun-pty native shared library.
   *
   * See docs in `lib/pty-provider.ts` for the migration evaluation. Stage 2
   * flips the default to 'bun-terminal'; 'bun-pty' remains selectable as a
   * rollback escape hatch until Stage 3 retires it.
   */
  PTY_PROVIDER: (() => {
    const value = process.env.PTY_PROVIDER ?? 'bun-terminal';
    if (value !== 'bun-pty' && value !== 'bun-terminal') {
      throw new Error(`Invalid PTY_PROVIDER: '${value}'. Must be 'bun-pty' or 'bun-terminal'.`);
    }
    return value as 'bun-pty' | 'bun-terminal';
  })(),
  /**
   * VS Code "Open" mode selector.
   * - undefined (default): capability service decides based on AUTH_MODE.
   *   AUTH_MODE=multi-user -> 'remote-url-scheme' (server likely on remote host);
   *   otherwise 'local-spawn'.
   * - 'local-spawn': server spawns `code <path>` locally.
   * - 'remote-url-scheme': client opens `vscode://vscode-remote/...` URL.
   *
   * Empty string is treated as unset (operator-friendly).
   */
  VSCODE_OPEN_MODE: (() => {
    const raw = process.env.VSCODE_OPEN_MODE?.trim();
    if (!raw) return undefined;
    if (raw !== 'local-spawn' && raw !== 'remote-url-scheme') {
      throw new Error(
        `Invalid VSCODE_OPEN_MODE: '${raw}'. Must be 'local-spawn' or 'remote-url-scheme'.`
      );
    }
    return raw as 'local-spawn' | 'remote-url-scheme';
  })(),
  /**
   * Host to embed in `vscode://vscode-remote/ssh-remote+HOST<path>` URLs when
   * `VSCODE_OPEN_MODE === 'remote-url-scheme'`. When unset, the client uses
   * `window.location.hostname`.
   *
   * Empty string is treated as unset (operator-friendly).
   */
  VSCODE_REMOTE_HOST: (() => {
    const raw = process.env.VSCODE_REMOTE_HOST?.trim();
    return raw || undefined;
  })(),
  /**
   * Absolute path (or bare command name) used to invoke `bun` when spawning
   * the embedded-agent loop subprocess as a (possibly elevated, cross-user)
   * OS process. Defaults to `process.execPath` -- the absolute path of the
   * `bun` binary currently running this server process.
   *
   * Single-user / dev: this default is EXACT by construction. `process.execPath`
   * is literally the same binary file the server itself is running -- there is
   * no PATH lookup, and therefore no PATH ambiguity, involved in choosing it.
   *
   * This correctness rests on a documented assumption about how the server is
   * deployed: the current deploy shape is `bun dist/index.js` (or
   * `bun src/index.ts` in dev), so `process.execPath` IS the bun interpreter
   * executing this file. If a future deploy shape switches to
   * `bun build --compile` (producing a standalone compiled binary),
   * `process.execPath` would resolve to THAT compiled binary instead of a bun
   * interpreter, and this default would silently become wrong. This is not a
   * TODO -- it is the boundary of what this default is known to be correct for.
   *
   * Multi-user: real deployments set this explicitly via
   * `scripts/setup-multiuser-for-ubuntu.sh` (unchanged from before this
   * default changed); the `process.execPath` default only matters for an
   * unconfigured / dev instance. In multi-user mode, the subprocess runs
   * inside an elevated login shell (`sudo -u <user> -i sh -c '...'`) whose
   * non-interactive, non-bash `sh` (dash on Ubuntu) does not source `.bashrc`
   * -- a user-local `~/.bun/bin/bun` install is therefore NOT resolvable by
   * bare name inside that shell. Set this to an absolute path (e.g.
   * '/usr/local/bin/bun') reachable by every elevation target user;
   * `scripts/setup-multiuser-for-ubuntu.sh` provisions this path and
   * configures the systemd unit's Environment= accordingly.
   *
   * See .claude/rules/os-environment-coupling.md for the general principle:
   * elevated commands must not resolve binaries by PATH-only name.
   */
  EMBEDDED_AGENT_BUN_PATH: process.env.EMBEDDED_AGENT_BUN_PATH || process.execPath,
  /**
   * Absolute path (or bare command name) used to invoke `bun` when running
   * the per-command ASRT (`@anthropic-ai/sandbox-runtime`) `srt` CLI via
   * `caller-command-execution.ts`'s gateway wrap.
   *
   * Same precedent as `EMBEDDED_AGENT_BUN_PATH` immediately above: defaults
   * to `process.execPath` (exact by construction for single-user / dev),
   * and multi-user deployments set this explicitly so the elevated target
   * user's non-interactive, non-bash `sh` can resolve it without a PATH
   * lookup. See `.claude/rules/os-environment-coupling.md` Discipline 3.
   */
  ASRT_BUN_PATH: process.env.ASRT_BUN_PATH || process.execPath,
  /**
   * Absolute path to the embedded-agent subprocess entry (the bundled
   * `embedded-agent.js`, or an equivalent entry point), used to short-circuit
   * `resolveEmbeddedAgentEntryPath()`'s own 3-tier resolution.
   *
   * Unset (the default): `resolveEmbeddedAgentEntryPath()`'s existing 3-tier
   * resolution runs unaffected -- single-user / dev setups see no behavior
   * change.
   *
   * Set: the `EmbeddedAgentWorkerService` constructor uses this value
   * VERBATIM in place of calling `resolveEmbeddedAgentEntryPath()` at all --
   * mirroring how `EMBEDDED_AGENT_BUN_PATH` above is consumed directly at
   * that same call site. There is no PATH search and no `existsSync` check
   * here; reachability at the elevation target is verified by the deploy
   * script's own fail-closed check, not by this config field.
   *
   * Why this exists: in multi-user elevation,
   * `resolveEmbeddedAgentEntryPath()`'s "bundle sibling" branch resolves a
   * path inside the service user's HOME (mode 0750), which is unreachable to
   * any OTHER elevation-target user even though the file itself is
   * world-readable -- the same class of bug `EMBEDDED_AGENT_BUN_PATH` fixed
   * for the `bun` binary itself.
   *
   * Deliberately NOT derived from `EMBEDDED_AGENT_BUN_PATH`'s directory:
   * these are two independent knobs for two different physical resources (a
   * bundle file vs. a binary) with different conventional FHS locations
   * (`/usr/local/bin` vs. `/usr/local/lib/agent-console/`).
   *
   * Empty string is treated as unset (operator-friendly, same
   * trim-to-undefined convention as `VSCODE_REMOTE_HOST`).
   *
   * See .claude/rules/os-environment-coupling.md for the general principle:
   * elevated commands must not resolve binaries by PATH-only name.
   */
  EMBEDDED_AGENT_ENTRY_PATH: (() => {
    const raw = process.env.EMBEDDED_AGENT_ENTRY_PATH?.trim();
    return raw || undefined;
  })(),
  /**
   * Milliseconds of continuous idleness after which a `claude-sdk` embedded-agent
   * worker's subprocess is evicted. Governs that engine only -- `openai-api`
   * workers are never evicted.
   *
   * Eviction drops the subprocess; the worker stays logically alive and the
   * next message delivered to it transparently wakes it (re-activating and
   * resuming the conversation), so the user is meant not to notice.
   *
   * `0` -- or any non-positive value -- disables eviction entirely. An
   * unparseable value falls back to the default rather than disabling: a typo
   * in an env var silently switching off memory management is a footgun, and
   * this is a system boundary where the one guard is worth it.
   *
   * Deliberately parseIntWithDefault, not parsePositiveIntWithDefault: `0` is
   * this field's valid disabled state, not a parse failure.
   *
   * Default: 30 minutes. Tests set it to a handful of milliseconds.
   */
  EMBEDDED_AGENT_IDLE_EVICTION_MS: parseIntWithDefault(
    process.env.EMBEDDED_AGENT_IDLE_EVICTION_MS,
    30 * 60 * 1000,
  ),
  /**
   * CA bundle (PEM file) the server's OWN outbound TLS `fetch` calls verify
   * against, via `lib/outbound-tls.ts`. Lets CA updates follow the OS package
   * manager instead of Bun releases (Bun's bundled list cannot be replaced
   * process-wide).
   *
   * - unset / empty: `/etc/ssl/certs/ca-certificates.crt` when it exists,
   *   otherwise Bun's bundled list, silently (no intent was expressed, so the
   *   fallback is the default, not a degraded mode).
   * - a path: that file. Missing or unreadable at boot refuses to start.
   * - the literal `bundled`: Bun's bundled list, explicitly.
   *
   * Server-only like every key here (`env-filter` keeps it out of child
   * processes); the embedded-agent loop receives the resolved path as
   * `AGENT_CONSOLE_TLS_CA_FILE` instead. The file must be readable by every
   * spawn user.
   */
  OUTBOUND_TLS_CA_FILE: (() => {
    const raw = process.env.OUTBOUND_TLS_CA_FILE?.trim();
    return raw || undefined;
  })(),
  /**
   * The origin the server believes it is reachable at by human viewers
   * (e.g. 'http://192.168.1.12:6340'). Used to mint absolute artifact-viewer
   * URLs (HTML Artifacts) -- there is no other viewer-facing
   * base URL in the codebase; `getMcpBaseUrl` is a same-host agent
   * dial-back address, not a value a human on another machine should open.
   *
   * NO SILENT DEFAULT of any kind, and NEVER derived from a request `Host`
   * header -- MCP tool calls arrive over the localhost dial-back, so the
   * `Host` header an MCP handler sees names the wrong machine. When unset,
   * consumers must fall back to a relative path plus an explicit note that
   * the origin is unconfigured (docs/design/html-artifacts.md §4.1).
   *
   * `dev.sh` exports 'http://localhost:<PORT>' for single-user dev
   * convenience; `scripts/setup-multiuser-for-ubuntu.sh` provisions it as an
   * operator-supplied opt-in value (it knows the host it installs on).
   *
   * Empty string is treated as unset (operator-friendly, same
   * trim-to-undefined convention as `VSCODE_REMOTE_HOST`).
   *
   * Trailing slash(es) are stripped: `buildArtifactToolResult` (mcp-server.ts)
   * concatenates this value directly with a leading-slash relative path, so
   * an operator-supplied trailing slash (e.g. `http://host:6340/`) would
   * otherwise produce a double slash in the minted artifact URL.
   */
  AGENT_CONSOLE_PUBLIC_ORIGIN: (() => {
    const raw = process.env.AGENT_CONSOLE_PUBLIC_ORIGIN?.trim();
    return raw ? raw.replace(/\/+$/, '') : undefined;
  })(),

  /**
   * The internet-facing origin that the reverse proxy routes to this server
   * (e.g. 'https://hooks.example.com'). Used to show an inbound webhook
   * endpoint's full receive URL (`<origin>/webhooks/in/<id>`) to the admin who
   * registers it with the sending side.
   *
   * Only the webhook paths are exposed to the internet, so
   * `AGENT_CONSOLE_PUBLIC_ORIGIN` and `APP_URL` are human-facing values that
   * are NOT reachable by a sender: they must never be substituted for this one,
   * and nothing falls back to them.
   *
   * Empty string is treated as unset, whitespace is trimmed and trailing
   * slash(es) are stripped, the same conventions as
   * `AGENT_CONSOLE_PUBLIC_ORIGIN`. Unset means the UI shows the path only.
   */
  AGENT_CONSOLE_INTERNET_ORIGIN: (() => {
    const raw = process.env.AGENT_CONSOLE_INTERNET_ORIGIN?.trim();
    return raw ? raw.replace(/\/+$/, '') : undefined;
  })(),
  /**
   * Path of the bootstrap config (YAML) applied at every start. Empty or unset means the feature is
   * off. Whitespace is trimmed. See docs/design/bootstrap-config.md.
   */
  AGENT_CONSOLE_BOOTSTRAP_FILE: process.env.AGENT_CONSOLE_BOOTSTRAP_FILE?.trim() || undefined,
  /**
   * `1` makes the bootstrap log what it would do and write nothing. Any other value, or unset, is
   * off.
   */
  AGENT_CONSOLE_BOOTSTRAP_DRY_RUN: process.env.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN === '1',
} as const;

/**
 * Resolution result of {@link resolveAsrtCliPath}: which CLI entry point to
 * invoke, and whether it came from the deploy-provisioned env var or from
 * package resolution.
 */
export interface AsrtCliPathResolution {
  path: string;
  source: 'env' | 'package';
}

/**
 * Resolve the absolute path to ASRT's `srt` CLI entry point
 * (`@anthropic-ai/sandbox-runtime`'s `dist/cli.js`), for
 * `caller-command-execution.ts`'s gateway wrap.
 *
 * CORRECTED (the doc comment that used to live here was wrong -- see below
 * for the measurement that disproved it; do not restore the earlier claim):
 * tier 2 (package resolution) is a DEV-WORKSPACE-ONLY fallback, NOT reachable
 * in a bundled production deploy. `embedded-agent-sandbox-runtime.ts` imports
 * `SandboxRuntimeConfig` from `@anthropic-ai/sandbox-runtime` as a
 * TYPE-ONLY import (`import type { ... }`), which Bun's bundler erases at
 * build time -- confirmed by running a real `bun run build` and grepping
 * `dist/server.js`: the only occurrence of the string
 * `"anthropic-ai/sandbox-runtime"` in the whole bundle is the STRING LITERAL
 * inside this very function's `Bun.resolveSync(...)` call below, not an
 * actual module import. `build.ts`'s `dist/package.json` generation
 * (`getNativeDependencies()`) only ever lists `bun-pty`; ASRT is never added
 * to it. Confirmed further by actually running `bun install --production`
 * inside a real `dist/` build: `node_modules/@anthropic-ai` does not exist
 * afterward. `Bun.resolveSync('@anthropic-ai/sandbox-runtime/package.json',
 * <dist dir>)` run from inside that same `dist/` directory THROWS
 * (`ResolveMessage: Cannot find package '@anthropic-ai/sandbox-runtime'`).
 *
 * Practical consequence: in a real production bundled deploy, tier 1
 * (`ASRT_CLI_PATH`) is NOT optional for any caller whose settings resolve
 * `sandbox.enabled: true` -- the deploy script (`scripts/update-and-deploy-
 * for-multiuser-ubuntu.sh`'s ASRT vendor-install step) MUST set it in the
 * systemd unit's environment. When it is absent, this function throws
 * (tier 2's `Bun.resolveSync` call fails exactly as above), and that throw
 * propagates synchronously out of `spawnCallerCommand`, which is declared
 * `async` -- so its returned promise REJECTS. This is FAIL-CLOSED by
 * construction (an accident of `Bun.resolveSync` throwing, not a designed
 * safety check): the wrapped command is never handed to `spawnAsUserImpl`
 * at all, so the command simply never runs -- sandboxed or not. See
 * `docs/design/embedded-agent-os-sandbox.md`'s "Fail-closed behavior when
 * `ASRT_CLI_PATH` is absent" section for the two call sites' concrete
 * user-visible failure shapes and the operator remediation (re-render the
 * systemd unit).
 *
 * Two-tier resolution (unlike `resolveEmbeddedAgentEntryPath`'s three-tier
 * shape -- `@agent-console/embedded-agent` is a private workspace package
 * bundled into `dist/embedded-agent.js` and has its own "bundle sibling"
 * fallback; ASRT, being a real npm dependency with a type-only import site,
 * only ever resolves via tier 1 in production, so a third, source-tree-
 * relative fallback tier would add no additional coverage here):
 *
 * 1. `ASRT_CLI_PATH` env var, when set (non-empty after trim): used VERBATIM.
 *    The deploy script sets this to the vendor directory's fixed absolute
 *    path (`docs/design/embedded-agent-os-sandbox.md`'s "ASRT version and
 *    the CLI's config-passing mechanism" section) -- a dedicated,
 *    version-pinned `node_modules` installation every elevation-target OS
 *    user can read. Reachability at the elevation target is the deploy
 *    script's concern, not this function's.
 * 2. Otherwise: `Bun.resolveSync('@anthropic-ai/sandbox-runtime/package.json',
 *    baseDir)`, then join `path.dirname(...)` with `dist/cli.js` -- the
 *    package-manager view, correct ONLY for a dev workspace checkout (where
 *    the real npm dependency is actually installed in `node_modules`), and
 *    unreachable in a bundled production deploy per the measurement above.
 *
 * `baseDir` defaults to `import.meta.dir` but is overridable as a test seam,
 * mirroring `resolveEmbeddedAgentEntryPath`'s own parameter.
 */
export function resolveAsrtCliPath(baseDir: string = import.meta.dir): AsrtCliPathResolution {
  const envPath = process.env.ASRT_CLI_PATH?.trim();
  if (envPath) {
    return { path: envPath, source: 'env' };
  }
  const pkgJson = Bun.resolveSync('@anthropic-ai/sandbox-runtime/package.json', baseDir);
  return { path: path.join(path.dirname(pkgJson), 'dist/cli.js'), source: 'package' };
}

/**
 * Resolve whether the auth cookie should carry the Secure attribute.
 * Unset AUTH_COOKIE_SECURE preserves the historical behavior (Secure in production).
 */
export function resolveAuthCookieSecure(
  config: Pick<ServerConfig, 'AUTH_COOKIE_SECURE' | 'NODE_ENV'> = serverConfig,
): boolean {
  return config.AUTH_COOKIE_SECURE ?? config.NODE_ENV === 'production';
}

/**
 * Whether to emit the loud startup warning: secure cookies are explicitly
 * disabled in a production serving context, where the auth cookie would
 * otherwise be Secure. Fires ONLY in this case to avoid dev-startup noise.
 */
export function shouldWarnInsecureAuthCookie(
  config: Pick<ServerConfig, 'AUTH_COOKIE_SECURE' | 'NODE_ENV'> = serverConfig,
): boolean {
  return config.AUTH_COOKIE_SECURE === false && config.NODE_ENV === 'production';
}

/**
 * Whether to run the boot-time `EMBEDDED_AGENT_BUN_PATH` assessment (Issue
 * #1291). Gated on multi-user mode only -- single-user's `process.execPath`
 * default is correct by construction (see the field's own doc comment
 * above), so running the assessment there would only ever produce noise.
 */
export function shouldCheckEmbeddedAgentBunPath(
  config: Pick<ServerConfig, 'AUTH_MODE'> = serverConfig,
): boolean {
  return config.AUTH_MODE === 'multi-user';
}

/**
 * Whether to emit the informational boot-time log line: `AGENT_CONSOLE_PUBLIC_ORIGIN`
 * is unset, so artifact-viewer tools will return relative paths instead of
 * absolute URLs. Deliberately mode-independent (NOT keyed on AUTH_MODE
 * single-user vs multi-user) -- docs/design/html-artifacts.md §4.1's
 * "no mode-keyed inference anywhere" is load-bearing; a mode-keyed check
 * here would silently reintroduce the exact inference the spec forbids.
 */
export function shouldLogUnconfiguredPublicOrigin(
  config: Pick<ServerConfig, 'AGENT_CONSOLE_PUBLIC_ORIGIN'> = serverConfig,
): boolean {
  return config.AGENT_CONSOLE_PUBLIC_ORIGIN === undefined;
}

/**
 * Default patterns to ignore when watching for file changes.
 * These are commonly excluded directories and files that generate
 * frequent changes but are not relevant to git diff updates.
 */
const DEFAULT_FILE_WATCH_IGNORE_PATTERNS = [
  '.git',
  'node_modules',
  '.DS_Store',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '.log',
  '.env.local',
  'bun.lockb',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
];

/**
 * Parse comma-separated ignore patterns from environment variable.
 * If not set, returns the default patterns.
 *
 * Example: FILE_WATCH_IGNORE_PATTERNS=".git,node_modules,.cache,tmp"
 */
function parseFileWatchIgnorePatterns(): string[] {
  const envValue = process.env.FILE_WATCH_IGNORE_PATTERNS;
  if (!envValue) {
    return DEFAULT_FILE_WATCH_IGNORE_PATTERNS;
  }
  return envValue.split(',').map(p => p.trim()).filter(p => p.length > 0);
}

/**
 * Patterns to ignore when watching for file changes.
 * Can be customized via FILE_WATCH_IGNORE_PATTERNS environment variable.
 * Format: comma-separated list of patterns (e.g., ".git,node_modules,.cache")
 */
export const fileWatchIgnorePatterns = parseFileWatchIgnorePatterns();

/**
 * List of environment variable names that are server-only.
 * Auto-generated from serverConfig keys.
 * Used by env-filter to prevent these from being passed to child processes.
 */
export const SERVER_ONLY_ENV_VARS = Object.keys(serverConfig) as ReadonlyArray<
  keyof typeof serverConfig
>;

/** Type for server configuration */
export type ServerConfig = typeof serverConfig;
