/**
 * EmbeddedAgentWorkerService — server-side lifecycle for embedded-agent workers.
 *
 * Combines InteractiveProcessManager's subprocess mechanics (spawnAsUser, a
 * long-lived stdin the caller feeds, concurrent stdout/stderr reads, exit
 * observation ordered AFTER stream completion) with the AgentWorker
 * persistence/output model (epoch/offset append-only stream reused for NDJSON
 * event lines).
 *
 * Spec: docs/design/embedded-agent-worker.md Part II §"Server-side management".
 *
 * This service is a FEEDING spawnAsUser consumer: stdin stays open for the
 * process lifetime (init / user-message / cancel / shutdown commands are fed
 * over time), so the fire-and-forget `stdin.end()` obligation does NOT apply.
 * The drain obligation is satisfied by the stdout / stderr readers, whose
 * completion is tracked via `streamsDone` (never fire-and-forget).
 *
 * Staying open for the process lifetime is not staying open forever: at
 * teardown the stdin sink must still be closed explicitly, or the OS pipe fd
 * is left for incidental GC -- the same unsound pattern previously flagged
 * as unacceptable for the PTY master-fd handle. `endStdinSafely` (a private
 * method on this class) is called from both teardown points -- the exit
 * observer (`handleExit`) and the activation-failure catch in
 * `runActivation` -- so every path that stops owning a live stdin sink
 * closes it deterministically. See `.claude/rules/elevation-helpers.md`'s
 * "feeding-consumer teardown obligation".
 */
import type { Subprocess, FileSink } from 'bun';
import * as v from 'valibot';
import {
  NdjsonLineSplitter,
  EmbeddedAgentEventSchema,
  EmbeddedAgentServerOnlyEventSchema,
  EFFORT_LEVELS,
  matchSlashCommand,
  parseClaudeCodeVersionLine,
  type EmbeddedAgentDefinition,
  type EmbeddedAgentCommand,
  type EmbeddedAgentEvent,
  type EmbeddedAgentServerEvent,
  type EmbeddedAgentServerOnlyEvent,
  type EmbeddedAgentEngine,
  type EmbeddedAgentServerNotification,
  type EmbeddedAgentRestoredMessage,
  type EmbeddedAgentRestoredUsage,
  type EmbeddedAgentAttachment,
  type AgentActivityState,
  type ExitReason,
  type SdkResumeFailureReason,
  type EmbeddedAgentSandboxResolution,
  type EmbeddedAgentSandboxConfig,
  unresolvedSandboxResolution,
  buildSandboxRefusalText,
} from '@agent-console/shared';
import { loadInstructions, assembleSystemPrompt } from '@agent-console/embedded-agent/src/system-prompt.js';
import { reconstructConversation, RestoreReconstructionError } from '@agent-console/embedded-agent/src/restore.js';
import { prepareMemoryDir, type EnsureMemoryDirFn } from '../lib/memory-dir.js';
import type { InternalSession } from './internal-types.js';
import type { InternalEmbeddedAgentWorker, InternalWorker, WrittenNoticeOutcome } from './worker-types.js';
import { ActivationSupersededError, type WorkerManager } from './worker-manager.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import type { McpTokenRegistry } from '../mcp/mcp-auth.js';
import type { McpServerPermissionRepository } from '../repositories/mcp-server-permission-repository.js';
import { listAllowedProjectMcpServerPairs, resolveMcpPermissionScope } from '../lib/mcp-server-permissions.js';
import type { WorkerOutputFileManager } from '../lib/worker-output-file.js';
import { spawnAsUser, type SpawnAsUserFn } from './privilege-elevation.js';
import { buildEmbeddedAgentLoopCommand } from './embedded-agent-loop-command.js';
import { getCleanChildProcessEnv } from './env-filter.js';
import { buildAgentConsoleEnv, buildAgentConsoleRuntimeEnv } from './agent-console-env.js';
import { IdleEvictionTimers } from './embedded-agent-idle-eviction.js';
import { resolveEffectiveContextWindow } from './embedded-agent-context-window.js';
import { resolveEffectiveModelParams } from './embedded-agent-model-params.js';
import { loadProviderKey, ProviderKeyStoreError, PROVIDER_KEY_STORE_UI_MESSAGES } from './provider-key-store.js';
import { resolveEmbeddedAgentSandboxConfig } from './embedded-agent-sandbox-config.js';
import { sessionSettingsSubject, type SandboxSettingsCheck } from './sandbox-settings-check.js';
import {
  buildPtyNotificationText,
  buildReplyInstructions,
  extractNotificationSummary,
  type PtyNotificationParams,
} from '../lib/pty-notification.js';
import { createLogger } from '../lib/logger.js';
import { resolveUploadDir } from '../lib/message-upload-dir.js';
import { serverConfig, resolveAsrtCliPath } from '../lib/server-config.js';
import { resolveSandboxConfigScratchDir } from '../lib/sandbox-config-file.js';
import { SessionDeletingError, SessionPausingError } from '../lib/errors.js';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import type { WindowObservation } from './embedded-agent-window-observations.js';

const logger = createLogger('embedded-agent-worker-service');

/**
 * Resolution result of {@link resolveEmbeddedAgentEntryPath}. `source` reveals
 * which branch was taken so callers (and the real-machine smoke test,
 * `scripts/smoke/check-embedded-agent-elevation.ts`) can assert the
 * deployment-correct branch was actually exercised rather than the dev-only
 * fallback silently "working" because both paths happen to resolve on a dev
 * checkout.
 */
export interface EmbeddedAgentEntryResolution {
  path: string;
  source: 'bundle' | 'package' | 'fallback';
}

/**
 * Resolve the absolute path to the embedded-agent subprocess entry.
 *
 * `@agent-console/embedded-agent` is a private workspace package (see its
 * `package.json`), so it is never installed by `bun install --production`
 * into a bundled deploy's `dist/` tree — package-manager resolution is only
 * possible in a dev workspace checkout. Three-tier resolution, tried in
 * order:
 *
 * 1. **Bundle sibling** (production-deploy-correct): `packages/server/build.ts`
 *    bundles the embedded-agent loop to `dist/embedded-agent.js`, a sibling
 *    of `dist/server.js`. Under a bundled deploy (`bun dist/index.js`),
 *    `baseDir` (default `import.meta.dir`) points into that same `dist/`
 *    directory, so `embedded-agent.js` sits right next to the running server.
 *    Checked via `existsSync` rather than assumed, since `baseDir` is also
 *    `import.meta.dir` in the dev/test case below, where no such file exists.
 * 2. **Workspace-package resolution** (dev-checkout-correct): the package
 *    manager's view, `Bun.resolveSync('@agent-console/embedded-agent/package.json',
 *    baseDir)` then join `src/main.ts`. `package.json` is the reliable
 *    subpath (Bun resolves it even without an `exports` map, unlike
 *    arbitrary `src/*` subpaths). This is what a dev workspace checkout
 *    (`bun install` wires the workspace edge) and CI both exercise.
 * 3. **Source-tree-relative fallback**: used only when neither of the above
 *    apply (e.g. local pre-`bun install` state).
 *
 * `baseDir` defaults to `import.meta.dir` but is overridable as a test seam
 * so unit tests can point it at a fixture directory without touching the
 * real dev checkout or a real dist build.
 *
 * Extracted as a standalone exported function (rather than kept as a private
 * static method on {@link EmbeddedAgentWorkerService}) so the real-machine
 * smoke test can call it independently of constructing the service, and
 * compare its result against the entry path the service will use by default.
 */
export function resolveEmbeddedAgentEntryPath(
  baseDir: string = import.meta.dir
): EmbeddedAgentEntryResolution {
  const bundlePath = path.join(baseDir, 'embedded-agent.js');
  if (existsSync(bundlePath)) {
    return { path: bundlePath, source: 'bundle' };
  }
  try {
    const pkgJson = Bun.resolveSync('@agent-console/embedded-agent/package.json', baseDir);
    return { path: path.join(path.dirname(pkgJson), 'src/main.ts'), source: 'package' };
  } catch {
    return {
      path: path.resolve(baseDir, '../../../embedded-agent/src/main.ts'),
      source: 'fallback',
    };
  }
}

/**
 * Resolves the entry path {@link EmbeddedAgentWorkerService}'s constructor
 * should use, applying the same "explicit override wins outright" precedence
 * `EMBEDDED_AGENT_BUN_PATH` uses for the bun binary: an explicit deps-level
 * test seam (`depsEntryPath`) wins unconditionally; failing that, a
 * configured `EMBEDDED_AGENT_ENTRY_PATH` (when set) is used VERBATIM,
 * WITHOUT ever calling `resolveFn` -- reachability at the deployment target
 * is the deploy script's concern, not this function's. Only when neither is
 * set does the 3-tier resolver run.
 *
 * Extracted as a standalone, dependency-injected function (rather than
 * reading `serverConfig` directly inline in the constructor) so this
 * precedence is unit-testable without the module-load-time
 * env-var-vs-import-order hazard documented in
 * `scripts/smoke/check-embedded-agent-elevation.ts`'s header comment for a
 * sibling case (serverConfig fields are computed once, at import time).
 */
export function resolveConstructorEntryPath(
  depsEntryPath: string | undefined,
  configuredEntryPath: string | undefined,
  resolveFn: (baseDir?: string) => EmbeddedAgentEntryResolution = resolveEmbeddedAgentEntryPath,
): string {
  return depsEntryPath ?? configuredEntryPath ?? resolveFn().path;
}

/** Protocol-violation guard: a single NDJSON line larger than this is a crash. */
const MAX_LINE_BYTES = 1024 * 1024;
/** Consecutive parse failures tolerated before the loop is treated as corrupt. */
const MAX_CONSECUTIVE_PARSE_FAILURES = 5;
/** Default per-user-turn tool iteration cap when the definition omits it. */
const DEFAULT_MAX_TOOL_ITERATIONS = 25;
/** Grace after `shutdown` before escalating to SIGTERM. */
const DEFAULT_SHUTDOWN_GRACE_MS = 3000;
/** Grace after SIGTERM before escalating to SIGKILL. */
const DEFAULT_SIGTERM_TIMEOUT_MS = 5000;
/**
 * The gate on `handleLoopLine`: a parseable line whose `type` is NOT in this
 * set is treated as a forward-compat version-skew event (skip + log, no
 * strike), distinct from a recognized type that then fails its own schema
 * shape, which is genuine corruption and counts toward the strike counter.
 *
 * DERIVED, at module load, from `EmbeddedAgentEventSchema`'s union options --
 * the union the SUBPROCESS writes on stdout, which is the only thing this gate
 * ever reads. It therefore cannot drift from the shared contract: there is no
 * second list to fall behind. `EmbeddedAgentServerEvent` is a different union,
 * written server-side, and never travels through here, so nothing is held out
 * either. (`context-handoff` is an ordinary member: no engine emits it any
 * more, and persisted streams written before the compaction swap still carry
 * it, which is why the shared union kept it.)
 *
 * A hand-written list stood here before, under a prose note claiming it was
 * kept aligned with the shared union. It was not, for four commits:
 * `model-params-applied` reached the shared union and both engines without
 * reaching this list, so every occurrence was dropped before schema-parse and
 * before persistence. The drop is silent by design -- that is the
 * forward-compat arm working as specified -- so no log, no strike, and no test
 * could surface it.
 *
 * `.options`, `.entries` and `.literal` are all public valibot API; the map
 * below needs no cast and reaches into no internals.
 *
 * @internal Exported so the sibling test can pin the derivation against
 * vacuity -- an empty or wrong-union result would make this gate drop
 * everything, which is the failure mode that replaces drift once drift is
 * impossible. Not part of the service's API.
 */
export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(
  EmbeddedAgentEventSchema.options.map((option) => option.entries.type.literal),
);
/**
 * The types of the server-only events (see `EmbeddedAgentServerOnlyEventSchema`).
 * Derived from its own union, for the same no-drift reason as
 * {@link KNOWN_EVENT_TYPES}; `handleLoopLine` routes these before that gate.
 */
const SERVER_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set(
  EmbeddedAgentServerOnlyEventSchema.options.map((option) => option.entries.type.literal),
);
/** Message of the log line that records which credential an incarnation runs with. */
const CREDENTIAL_SOURCE_LOG_MESSAGE = 'Embedded-agent credential source';
/** Cap on the per-chunk stderr text forwarded to the debug logger. */
const STDERR_LOG_CAP = 2048;
/** Message of the log line that records which Claude Code an incarnation found. */
const CLAUDE_CODE_VERSION_LOG_MESSAGE = 'Embedded-agent Claude Code version';
/**
 * Cap on the unfinished stderr line held while looking for the version line.
 * Longer than any version line, so a line cut to it cannot match.
 */
const VERSION_LINE_BUFFER_CAP = 128;
/**
 * Cap on the retained stderr TAIL attached to an unexpected `exited` row, in
 * UTF-16 code units (String.prototype.slice's unit) -- NOT bytes, and NOT an
 * overall wire-size bound. An unescaped UTF-8 encoding of a non-ASCII code
 * unit can take up to 3 bytes, but that "up to 3x" figure describes ONLY raw
 * UTF-8 expansion -- it is not the JSON-safe bound. JSON.stringify escapes
 * control code units and lone surrogates as six-ASCII-byte `\uXXXX`
 * sequences, which can inflate the serialized size well past 3x; there is no
 * fixed multiplier for the actual wire size once JSON escaping is applied.
 * Distinct from STDERR_LOG_CAP above: that one bounds each per-chunk debug
 * log line; this one bounds the cumulative tail kept for the whole
 * incarnation's lifetime, trimmed from the front as new chunks arrive.
 *
 * A trim landing inside a surrogate pair yields a lone surrogate in the
 * retained string. This is an accepted consequence, not a bug: the cap is a
 * bound, not a byte-accurate contract. JSON.stringify escapes a lone
 * surrogate (`\uXXXX`) rather than throwing, and the schema accepts the
 * resulting string, so this cannot break the persisted row.
 */
const STDERR_TAIL_CAP = 2048;
/**
 * R3, mid-turn notification queue: cap on `Runtime.pendingNotifications`
 * per worker. The queue holds only notices that have no stored row in the
 * notification outbox. A notification that arrives while the queue is already at
 * this size drops the OLDEST entry (FIFO) to make room for the new one,
 * logging a warning naming the dropped entry's kind -- bounds memory for a
 * pathological producer (e.g. a short-interval timer whose target worker
 * never goes idle) without silently blocking new notifications.
 */
const MAX_PENDING_NOTIFICATIONS = 32;

/**
 * The `claude-sdk` engine's `EmbeddedAgentCommand` arm types its `provider.effort`
 * field as the SDK's own `EffortLevel` union, but `resolveEffectiveModelParams`
 * (`embedded-agent-model-params.ts`) is engine-agnostic and returns a bare
 * `string | null` for `reasoningEffort`. This type-narrows a resolved value at
 * the `runActivation` composition site, DEFENSIVELY -- not a second validation
 * layer. The LOUD reject on an invalid value happens upstream, at
 * creation-time validation (`WorkerLifecycleManager.createWorker`, #1554 Wave
 * 2b), against the same `EFFORT_LEVELS` domain declared in
 * `EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES['claude-sdk'].reasoningEffort`.
 * By the time a worker-level override reaches here it has already passed
 * that check; this guard only lets `tsc` see the narrowing rather than
 * forcing an `as EffortLevel` cast on a value the compiler cannot otherwise
 * relate to the SDK's closed union.
 */
function isEffortLevel(value: string): value is (typeof EFFORT_LEVELS)[number] {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * Marks the small, enumerable set of `runActivation` failure reasons whose
 * `message` is safe to forward to the client verbatim (session/worker/
 * definition lookup failures, missing `createdBy`, and provider-key-store
 * failures, whose {@link ProviderKeyStoreError} `kind` is mapped to a fixed
 * UI template in step 2 below). Every other failure in `runActivation`
 * (spawn username resolution, process spawn, output reset, persistence)
 * throws a plain `Error` and must NOT be wrapped in this class -- callers
 * use `instanceof` to decide whether `err.message` is client-safe or must be
 * replaced with a generic fallback.
 */
export class EmbeddedAgentActivationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EmbeddedAgentActivationError';
  }
}

/**
 * Client-visible fallback for an embedded-agent activation failure whose
 * message is NOT from the {@link EmbeddedAgentActivationError} allowlist
 * (e.g. spawn username resolution, process spawn, filesystem, DB errors).
 * Those errors can carry unbounded/unstructured content, so their real
 * message stays server-side-only (see each call site's `logger.warn`
 * alongside this constant's use) and only this fixed string reaches the
 * client. Single shared export consumed by every classification site
 * (`websocket/routes.ts`, `mcp/mcp-server.ts`, `routes/workers.ts`) so the
 * wording cannot drift between copies.
 */
export const GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE =
  'Embedded-agent activation failed. Contact an administrator if this persists.';

/**
 * Marker error wrapping a {@link SendUserMessageResult}'s `{ ok: false }`
 * case. Thrown by `SessionManager.sendMessage`'s embedded-agent branch so
 * REST/MCP callers can distinguish "safe, curated delivery-result message,
 * forward verbatim" (this class) from "unclassified activation error, needs
 * generic fallback" (a plain `Error`, e.g. from
 * `EmbeddedAgentWorkerService.activate` failing for a non-
 * `EmbeddedAgentActivationError` reason) -- both would otherwise be
 * indistinguishable plain `Error` instances at the caller.
 */
export class EmbeddedMessageDeliveryError extends Error {
  constructor(
    message: string,
    public readonly code: 'TURN_IN_PROGRESS' | 'NOT_ACTIVATED' | 'WRITE_FAILED' | 'STOPPING',
  ) {
    super(message);
    this.name = 'EmbeddedMessageDeliveryError';
  }
}

/**
 * Result of {@link EmbeddedAgentWorkerService.sendUserMessage} /
 * {@link EmbeddedAgentWorkerService.sendSystemNotification}. `code` is the
 * machine-checkable discriminant callers should switch on; `error` is the
 * human-readable string for logging only (its exact wording is NOT a
 * contract -- callers must not string-match it).
 *
 * The `{ ok: true; queued: true }` member (R3, mid-turn notification queue)
 * is a distinct case from `{ ok: true; id: string }` because a queued
 * notification has not been delivered as a turn yet -- there is no `id` to
 * report. Only `sendSystemNotification` can produce it; `sendUserMessage`
 * (human messages) never sets `queueOnBusy`, so it can only ever resolve to
 * the `id` member or a failure, exactly as before this type widened. This is
 * a TYPE-ONLY change -- `SendUserMessageResult` is a server-internal return
 * type, never serialized over the wire (it is not imported by
 * packages/shared or any schema file).
 */
export type SendUserMessageResult =
  /** `taken`: only for a stored notice; see {@link Runtime.untakenNotice}. */
  | { ok: true; id: string; taken?: Promise<WrittenNoticeOutcome> }
  | { ok: true; queued: true }
  | { ok: false; code: 'NOT_ACTIVATED' | 'TURN_IN_PROGRESS' | 'WRITE_FAILED' | 'STOPPING'; error: string };

/**
 * {@link EmbeddedAgentWorkerService.applyMcpServerPermissions}'s return
 * shape -- distinguishes the two `ok: true` cases (`live: false` = no
 * running subprocess to tell, a legitimate no-op since the durable row
 * already carries the decision and a dormant worker reads it at its next
 * activation; `live: true` = the command reached the running subprocess)
 * from the case that must NOT be conflated with either: a live subprocess
 * existed but writing to its stdin threw, so the SDK session still has the
 * OLD allowed set even though the durable row and in-memory
 * `worker.mcpServers` already reflect the NEW decision (see
 * `applyMcpServerPermissions`'s own doc comment). `applyModelParams` still
 * returns a plain `boolean` with this same two-cause conflation on its
 * `false` branch -- a pre-existing, out-of-scope-for-this-fix gap noted here
 * rather than fixed alongside it.
 */
export type ApplyMcpServerPermissionsResult = { ok: true; live: boolean } | { ok: false; error: string };

export interface EmbeddedAgentWorkerServiceDeps {
  getSession: (sessionId: string) => InternalSession | undefined;
  /**
   * True while the session is being paused. `activate` refuses (rejects with
   * `SessionPausingError`) so no path -- WebSocket open, restart, notification
   * delivery -- can revive a subprocess the pause just tore down, and a managed
   * exit hands its queued notifications to the deferred store. REQUIRED: an
   * omitted check would silently keep them in memory instead.
   */
  isSessionPausing: (sessionId: string) => boolean;
  /**
   * Called when an incarnation reports `ready` (it can take a user turn). REQUIRED: the notification
   * outbox uses it to deliver what waited for the worker to start.
   */
  onWorkerReady: (sessionId: string, workerId: string) => void;
  /**
   * Called when a turn ended and the worker is still free and not being stopped. REQUIRED: the notification
   * outbox uses it to deliver a notice this worker refused while busy. Not awaited: it is called from the
   * stdout reader.
   */
  onWorkerIdle: (sessionId: string, workerId: string) => void;
  /**
   * True while the session is being deleted. `activate` refuses (rejects with
   * `SessionDeletingError`) so a socket accepted during the deletion's awaited
   * cleanup cannot spawn a subprocess after the kill loop ran. Optional:
   * callers that never delete sessions omit it.
   */
  isSessionDeleting?: (sessionId: string) => boolean;
  /** The deletion mark of single workers (`WorkerManager`): a start of a deleted worker gives way. */
  deletionMark: Pick<WorkerManager, 'isWorkerDeleted' | 'isWorkerDeletionFinished'>;
  persistSession: (session: InternalSession) => Promise<void>;
  /**
   * Broadcasts the app-wide `session-updated` event whenever this service
   * mutates a public worker field (mcp server status, activated) and
   * persists it. REQUIRED, not optional -- an optional callback here is
   * exactly the silent no-op that let public worker state changes reach
   * disk without ever reaching a connected client. This service never
   * learns the public session shape; composition (`toPublicSession`) stays
   * in the caller (session-manager.ts).
   */
  onSessionUpdated: (session: InternalSession) => void;
  getPathResolver: (session: InternalSession) => SessionDataPathResolver;
  getEmbeddedAgent: (id: string) => EmbeddedAgentDefinition | undefined;
  /**
   * Window-declaration drift feed (docs/design/embedded-agent-worker.md,
   * "Window-declaration drift on the definition"): receives a window reading
   * observed by a worker whose effective window IS the definition's own
   * declaration. REQUIRED, not optional -- an optional feed here is exactly a
   * silent no-op that leaves the register empty with nothing failing.
   */
  recordWindowObservation: (definitionId: string, observation: WindowObservation) => void;
  resolveSpawnUsername: (createdBy?: string) => Promise<string>;
  /**
   * Runtime (non-identity) env for the loop subprocess. Optional: defaults to
   * `buildAgentConsoleRuntimeEnv` (the resolved outbound TLS CA file path).
   * Tests inject it to pin the injection independent of the host's CA files.
   */
  buildRuntimeEnv?: () => Record<string, string>;
  mcpTokenRegistry: Pick<McpTokenRegistry, 'mint' | 'revoke' | 'revokeByWorker'>;
  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5's
   * "the approval record"): read at activation to compose a `claude-sdk`
   * session's `allowedProjectMcpServers`. `openai-api` never reads this (no
   * MCP-discovery concept). Scope-agnostic -- both worktree
   * (repository-keyed) and quick (path-keyed) sessions read through
   * `resolveMcpPermissionScope`.
   */
  mcpServerPermissionRepository: Pick<McpServerPermissionRepository, 'listByScope'>;
  workerOutputFileManager: Pick<
    WorkerOutputFileManager,
    'resetWorkerOutput'
    | 'deleteWorkerOutput'
    | 'bufferOutput'
    | 'readHistoryWithOffset'
    | 'readHistoryForRestore'
    | 'hasEverBeenActivated'
    | 'appendRestoreFailureMarker'
    | 'forceFlush'
  >;
  /** MCP Streamable-HTTP base URL delivered to the loop in the init message. */
  getMcpBaseUrl: () => string;
  /** Test seam for the provider-key loader. */
  loadProviderKeyFn?: typeof loadProviderKey;
  /** Test seam for the elevated spawn helper. */
  spawnAsUserFn?: SpawnAsUserFn;
  /**
   * Memory layer (epic #1636 Phase 2): resolves, creates, and verifies the
   * worker's server-owned memory directory before every spawn (fresh
   * activation, restart, eviction revival) and returns its path, which is
   * put on `init.context.memoryDir` AND passed to the restore branch's own
   * `loadInstructions` call. Defaults to `prepareMemoryDir` (lib/memory-dir.ts).
   * The ONLY test/polarity seam for the layer: 3b's `--expect-no-memory`
   * smoke wraps it to return `undefined`, which removes the layer at all
   * three loader call sites at once (`init.context` carries no `memoryDir`,
   * the loader renders no layer). The production server never returns
   * `undefined` here -- there is no per-definition memory toggle.
   */
  ensureMemoryDirFn?: EnsureMemoryDirFn;
  /** Absolute path to the embedded-agent subprocess entry (resolved from the server install root). */
  entryPath?: string;
  /** Test seam for the configured bun binary path (defaults to serverConfig.EMBEDDED_AGENT_BUN_PATH). */
  embeddedAgentBunPath?: string;
  getGlobalActivityCallback: () => ((sessionId: string, workerId: string, state: AgentActivityState) => void) | undefined;
  getGlobalWorkerExitCallback: () => ((sessionId: string, workerId: string, exitCode: number, reason: ExitReason) => void) | undefined;
  shutdownGraceMs?: number;
  sigtermTimeoutMs?: number;
  /** Test seam for the idle-eviction threshold (defaults to `serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS`). */
  idleEvictionMs?: number;
  /**
   * The per-user claude.ai connectors toggle: resolves the session owner's
   * `disableClaudeAiConnectors` preference from their `users` row, read
   * fresh at every `claude-sdk` activation. `userId` is `session.createdBy`
   * (the same id used to mint the MCP caller identity), NEVER a value read
   * from `AuthUser`/the JWT -- the cached `SingleUserMode` user is built
   * once at boot and goes stale after a PATCH to
   * `/api/auth/me/preferences`. `openai-api` never calls this (no claude.ai
   * connectors concept for that engine).
   */
  resolveDisableClaudeAiConnectors: (userId: string) => Promise<boolean>;
  /**
   * Test seam for the sandbox-policy resolver. Defaults
   * to the real `resolveEmbeddedAgentSandboxConfig`. Its own thrown error
   * is caught at the call site in `runActivation` and cached as
   * `{status: 'unresolved', reason}` -- never allowed to fail activation.
   */
  resolveSandboxConfigFn?: typeof resolveEmbeddedAgentSandboxConfig;
  /** Records the findings of the activation's own settings read as TODO items. */
  sandboxSettingsCheck?: Pick<SandboxSettingsCheck, 'reportInspection'>;
  /**
   * Layer 2 PR E (#2365): test seam for the ASRT CLI path resolver, used
   * ONLY to compose the `openai-api` arm's `ASRT_CLI_PATH`/`ASRT_BUN_PATH`
   * spawn-env pair (see `activate`'s `asrtEnv` composition). Defaults to
   * the real `resolveAsrtCliPath` (`lib/server-config.ts`). Its own thrown
   * error is caught at the call site and logged -- never allowed to fail
   * activation; the `claude-sdk` arm never calls this at all (it has no
   * use for either env var, per the Orchestrator's directive).
   */
  resolveAsrtCliPathFn?: typeof resolveAsrtCliPath;
  /**
   * Interrupted-turn parent notification (notifying a delegating parent session that a child worker's turn was interrupted):
   * delivers a structured PTY-notification-shaped params object to ANY
   * worker kind via SessionManager's single delivery seam
   * (SessionManager.deliverWorkerNotification). Used to tell a delegating
   * parent session that a child embedded-agent worker's turn was
   * interrupted and will not complete. REQUIRED, not optional -- an
   * optional callback here is exactly the silent no-op that would let an
   * interrupted turn go unreported to its parent (same rationale as
   * `onSessionUpdated` above).
   */
  deliverWorkerNotification: (
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Store a notification still queued for a worker whose session is pausing,
   * for the resume digest. Never delivers live, and applies the pause
   * disposition the same way a notification arriving during the pause does.
   * Resolves true only when storing failed, so the service keeps the entry; a
   * notification the disposition drops resolves false.
   * REQUIRED for the same reason as {@link deliverWorkerNotification}: an
   * omitted hand-over silently loses the queue.
   */
  storeNotificationForPausingSession: (
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: QueuedNotificationOptions & { queuedAt: string },
  ) => Promise<boolean>;
}

/** What travels with a queued notification besides its params. */
export interface QueuedNotificationOptions {
  replyToSessionId?: string;
  sourceId?: string;
}

interface QueuedNotification {
  params: PtyNotificationParams;
  opts: QueuedNotificationOptions;
  /** ISO 8601 time the entry was queued; a stored entry keeps it. */
  queuedAt: string;
}

interface HeldNotifications {
  sessionId: string;
  entries: QueuedNotification[];
}

/**
 * Transcript Restore, R1 (the local half of #1273): the id of the turn the
 * previous incarnation left unanswered, plus whether the server ever
 * observed an `exited` row for it, or null when nothing was interrupted.
 *
 * The rule, whose single writer is
 * docs/design/embedded-agent-sdk-engine.md Appendix A.3: a `user-message`
 * with neither a `state: 'idle'` nor a `turn-error` after it was interrupted.
 * Only the LAST `user-message` can be unanswered -- an earlier one is closed
 * by the fact that a later turn started at all -- so this walks the stream
 * once and reports on that one.
 *
 * Two membership decisions carry the rule, and neither is incidental:
 *
 * - **`exited` is NOT terminal.** The server appends it on every exit it
 *   observes, so counting it would leave this firing only when the server
 *   itself died without appending -- never for a worker death the server DID
 *   observe, which is the common case and the one a deliberate eviction
 *   (#1412) creates by design.
 * - **`turn-error` IS terminal**, and not merely as a synonym for `idle`.
 *   Both engines follow it with an `idle`, but when a `Compact` was booked
 *   during the turn they hold that `idle` back until the compaction has run.
 *   A death inside that window is a completed-then-erroring turn, not an
 *   interrupted one.
 *
 * `exitObserved` is a SEPARATE tracking pass over the same walk: whether an
 * `exited` row appears AFTER the currently-pending user-message (and before
 * any terminal event resets it). It does not affect `pendingTurnId` at all
 * (per the bullet above, `exited` stays non-terminal) -- it exists only so
 * the caller (the activation restore branch) can tell "the server watched
 * this incarnation die" from "the server itself never came back to observe
 * anything" when deciding whether a parent-notification for the interrupted
 * turn is still owed (Site 1, `handleExit`, already sent one in the former
 * case).
 *
 * Vacuous cases report null, deliberately: an empty stream and a stream whose
 * last `user-message` is already closed both mean "nothing was interrupted",
 * and the first of those is only reachable at all because "no terminal event
 * after the last user-message" reads as true when there is no last
 * user-message.
 *
 * Parses defensively: this runs against a persisted file that a
 * previous incarnation may have been killed midway through writing, so a
 * malformed trailing line is skipped rather than thrown on. A detector that
 * threw here would take activation down over a cosmetic marker.
 */
export function findInterruptedTurn(streamText: string): { turnId: string; exitObserved: boolean } | null {
  let pendingTurnId: string | null = null;
  let exitObservedForPending = false;
  for (const line of streamText.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const type = (parsed as { type?: unknown }).type;
    if (type === 'user-message') {
      const id = (parsed as { id?: unknown }).id;
      pendingTurnId = typeof id === 'string' && id !== '' ? id : null;
      exitObservedForPending = false;
      continue;
    }
    if (type === 'turn-error') {
      pendingTurnId = null;
      continue;
    }
    if (type === 'state' && (parsed as { state?: unknown }).state === 'idle') {
      pendingTurnId = null;
      continue;
    }
    if (type === 'exited' && pendingTurnId !== null) {
      exitObservedForPending = true;
    }
  }
  return pendingTurnId !== null ? { turnId: pendingTurnId, exitObserved: exitObservedForPending } : null;
}

/** Thin wrapper over {@link findInterruptedTurn}: the turn id alone, unchanged behavior/signature from before {@link findInterruptedTurn} existed. */
export function findInterruptedTurnId(streamText: string): string | null {
  return findInterruptedTurn(streamText)?.turnId ?? null;
}

/**
 * Whether a `fatal` from this engine can leave the harness process resident.
 *
 * This is the discriminator for the #1414 wedge, and it is engine-specific
 * because the wedge is:
 *
 * - `claude-sdk` -- `SdkEngine.handleFatal` marks the engine dead, disposes
 *   the query and settles the pending turn INSIDE the harness. The harness
 *   itself keeps serving stdin, so no exit ever reaches the exit observer.
 *   That is the dead-but-unobserved state #1414 is about, and the only state
 *   the fatal routing exists to collect.
 * - `openai-api` -- has no in-harness fatal at all. Both of its `fatal` sites
 *   are construction failures in `main.ts` (MCP connect, engine construction)
 *   which `return null` and take the harness down with `exit(1)`, so the exit
 *   observer already collects them and the worker correctly stays `exited`.
 *   Routing those would turn "activation failed, stay exited" into a respawn,
 *   which is a behaviour change this engine must not get.
 *
 * A future engine opts in by name here rather than inheriting the routing,
 * because "my harness outlives my engine" is a property of the engine's own
 * failure handling and cannot be inferred from the event.
 */
export function fatalLeavesHarnessAlive(engine: EmbeddedAgentDefinition['engine']): boolean {
  return engine === 'claude-sdk';
}

/**
 * Idle eviction applies to an engine once its restore path has shipped and
 * is exercised by a registered smoke -- a property, not an enumerated
 * instance list, so a future third engine is judged by the property it
 * satisfies rather than added to a list by hand. `claude-sdk` (R1) and
 * `openai-api` (R2, #1201/#1205) both satisfy it as of #1502.
 */
export function isEvictableEngine(engine: EmbeddedAgentDefinition['engine']): boolean {
  return engine === 'claude-sdk' || engine === 'openai-api';
}

/**
 * Slash commands, `console`-handled arm (#1572): SINGLE WRITER of the
 * mapping from a `console`-handled slash-command name (see
 * `EMBEDDED_AGENT_SLASH_COMMANDS` in `@agent-console/shared`) to the factory
 * that builds the wire command sent to the subprocess in its place.
 *
 * Every `console`-handled entry across the WHOLE table must have a handler
 * here, for every engine -- mechanically pinned by
 * `__tests__/embedded-agent-worker-service.test.ts`: this map's keys must
 * exactly equal the flattened set of `console`-handled command names, so
 * adding a table entry with no handler (or a handler with no table entry)
 * fails that test.
 *
 * @internal Exported for testing (the mechanical containment pin above).
 */
export const CONSOLE_SLASH_COMMAND_HANDLERS: Record<string, () => EmbeddedAgentCommand> = {
  '/compact': () => ({ v: 1, type: 'compact' }),
};

/**
 * Slash commands (#1572): resolves a `console`-handled command override for
 * the given engine/text, or `null` when `text` does not match one --
 * TABLE-DRIVEN against `EMBEDDED_AGENT_SLASH_COMMANDS`, deliberately never
 * hardcoded to a literal command name, so the mechanical containment test
 * on {@link CONSOLE_SLASH_COMMAND_HANDLERS} stays meaningful. Exported for
 * that same test; not otherwise part of this service's public surface.
 *
 * Matching itself delegates to the shared `matchSlashCommand` (first
 * whitespace-delimited token of the trimmed text, per that table's "no
 * argument grammar" contract -- Architect ruling, #1584) rather than
 * re-implementing it here, so this stays in lockstep with the client's own
 * gate in `MessagePanel.tsx` -- see `embedded-agent-slash-commands.ts`'s
 * SINGLE WRITER doc comment.
 */
export function resolveConsoleSlashCommandOverride(
  engine: EmbeddedAgentDefinition['engine'],
  text: string,
): EmbeddedAgentCommand | null {
  const matched = matchSlashCommand(engine, text);
  if (!matched || matched.handledBy !== 'console') return null;
  const handler = CONSOLE_SLASH_COMMAND_HANDLERS[matched.name];
  return handler ? handler() : null;
}

/** Immutable references shared by the readers, the exit observer, and the command writers. */
interface StreamContext {
  sessionId: string;
  workerId: string;
  worker: InternalEmbeddedAgentWorker;
  resolver: SessionDataPathResolver;
}

/** The identifying fields of the `Embedded-agent credential source` log line. */
interface CredentialLogSubject {
  sessionId: string;
  workerId: string;
  engine: EmbeddedAgentEngine;
  /** The OS user the subprocess was spawned as. */
  osUser: string;
  /** The session's `createdBy`. */
  sessionOwner: string;
}

/** Per-worker runtime state kept OFF the worker object (subprocess-lifecycle-scoped). */
interface Runtime {
  ctx: StreamContext;
  /** True from user-message admission until the loop reports `state: idle` after `ready` (or exit). */
  turnActive: boolean;
  /**
   * The id of the turn currently admitted (the same `id` the pending
   * `user-message` carries), or null when no turn is in flight. Set
   * alongside `turnActive = true` in `deliverUserTurn`'s synchronous
   * admission section, cleared alongside every `turnActive = false` site
   * (the `state: 'idle'` arm of `handleLoopLine`, the write-failure catch in
   * `deliverUserTurn`, and `handleExit`). Used by the interrupted-turn
   * parent notification (Site 1 in `handleExit`) to know WHICH turn was cut
   * off by a mid-turn exit.
   */
  activeTurnId: string | null;
  /** Set by deactivate() so the exit observer can classify a managed shutdown. */
  shutdownRequested: boolean;
  consecutiveParseFailures: number;
  /** Resolves when both stdout and stderr readers have fully drained. */
  streamsDone: Promise<void>;
  /** Resolves after the exit observer finished all cleanup (append/revoke/persist/fire). */
  exitSettled: Promise<void>;
  /**
   * Set SYNCHRONOUSLY as the first statement of `subprocess.exited`'s
   * `.then` callback -- before `await runtime.streamsDone`, i.e. before the
   * readers necessarily see it. Read by `readStdout`'s and `readStderr`'s
   * outer catch to decide whether an unexpected stream error is worth a WARN
   * (the incarnation still looks alive from `exitObserved`'s reckoning) or
   * only the ordinary DEBUG close (the subprocess has already exited). A
   * best-effort ordering signal, not a guarantee -- see the outer catches'
   * own comments for the one known race.
   */
  exitObserved: boolean;
  /** Transcript Restore (#1123 success / #1449 failure): this incarnation's restore result, retained for bootstrap re-delivery to every new connection for the incarnation's lifetime. null means ONLY "there is nothing to say" (first-ever activation, or no activation yet) -- a restore FAILURE is a non-null `{failed: true, ...}` record, not null (#1449). `completed` starts false on the success member (restore succeeded but the new incarnation hasn't reported `ready` yet) and flips true once the loop's `ready` event fires (#1205) -- this is what lets the client distinguish "still restoring" from "restore delivered, incarnation ready" across an epoch-stable restore; the failure member has no `completed` field. `sdkResumed` (R1) is set only for `claude-sdk` workers -- see {@link RestoreInfo}. */
  restoreInfo: RestoreInfo | null;
  /**
   * Transcript Restore, R1: the `sdkSessionId` this incarnation was asked to
   * resume, or null when it was told to start fresh. Kept per-incarnation
   * rather than read back off the worker, because the worker's own
   * `sdkSessionId` is overwritten by the NEW session's id as soon as the
   * subprocess reports one -- so by the time an answer arrives, the worker no
   * longer remembers what was asked for.
   */
  requestedResumeId: string | null;
  /** R1: a `sdk-resume-failed` recovery is already in flight; do not start a second. */
  resumeRecoveryStarted: boolean;
  /**
   * #1414: whether this incarnation's engine can die while its harness stays
   * alive, i.e. whether a `fatal` from it must be routed into a replacement.
   * Resolved once at activation from the definition rather than re-read at
   * the fatal, so a definition edited mid-incarnation cannot change how the
   * incarnation already running is torn down.
   */
  fatalRoutedToReplacement: boolean;
  /**
   * #1414: a fatal-driven replacement has already been started for THIS
   * incarnation; do not start a second. The engine reports its death from
   * more than one place (the transport throw, then again from `runTurn` for
   * every later message), and each report would otherwise deactivate the
   * replacement the previous one just started.
   */
  fatalReplacementStarted: boolean;
  /**
   * Idle eviction: the countdown may only be armed once this incarnation has
   * reported `ready` AND its initial-prompt obligation has been discharged.
   *
   * The ordering is load-bearing, not cosmetic -- see the `ready` branch of
   * {@link EmbeddedAgentWorkerService.handleLoopLine} for the deadlock it
   * removes. {@link EmbeddedAgentWorkerService.touchIdle}'s `!ready` guard is
   * what makes the ordering hold no matter which event the engine emits
   * first.
   */
  ready: boolean;
  /**
   * Idle eviction commit point: set SYNCHRONOUSLY, in the same synchronous
   * section that re-reads `turnActive`, immediately before the deactivation
   * that drops this incarnation.
   *
   * Splitting the `turnActive` read from this write -- by awaiting anything
   * between them -- would open a third race in the same shape as the one the
   * commit-point re-check exists to close.
   */
  evicting: boolean;
  /** Idle eviction applies to this incarnation's engine -- see {@link isEvictableEngine}. */
  evictable: boolean;
  /** Who and what the credential-source log line names for this incarnation. */
  credentialLogSubject: CredentialLogSubject;
  /** The `claude-sdk` subprocess has already reported its credential source. */
  credentialSourceLogged: boolean;
  /**
   * R3, mid-turn notification queue: system notifications with no stored row
   * in the notification outbox (a kind that is not kept, or a single-attempt
   * delivery) that arrived while `turnActive` was true or the process took no
   * more input (see {@link takesNoInput}), in FIFO arrival order. Delivered ONE per
   * `state: idle` event, as an ordinary system-notification turn -- never
   * merged into the turn that was active when they arrived. Capped at
   * {@link MAX_PENDING_NOTIFICATIONS}; overflow drops the oldest entry.
   * Emptied on exit -- see
   * {@link EmbeddedAgentWorkerService.handleExit}. Human `sendUserMessage`
   * never enqueues here: a busy worker still rejects a human message with
   * `TURN_IN_PROGRESS`, unchanged from before this queue existed.
   */
  pendingNotifications: QueuedNotification[];
  /**
   * True while this incarnation's inherited notifications are still in
   * `heldNotifications`. While true, the queue is not flushed on `idle` and a
   * new notification queues behind the inherited ones.
   */
  holdsInheritedQueue: boolean;
  /**
   * The stored notice written to the process and not yet seen taken into a turn, or null. Its id is the
   * written message's. Resolved through {@link settleUntakenNotice} only: `taken` by the first event of
   * that turn or by an `idle` after `ready`, neither of which counts once a stop was requested; else
   * by the process's exit, as `exited` also when the stop was the engine's own fatal.
   */
  untakenNotice: { id: string; resolve: (outcome: WrittenNoticeOutcome) => void } | null;
  /** `ready` was reported and the initial-prompt delivery has been tried. */
  readyHandled: boolean;
  /** `activate` can no longer roll this process back. */
  activationCompleted: boolean;
  /**
   * Last STDERR_TAIL_CAP characters (UTF-16 code units, not bytes and not an
   * overall wire-size bound -- JSON-escaping can inflate the serialized size
   * past a simple UTF-8 multiplier) of this incarnation's stderr, trimmed
   * from the front. Attached to the `exited` row only when the exit is
   * `'unexpected'` and this is non-empty.
   */
  stderrTail: string;
  /**
   * epic #1636 Phase 5 PR-3a: the (name -> {hash, decision})
   * snapshot from the FIRST `mcp-servers-discovered` event of this
   * incarnation (always form (a), `main.ts`'s activation-time discovery --
   * sound by construction since `main.ts` emits it before `createSdkEngine`
   * even constructs the engine). Discovery is the SOLE authority for
   * PROJECT-scope rows' `hash`/`decision`; the SDK's own later reports
   * (`system:init` / a live `setMcpServers` read) never carry a `pending` or
   * denied server -- see `emitMcpServersDiscovered`'s own doc comment
   * (`hash`/`decision` are deliberately left unset on every entry it
   * reports) -- so they cannot be trusted to re-derive this. `null` until
   * the first discovered event of the incarnation lands; reset to `null` at
   * activation start (a fresh `Runtime` per incarnation) and at the Q14
   * rollback, mirroring `worker.mcpServers`'s own reset there.
   */
  projectDiscovery: Map<string, { hash: string; decision: 'allowed' | 'pending' | 'rejected-reserved' | 'invalid' }> | null;
  /**
   * This incarnation's resolved Embedded Agent sandbox policy, read once
   * at activation (see `resolveSandboxConfigFn`'s call site in
   * `runActivation`) and cached for the incarnation's lifetime -- a
   * settings file edited mid-incarnation takes effect only on the WORKER'S
   * NEXT activation, never retroactively. `'unresolved'` (not null) when
   * the resolver throws; the resolver's own failure never fails activation
   * itself. Not yet acted on anywhere -- see
   * `CallerCommandContext.sandboxConfig`'s doc comment.
   */
  sandboxConfig: EmbeddedAgentSandboxResolution;
}

/**
 * A stop was requested for this incarnation's process, or its exit was
 * observed. Nothing more is written to it.
 */
function takesNoInput(runtime: Runtime): boolean {
  return runtime.shutdownRequested || runtime.exitObserved;
}

/** Answer what became of the written notice. Once per notice; a later call finds none. */
function settleUntakenNotice(runtime: Runtime, outcome: WrittenNoticeOutcome): void {
  const notice = runtime.untakenNotice;
  if (!notice) return;
  runtime.untakenNotice = null;
  notice.resolve(outcome);
}

// `RestoreInfo` moved to worker-types.ts (#1449 CI fix): defining it here and
// importing it type-only INTO worker-types.ts used to close a cycle
// (embedded-agent-worker-service.ts -> internal-types.ts ->
// worker-types.ts -> back here, every edge type-only) that the circularity
// linter formerly used in CI rejected outright, parsing imports
// syntactically with no `import type` distinction. That linter has since
// been retired; dependency-cruiser's `no-circular` rule now permits an
// all-type-only ring like that one (its `viaOnly` clause in
// `.dependency-cruiser.cjs`), so the old arrangement would no longer trip
// CI either. worker-types.ts is this type's correct home regardless
// (design-principles.md: a type's address is the scope of the concept it
// models, not which module first needed it) -- see its doc comment there
// for the full account. NOT re-exported from here: `worker-types.js` is the
// single import path (every consumer, including session-manager.ts, was
// redirected there in the same change) rather than leaving two valid paths
// to the same type with no reason to prefer one.
import type { RestoreInfo } from './worker-types.js';

type PipedSubprocess = Subprocess<'pipe', 'pipe', 'pipe'>;

/**
 * Whether `worker` has an undelivered initial-prompt obligation: it was
 * created with `deliverInitialPromptOnActivation: true`, `session`'s
 * `initialPrompt` is non-empty after trimming, and it has not already been
 * delivered. Single writer (I-2) for the EMBEDDED PATH's eligibility check
 * -- see Issue
 * #1264. Consumed by both `maybeDeliverInitialPrompt` (below, the normal
 * lazy-activation delivery path) and the revival hook in
 * `session-pause-resume-service.ts` (auto-activates workers with this
 * obligation on server-restart / manual resume so a prompt that was never
 * delivered before the server died is not stranded forever).
 *
 * The PTY-backed agent-worker path has the identical rule -- same three
 * persisted fields, same truth table -- computed separately by
 * `resolveStartupIntent`'s `obligated` check in `startup-intent.ts`. Kept
 * as two family-scoped single writers rather than merged into one shared
 * predicate: this function takes typed internal worker/session; the
 * PTY-path resolver takes a plain input shape and additionally folds in a
 * caller preference this path has no concept of. A third family wanting
 * this exact conjunct is the trigger to extract the bare predicate, not
 * before.
 */
export function hasUndeliveredInitialPrompt(
  worker: InternalEmbeddedAgentWorker,
  session: InternalSession,
): boolean {
  if (!worker.deliverInitialPromptOnActivation) return false;
  if (session.initialPromptDelivered) return false;
  return !!session.initialPrompt?.trim();
}

export const AGENT_STOPPING_MESSAGE = 'The agent is stopping. Send the message again in a moment.';

/** One start of a worker. A stop asked before its `init` makes it give way; a later start is unaffected. */
interface PendingStart {
  stopAsked: boolean;
  /** The token of a process spawned and not yet sent `init`; a stop revokes it. */
  unsentToken?: string;
}

export class EmbeddedAgentWorkerService {
  private readonly runtimes = new Map<string, Runtime>();
  /** Worker objects a conversion is replacing: no start of them goes on meanwhile. */
  private readonly replacing = new WeakSet<InternalWorker>();

  /**
   * In-flight activations keyed by workerId, joined only by a caller for the same worker object. Guards against two concurrent
   * `activate()` calls for the same worker (e.g. two WS clients hitting
   * `onOpen` simultaneously) both passing the null-subprocess check and each
   * spawning a subprocess + minting a token. The second concurrent call awaits
   * the SAME promise as the first instead of proceeding independently.
   */
  private readonly activations = new Map<
    string,
    { worker: InternalWorker | undefined; promise: Promise<void>; start: PendingStart }
  >();
  /**
   * #1414 crash-loop bound: workers whose CURRENT fatal chain has already
   * spent its one replacement. Present means "the next fatal tears this
   * worker down and leaves it `exited` instead of replacing it again".
   *
   * Lives here rather than on the {@link Runtime} because it must outlive the
   * incarnation it describes -- the whole point is to be readable by the
   * replacement incarnation's own fatal. Recorded BEFORE the replacement is
   * started, not after it succeeds, so a fatal arriving immediately on the
   * fresh incarnation (a persistent cause, which is exactly the case the
   * bound exists for) cannot race ahead of the bookkeeping.
   *
   * Cleared by a completed turn -- see the `state: 'idle'` arm in
   * {@link handleLoopLine}. Deliberately NOT cleared on exit: the fatal path
   * produces an exit of its own, so clearing there would reset the chain it
   * is meant to count.
   */
  private readonly fatalChainReplacementSpent = new Set<string>();
  /**
   * Idle eviction: in-flight evictions keyed by workerId, so the delivery
   * choke point ({@link ensureDeliverable}) can await one before deciding
   * whether there is a subprocess to deliver into.
   *
   * Keyed separately from {@link runtimes} rather than hung off the runtime,
   * because the eviction outlives the runtime it drops: the exit observer
   * deletes the runtime partway through, so a promise stored there would be
   * unreachable exactly when a concurrent delivery needs to await it.
   */
  private readonly evictions = new Map<string, Promise<void>>();
  /**
   * Notifications still queued when an incarnation ended in a managed or
   * evicted exit, keyed by workerId, until the next activation takes them.
   * In memory only: a server restart in between loses them.
   */
  private readonly heldNotifications = new Map<string, HeldNotifications>();
  private readonly idleEviction: IdleEvictionTimers;
  private readonly spawnAsUserFn: SpawnAsUserFn;
  private readonly ensureMemoryDirFn: EnsureMemoryDirFn;
  private readonly loadProviderKeyFn: typeof loadProviderKey;
  private readonly resolveSandboxConfigFn: typeof resolveEmbeddedAgentSandboxConfig;
  private readonly resolveAsrtCliPathFn: typeof resolveAsrtCliPath;
  private readonly entryPath: string;
  private readonly bunPath: string;
  private readonly shutdownGraceMs: number;
  private readonly sigtermTimeoutMs: number;

  constructor(private readonly deps: EmbeddedAgentWorkerServiceDeps) {
    this.spawnAsUserFn = deps.spawnAsUserFn ?? spawnAsUser;
    this.resolveSandboxConfigFn = deps.resolveSandboxConfigFn ?? resolveEmbeddedAgentSandboxConfig;
    this.resolveAsrtCliPathFn = deps.resolveAsrtCliPathFn ?? resolveAsrtCliPath;
    this.ensureMemoryDirFn = deps.ensureMemoryDirFn ?? prepareMemoryDir;
    this.loadProviderKeyFn = deps.loadProviderKeyFn ?? loadProviderKey;
    this.entryPath = resolveConstructorEntryPath(deps.entryPath, serverConfig.EMBEDDED_AGENT_ENTRY_PATH);
    this.bunPath = deps.embeddedAgentBunPath ?? serverConfig.EMBEDDED_AGENT_BUN_PATH;
    this.shutdownGraceMs = deps.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.sigtermTimeoutMs = deps.sigtermTimeoutMs ?? DEFAULT_SIGTERM_TIMEOUT_MS;
    this.idleEviction = new IdleEvictionTimers({
      idleTimeoutMs: deps.idleEvictionMs ?? serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS,
      onExpire: (workerId) => this.onIdleExpired(workerId),
    });
  }

  /**
   * Activate the embedded-agent worker. Serializes concurrent calls for the
   * same worker through the {@link activations} in-flight map so a second
   * concurrent caller awaits the first's outcome rather than double-spawning.
   * Non-async on purpose: it returns the SAME promise object to concurrent
   * callers (so `activate() === activate()` while in flight).
   */
  activate(sessionId: string, workerId: string): Promise<void> {
    if (this.deps.isSessionDeleting?.(sessionId)) {
      return Promise.reject(new SessionDeletingError(sessionId));
    }
    if (this.deps.isSessionPausing(sessionId)) {
      return Promise.reject(new SessionPausingError(sessionId));
    }
    const worker = this.deps.getSession(sessionId)?.workers.get(workerId);
    const inFlight = this.activations.get(workerId);
    if (inFlight && inFlight.worker === worker) {
      return inFlight.promise;
    }
    // R3 (#1558): on the normal path (no eviction in flight for this
    // worker -- true almost always), call `runActivation` directly so this
    // method's timing is byte-identical to before this ruling existed. Only
    // when an eviction genuinely IS in flight does activation route through
    // the wait-then-recheck below; that path's timing is already dominated
    // by awaiting the real eviction, so the extra microtask of indirection
    // is immaterial there.
    const eviction = this.evictions.get(workerId);
    const start: PendingStart = { stopAsked: false };
    const started = eviction
      ? this.activateAfterEviction(sessionId, workerId, worker, eviction, start)
      : this.runActivation(sessionId, workerId, start);
    // A failed activation keeps nothing for a later one. A refusal is not a
    // failure: the worker can be activated again.
    void started.catch((err) => {
      if (err instanceof SessionPausingError || err instanceof SessionDeletingError) return;
      if (start.stopAsked || err instanceof ActivationSupersededError) return;
      this.discardHeldNotifications(workerId);
    });
    const release = (): void => {
      // Only clear the slot if it still holds THIS activation (a later
      // activation may have replaced it).
      if (this.activations.get(workerId)?.promise === p) {
        this.activations.delete(workerId);
      }
    };
    // A start that gave way ends where the start that took over does: another embedded worker's, or a later one.
    const p: Promise<void> = started.then(release, (err: unknown) => {
      release();
      if (!(err instanceof ActivationSupersededError)) throw err;
      const successor = this.deps.getSession(sessionId)?.workers.get(workerId);
      // No embedded worker under the id, or a deleted one: nothing took over, the refusal stands.
      if (successor?.type !== 'embedded-agent' || !this.hasWorker(sessionId, workerId)) throw err;
      // Same object, no process and no later start: it was only stopped, so starting again would undo the stop.
      if (successor === worker && successor.subprocess === null && !this.activations.has(workerId)) throw err;
      // A new worker, or a later start of this one: the caller's start ends where that one does.
      return this.activate(sessionId, workerId);
    });
    this.activations.set(workerId, { worker, promise: p, start });
    return p;
  }

  /**
   * R3 (#1558): belt for {@link restartIfActive}'s braces. Waits out the
   * in-flight eviction the caller observed -- the same wait {@link
   * ensureDeliverable} already performs before delivering a message into a
   * dying incarnation -- then re-checks that no eviction is in flight before
   * proceeding. The re-check matters because the awaited eviction's
   * resolution can hand control to more than one waiting caller: another
   * caller's continuation may run first and start a FRESH eviction before
   * this one resumes, in which case the newer eviction is the current
   * decision and this call defers to it rather than reviving the worker.
   *
   * Makes the "don't revive a worker whose latest decision is stop" property
   * hold for ANY caller of `activate`, not only bulk restart.
   */
  private async activateAfterEviction(
    sessionId: string,
    workerId: string,
    worker: InternalWorker | undefined,
    eviction: Promise<void>,
    start: PendingStart,
  ): Promise<void> {
    await eviction;
    if (this.evictions.has(workerId)) {
      return;
    }
    if (start.stopAsked || this.deps.getSession(sessionId)?.workers.get(workerId) !== worker) {
      throw new ActivationSupersededError();
    }
    return this.runActivation(sessionId, workerId, start);
  }

  /** Whether the worker is in the session and no deletion of it has begun. */
  hasWorker(sessionId: string, workerId: string): boolean {
    const session = this.deps.getSession(sessionId);
    return !!session?.workers.has(workerId) && !this.deps.deletionMark.isWorkerDeleted(session, workerId);
  }

  /** Whether the worker was deleted, or another worker object has taken its id over. */
  private isStartOvertaken(session: InternalSession, worker: InternalWorker): boolean {
    if (this.replacing.has(worker)) return true;
    return this.deps.deletionMark.isWorkerDeleted(session, worker.id) || session.workers.get(worker.id) !== worker;
  }

  /** Run the part of a conversion that stops this worker object and puts another in its place. */
  async whileReplacing<T>(worker: InternalWorker, run: () => Promise<T>): Promise<T> {
    this.replacing.add(worker);
    try {
      return await run();
    } finally {
      this.replacing.delete(worker);
    }
  }

  /**
   * Every output write and the spawn of a start call this with nothing awaited in between. A session being
   * deleted or paused answers first: a deletion may also have completed, or a pause begun or completed, since
   * the start was asked. A completed pause and a completed deletion both leave the markers clear; the pause
   * tombstone on this session object (also stamped by a resume when it puts a new object in the registry) tells
   * them apart.
   */
  private assertStartMayProceed(session: InternalSession, worker: InternalWorker, start: PendingStart): void {
    if (this.deps.isSessionDeleting?.(session.id)) throw new SessionDeletingError(session.id);
    if (this.deps.isSessionPausing(session.id)) throw new SessionPausingError(session.id);
    if (session.endedBy === 'pause') throw new SessionPausingError(session.id);
    const currentSession = this.deps.getSession(session.id);
    if (currentSession === undefined) throw new SessionDeletingError(session.id);
    if (currentSession !== session) throw new SessionPausingError(session.id);
    if (start.stopAsked || this.isStartOvertaken(session, worker)) throw new ActivationSupersededError();
  }

  private async deleteOutputOfDeletedWorker(session: InternalSession, workerId: string): Promise<void> {
    // Only once the deletion has finished: a running one may fail and keep the worker.
    if (!this.deps.deletionMark.isWorkerDeletionFinished(session, workerId)) return;
    try {
      await this.deps.workerOutputFileManager.deleteWorkerOutput(session.id, workerId, this.deps.getPathResolver(session));
    } catch (err) {
      logger.warn({ sessionId: session.id, workerId, err }, 'Failed to delete the output of a deleted worker');
    }
  }

  /**
   * Transcript Restore (#1123) bootstrap re-delivery: the current
   * incarnation's restore result (if any), combined with the worker's
   * current epoch (unchanged since restore success never mints a new one).
   * Called by routes.ts for EVERY new WS connection during the incarnation,
   * not just the one that triggered activation -- see
   * docs/design/embedded-agent-worker.md "Transcript Restore" § UI.
   */
  getRestoreInfo(workerId: string): (RestoreInfo & { epoch: number }) | null {
    const runtime = this.runtimes.get(workerId);
    if (!runtime || runtime.restoreInfo === null) return null;
    return { epoch: runtime.ctx.worker.epoch, ...runtime.restoreInfo };
  }

  /**
   * This worker's CURRENT live incarnation's resolved
   * sandbox policy, or `null` when there is no live incarnation (never
   * activated, or deactivated/exited) -- a legitimate "nothing to report"
   * case, not an error. Consumed by `CallerCommandContext.sandboxConfig`'s
   * `run_process` call site via `SessionManager.getEmbeddedAgentSandboxResolution`.
   */
  getEmbeddedAgentSandboxResolution(workerId: string): EmbeddedAgentSandboxResolution | null {
    const runtime = this.runtimes.get(workerId);
    // `runtime.ctx.worker.subprocess === null` also covers the async window
    // between `handleExit` nulling `worker.subprocess` and the runtime map
    // entry actually being deleted (it awaits `persistSession` in
    // between) -- without this check, that window would return a stale/
    // dead incarnation's cached policy instead of null, violating this
    // field's own "null when there is no live incarnation" contract. Same
    // liveness idiom already used elsewhere in this file (e.g. the
    // `worker.subprocess === null` checks in `sendUserMessage` /
    // `sendSystemNotification` / `cancelEmbeddedAgentTurn`).
    if (!runtime || runtime.ctx.worker.subprocess === null) return null;
    return runtime.sandboxConfig;
  }

  /**
   * Drop the notifications kept for this worker's next activation, for a
   * worker that will not get one.
   */
  discardHeldNotifications(workerId: string): void {
    const held = this.heldNotifications.get(workerId);
    if (!held) return;
    this.heldNotifications.delete(workerId);
    logger.warn(
      { sessionId: held.sessionId, workerId, count: held.entries.length },
      'Discarding notifications kept for the next activation',
    );
  }

  /** {@link discardHeldNotifications} for every worker of a session. */
  discardHeldNotificationsForSession(sessionId: string): void {
    for (const [workerId, held] of this.heldNotifications) {
      if (held.sessionId === sessionId) this.discardHeldNotifications(workerId);
    }
  }

  /** @internal Exported for testing. */
  getHeldNotificationCount(workerId: string): number {
    return this.heldNotifications.get(workerId)?.entries.length ?? 0;
  }

  /**
   * Spawn the loop subprocess, deliver the init handshake over stdin, and start
   * streaming its NDJSON events. Every failure path throws with a clear message
   * surfaced to the client. Idempotent when the subprocess is already live.
   * Callers go through {@link activate} for concurrency serialization.
   */
  private async runActivation(sessionId: string, workerId: string, start: PendingStart): Promise<void> {
    const session = this.deps.getSession(sessionId);
    if (!session) {
      throw new EmbeddedAgentActivationError(
        `Cannot activate embedded-agent worker: session ${sessionId} not found`,
      );
    }
    const worker = session.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') {
      throw new EmbeddedAgentActivationError(
        `Cannot activate embedded-agent worker: worker ${workerId} is not an embedded-agent worker`,
      );
    }

    // Step 0: idempotent no-op when already activated.
    if (worker.subprocess !== null) {
      logger.debug({ sessionId, workerId }, 'Embedded-agent worker already activated; no-op');
      return;
    }

    // Step 1: resolve the definition. No built-in fallback (unlike terminal agents).
    const definition = this.deps.getEmbeddedAgent(worker.embeddedAgentId);
    if (!definition) {
      throw new EmbeddedAgentActivationError(
        `Embedded agent definition not found (deleted): ${worker.embeddedAgentId}. The worker stays deactivated.`,
      );
    }

    // Step 2: resolve the provider key if referenced (dangling ref fails activation).
    // ProviderKeyStoreError (developer-authored, enumerable by `kind`) is
    // reclassified to EmbeddedAgentActivationError via the fixed UI template
    // table -- this is the ONLY place a ProviderKeyStoreError is caught and
    // converted. Any other error from this seam (including a misbehaving
    // injected loadProviderKeyFn) propagates unwrapped.
    let apiKey: string | undefined;
    if (definition.engine === 'openai-api' && definition.provider.apiKeyRef) {
      try {
        apiKey = await this.loadProviderKeyFn(definition.provider.apiKeyRef);
      } catch (err) {
        if (err instanceof ProviderKeyStoreError) {
          throw new EmbeddedAgentActivationError(
            PROVIDER_KEY_STORE_UI_MESSAGES[err.kind](err.ref),
            { cause: err },
          );
        }
        throw err;
      }
    }

    // Step 3: mint the MCP token. Requires a session owner so the minted identity
    // is comparable to session ownership (checkCallerOwnsSession strictly rejects
    // ownerless sessions, so a token minted from one would false-reject every call).
    if (!session.createdBy) {
      throw new EmbeddedAgentActivationError(
        `Cannot activate embedded-agent worker: session ${sessionId} has no createdBy, so an MCP caller identity cannot be minted`,
      );
    }
    // Narrowed to `string` by the check above. Captured in a `const` (rather
    // than re-reading `session.createdBy` after the several `await`s below)
    // because TS's control-flow narrowing on a property access is not
    // guaranteed to survive an intervening function call.
    const createdByUserId = session.createdBy;
    const token = this.deps.mcpTokenRegistry.mint({
      sessionId,
      workerId,
      userId: session.createdBy,
    });

    // Everything after the mint is wrapped so a failure (output reset, spawn,
    // stdin write, persist) revokes the just-minted token and tears down any
    // spawned subprocess before rethrowing. Without this the token would linger
    // in the registry forever — the exit observer (its only other revoker)
    // never runs when the subprocess failed to spawn or was never observed.
    let spawned: PipedSubprocess | null = null;
    let spawnedStdin: FileSink | null = null;
    try {
      // Step 4: attempt restore before resetting (Transcript Restore, #1123),
      // unless this is the worker's first-ever activation (nothing to
      // restore). `hasEverBeenActivated` (not getCurrentOffset) is the
      // first-ever-activation check because getCurrentOffset conflates
      // "manifest never created" (genuinely nothing to restore) with "manifest
      // read failed for some other reason" (both return 0) -- a transient I/O
      // error on an EXISTING worker with real transcript history would
      // otherwise take the destructive first-activation branch below WITHOUT
      // sidecar preservation. hasEverBeenActivated distinguishes ENOENT
      // (genuinely first-ever) from any other stat failure (conservatively
      // routed through the restore-attempt branch, which re-hits the same
      // underlying error and correctly falls into the failure-with-sidecar
      // path instead).
      const resolver = this.deps.getPathResolver(session);
      // Memory layer (epic #1636 Phase 2): created + verified BEFORE the
      // restore branch below (its loader call needs the path) and before the
      // spawn. A verification failure fails activation loudly.
      let memoryDir: string | undefined;
      try {
        memoryDir = await this.ensureMemoryDirFn({ session, definition, resolver });
      } catch (err) {
        throw new EmbeddedAgentActivationError(
          `Cannot activate embedded-agent worker: memory directory verification failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      let restoredConversation: EmbeddedAgentRestoredMessage[] | undefined;
      // The newest authoritative context reading in the log, extracted by the
      // same reconstruction pass. Passed to the subprocess so
      // the restore-boundary compaction check is decided by a measurement
      // instead of by re-estimating the reconstructed text (which omits the
      // published tool schemas and so is systematically low).
      let restoredUsage: EmbeddedAgentRestoredUsage | undefined;
      // Phase B (#1343 R4): the scoped-rule names the restored window's
      // `tool-result` events already carry as ACTIVATED (structurally --
      // see `RestoreOutcome.activatedRuleNames`'s doc comment). Forwarded to
      // the subprocess via `init.activatedRuleNames` (openai-api arm only,
      // same rationale as `restoredUsage` above) so main.ts never has to
      // parse it back out of restored text.
      let activatedRuleNames: string[] | undefined;
      let restoreInfo: RestoreInfo | null = null;
      // Transcript Restore, R1: the turn (if any) that the previous
      // incarnation left unanswered, plus whether an `exited` row was ever
      // observed for it. Detected during the same replay that reconstructs
      // the conversation, appended after the spawn so the marker lands in
      // stream order after everything it describes. `interruptedTurnId` is
      // derived from `interrupted` below rather than kept as the sole
      // variable, so the turn-interrupted marker append (unchanged) and the
      // parent-notification decision (new, gated on `exitObserved`) can both
      // read the same detection pass.
      let interrupted: { turnId: string; exitObserved: boolean } | null = null;
      let interruptedTurnId: string | null = null;
      const restoreContext = {
        sessionId,
        workerId,
        ...(session.type === 'worktree' ? { repositoryId: session.repositoryId } : {}),
        cwd: session.locationPath,
        attachmentRoots: [resolveUploadDir(), resolver.getMessagesDir()],
        ...(memoryDir !== undefined ? { memoryDir } : {}),
      };
      const everActivated = await this.deps.workerOutputFileManager.hasEverBeenActivated(sessionId, workerId, resolver);
      /**
       * Transcript Restore, R1: the SDK session id this activation will ask
       * the subprocess to resume, or null for a fresh session.
       *
       * Three conditions, all necessary. The engine must be `claude-sdk`
       * (the other has no such concept). The worker must have been activated
       * before -- a first-ever activation has nothing to resume by
       * definition, and reading a stale id on one would be a bug, not a
       * recovery. And a `sdkSessionId` must actually be persisted; its
       * absence on an activated worker is a LEGITIMATE state, not a fault
       * (see the `sdk-session-id` event's own doc comment: it does not
       * arrive until the first turn, so a worker activated but never spoken
       * to has none).
       *
       * Read from the `workers` row and from nowhere else -- the named
       * failure mode this Issue lists first.
       */
      const resumeId =
        definition.engine === 'claude-sdk' && everActivated ? worker.sdkSessionId : null;
      this.assertStartMayProceed(session, worker, start);
      if (!everActivated) {
        // First-ever activation: nothing to restore, proceed with today's v1 reset unconditionally.
        const newEpoch = await this.deps.workerOutputFileManager.resetWorkerOutput(sessionId, workerId, resolver);
        this.assertStartMayProceed(session, worker, start);
        worker.epoch = newEpoch;
        worker.outputOffset = 0;
      } else {
        try {
          const {
            data: streamText,
            offset: currentOffset,
            epoch: currentEpoch,
          } = await this.deps.workerOutputFileManager.readHistoryWithOffset(sessionId, workerId, resolver);
          // The live window alone is not the right input: a worker whose
          // compaction boundary rotated into an archived segment would
          // reconstruct from a conversation that begins in the middle -- and
          // since the cut lands on a record boundary, nothing would fail. It
          // would simply come back shorter, with no signal at any layer.
          //
          // So walk back to a safe anchor instead. The fast path (a boundary
          // already in the live window) reads no archive at all.
          const assembled = await this.deps.workerOutputFileManager.readHistoryForRestore(
            sessionId,
            workerId,
            resolver,
          );
          if (streamText.trim() === '') {
            throw new Error('Persisted stream read returned empty despite a non-zero current offset (read failure)');
          }
          // Memory layer: the third loader call site. NOTE main.ts replaces this
          // head's content with the subprocess's own site-1 reassembly, so this
          // is composed and not consumed by the model; passed anyway so there
          // is one loader path and no engine-gated omission (Architect ruling
          // on #1691).
          const instructions = await loadInstructions({ cwd: session.locationPath, instructionsList: definition.instructions, memoryDir });
          const systemPrompt = assembleSystemPrompt({
            context: restoreContext,
            instructions,
            definitionSystemPrompt: definition.systemPrompt,
          });
          // The anchor travels whole rather than as a boolean. Two independent
          // facts are derived from it inside `reconstructConversation` -- may
          // the first line be a fragment, and does the stream begin somewhere
          // the system can stand behind -- and a boolean would admit a
          // combination that cannot occur.
          const outcome = reconstructConversation(assembled.data, systemPrompt, assembled.stoppedAt);
          restoredConversation = outcome.conversation as EmbeddedAgentRestoredMessage[];
          restoredUsage = outcome.usageSeed;
          activatedRuleNames = outcome.activatedRuleNames.length > 0 ? outcome.activatedRuleNames : undefined;
          // `completed: false` -- the new incarnation's `ready` event hasn't
          // fired yet at this point in runActivation; handleLoopLine flips it
          // to true (and re-pushes) once `ready` arrives (#1205).
          restoreInfo = {
            restoredMessageCount: outcome.restoredMessageCount,
            repairedToolCallIds: outcome.repairedToolCallIds,
            completed: false,
            // R1: optimistic for `claude-sdk`, and corrected downward by the
            // `sdk-resume-failed` handler if the resume does not take. Set
            // ONLY for this engine -- `openai-api` leaves the field absent,
            // because it has no session to resume and `false` there would
            // read as a failure that did not happen. `resumeId === null`
            // (no persisted id yet) is a fresh session, which is `false`:
            // there is genuinely no continuity, and the notice should say
            // so exactly as it did before R1.
            ...(definition.engine === 'claude-sdk' ? { sdkResumed: resumeId !== null } : {}),
          };
          // R1 (the local half of #1273): the same replay that produced the
          // conversation also tells us whether the previous incarnation was
          // cut off mid-turn, and whether the server already observed its
          // exit (and therefore already sent the parent-notification from
          // Site 1 in handleExit).
          interrupted = findInterruptedTurn(streamText);
          interruptedTurnId = interrupted?.turnId ?? null;
          // 4e: success -- skip resetWorkerOutput entirely. No new epoch, no
          // truncate. But the in-memory worker object may be stale relative to
          // the on-disk manifest (e.g. freshly reconstructed by WorkerManager
          // after a server restart, with default epoch/outputOffset values
          // independent of the manifest's actual current generation), so it
          // must be explicitly synced to the manifest's real current
          // coordinates here rather than assumed already correct.
          this.assertStartMayProceed(session, worker, start);
          worker.epoch = currentEpoch;
          worker.outputOffset = currentOffset;
        } catch (err) {
          this.assertStartMayProceed(session, worker, start);
          const isKnownRestoreFailure = err instanceof RestoreReconstructionError;
          logger.warn(
            { sessionId, workerId, err, knownRestoreFailure: isKnownRestoreFailure },
            'Transcript restore failed; attempting preserve-and-declare in place (R1)',
          );

          // R1: preserve-and-declare is PRIMARY, reset is the FALLBACK.
          // Append a `restore-failure-boundary` marker (R2) to the SAME
          // live stream -- no reset, no new epoch, every existing byte
          // kept. Only when this append itself fails do we fall back to
          // v1's sidecar+reset behaviour, unchanged.
          const boundaryMarkerLine = JSON.stringify({
            v: 1,
            type: 'restore-failure-boundary',
          } satisfies EmbeddedAgentServerEvent);
          let preserved: { epoch: number; offset: number } | null = null;
          try {
            preserved = await this.deps.workerOutputFileManager.appendRestoreFailureMarker(
              sessionId,
              workerId,
              resolver,
              boundaryMarkerLine,
            );
          } catch (markerErr) {
            logger.warn(
              { sessionId, workerId, err: markerErr },
              'Restore-failure marker append itself failed; falling back to v1 reset (preserving pre-reset log to sidecar)',
            );
          }

          // `resumeId` is already resolved above (same expression the
          // success branch uses); `resumeId === null` is a fresh session
          // with genuinely no continuity, which is `false` here exactly as
          // it is on the success path. Applies identically on both routes
          // below.
          const sdkResumedField =
            definition.engine === 'claude-sdk' ? { sdkResumed: resumeId !== null } : {};

          if (preserved !== null) {
            // Primary path: nothing reset, so the epoch stays whatever it
            // currently is on disk -- sync from the marker append's own
            // manifest read, the same pattern the success branch's
            // `currentEpoch`/`currentOffset` sync uses.
            this.assertStartMayProceed(session, worker, start);
            worker.epoch = preserved.epoch;
            worker.outputOffset = preserved.offset;
            restoreInfo = {
              failed: true,
              preservation: 'in-band',
              ...sdkResumedField,
            };
          } else {
            // Fallback path: byte-identical to today's reset+sidecar,
            // plus R6's persistent declaration line for a `claude-sdk`
            // worker whose SDK-side memory survives this reset --
            // `openai-api` writes none, since reconstruction IS
            // that engine's memory and a Loss there is already symmetric
            // and already declared by the failure form above.
            this.assertStartMayProceed(session, worker, start);
            let sidecarSucceeded = false;
            const writesDivergenceDeclaration =
              definition.engine === 'claude-sdk' && worker.sdkSessionId !== null;
            const declarationLine = writesDivergenceDeclaration
              ? JSON.stringify({ v: 1, type: 'restore-failure-declaration' } satisfies EmbeddedAgentServerEvent)
              : undefined;
            const newEpoch = await this.deps.workerOutputFileManager.resetWorkerOutput(
              sessionId,
              workerId,
              resolver,
              {
                preserveToSidecar: true,
                onSidecarResult: (succeeded) => {
                  sidecarSucceeded = succeeded;
                },
                ...(declarationLine !== undefined ? { persistentMarkerLine: declarationLine } : {}),
              },
            );
            this.assertStartMayProceed(session, worker, start);
            worker.epoch = newEpoch;
            worker.outputOffset =
              declarationLine !== undefined ? Buffer.byteLength(`${declarationLine}\n`, 'utf-8') : 0;
            // Declare the failure rather than leaving `restoreInfo`
            // null -- see the `RestoreInfo` doc comment for D1/D2/Loss.
            restoreInfo = {
              failed: true,
              preservation: sidecarSucceeded ? 'sidecar' : 'lost',
              ...sdkResumedField,
            };
          }
        }
      }

      // Transcript Restore (#1123) fast-path push: broadcast to any
      // currently-attached connections BEFORE the subprocess spawns. This
      // reaches zero listeners in the common case (the triggering
      // connection's own callbacks aren't attached until after activate()
      // resolves) -- bootstrap re-delivery (getRestoreInfo, consumed by
      // routes.ts) is the authoritative path; this is a best-effort UX win
      // for OTHER already-open tabs watching this worker.
      if (restoreInfo !== null) {
        this.pushRestoreInfoToConnections(worker, restoreInfo);
      }

      // Step 5: spawn as the requesting OS user. The command carries NO secrets
      // (token / provider key travel only in the stdin init line). The env
      // carries the worker's OWN identity and nothing secret: the same six
      // `AGENT_CONSOLE_*` keys a terminal agent gets at PTY spawn, produced by
      // the same single writer (`buildAgentConsoleEnv`), so the loop's Bash
      // tool, the SDK engine's native Bash (which composes the CLI env from
      // `process.env` -- never pass `Options.env`, it REPLACES the env), and
      // the orphan-process sweep (`AGENT_CONSOLE_SESSION_ID` tree-wide) all
      // see this worker's ids rather than the server's.
      //
      // `baseEnv` is the same `getCleanChildProcessEnv()` the terminal direct
      // path uses -- one writer of "strip the server's inherited
      // AGENT_CONSOLE_* / server-only config" -- so on the non-elevated
      // branch (single-user, or multi-user with username === server user) a
      // key the context does NOT carry (e.g. PARENT_SESSION_ID for a session
      // without a parent) is absent from the child, not inherited from the
      // server's own delegated-session environment. The elevated branch
      // ignores `baseEnv` (the login-shell reset is already clean) and exports
      // `env` inside the inner command, exactly like the terminal path.
      //
      // BASE_URL is the origin of the MCP dial-back URL (`http://localhost:
      // <PORT>` in production, no `/mcp`) -- the terminal shape;
      // `init.mcp.baseUrl` keeps the full `/mcp` URL.
      const username = await this.deps.resolveSpawnUsername(session.createdBy);

      // Resolve the Embedded Agent sandbox policy once per activation, from
      // Claude Code's own `settings.json` hierarchy. Infrastructure only --
      // nothing reads this resolution to change behavior (see
      // `CallerCommandContext.sandboxConfig`'s doc comment). The resolver's
      // own failure must never fail activation: cache 'unresolved' and log
      // the reason instead.
      let sandboxConfig: EmbeddedAgentSandboxResolution;
      try {
        const config = await this.resolveSandboxConfigFn({
          username,
          projectPath: session.locationPath,
          sessionId,
          onInspection: (inspection) =>
            this.deps.sandboxSettingsCheck?.reportInspection(
              'embedded',
              sessionSettingsSubject(session, username),
              inspection,
            ),
        });
        sandboxConfig = { status: 'resolved', config };
      } catch (error) {
        logger.warn({ sessionId, workerId, err: error }, 'Failed to resolve embedded agent sandbox config');
        sandboxConfig = unresolvedSandboxResolution(error);
      }

      // Layer 2 PR E (#2365): when the sandbox is resolved and enabled for
      // an `openai-api` worker, resolve the `srt` CLI's two binary paths
      // and pass them explicitly in the subprocess's spawn env -- the
      // embedded-agent subprocess does not reliably see
      // `ASRT_CLI_PATH`/`ASRT_BUN_PATH` otherwise (they are server-process
      // config, not identity). `claude-sdk` never needs either var (its
      // own sandbox is the SDK's native `Options.sandbox`, resolved
      // entirely inside the subprocess), so this never runs for that
      // engine. The resolver's own failure must never fail activation:
      // log a warning and leave the env pair absent, so every `Bash` call
      // on this worker fails closed per call (never blocking activation
      // itself) until the deployment's ASRT configuration is fixed.
      let asrtEnv: Record<string, string> = {};
      if (sandboxConfig.status === 'resolved' && sandboxConfig.config.enabled && definition.engine === 'openai-api') {
        try {
          const resolution = this.resolveAsrtCliPathFn();
          asrtEnv = { ASRT_CLI_PATH: resolution.path, ASRT_BUN_PATH: serverConfig.ASRT_BUN_PATH };
        } catch (error) {
          logger.warn(
            { sessionId, workerId, err: error },
            'Failed to resolve the ASRT CLI path for the openai-api sandbox wrap; the Bash tool will fail closed',
          );
        }
      }

      // Major 2 (second CodeRabbit review round): the GATEWAY's
      // own known sandbox-config scratch root, passed through to BOTH
      // engines UNCONDITIONALLY -- unlike `asrtEnv` above, this is cheap
      // and static (a single resolved string, no per-activation I/O
      // beyond the already-resolved `getConfigDir()`), so there is no cost
      // to sending it regardless of `sandboxConfig` status or engine.
      // Each engine's own Overlay-4 composition (`sandbox-options-builder.ts`,
      // `sandbox-srt-wrap.ts`'s `prepareSrtInvocation`) reads this from its
      // own `process.env` and simply omits it from `denyWrite` when
      // absent -- never a reason to fail activation.
      const gatewayScratchEnv = {
        SANDBOX_GATEWAY_SCRATCH_DIR: resolveSandboxConfigScratchDir(),
      };

      const agentConsoleEnv = buildAgentConsoleEnv({
        baseUrl: new URL(this.deps.getMcpBaseUrl()).origin,
        sessionId,
        workerId,
        ...(session.type === 'worktree' ? { repositoryId: session.repositoryId } : {}),
        ...(session.parentSessionId !== undefined ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.parentWorkerId !== undefined ? { parentWorkerId: session.parentWorkerId } : {}),
      });
      // Activation can be parked on the awaits above while the worker or session is stopped: re-check with no
      // await before the spawn, so no subprocess outlives it. Thrown inside the try, so the catch below revokes
      // the token.
      this.assertStartMayProceed(session, worker, start);
      const { subprocess, stdin } = this.spawnAsUserFn({
        username,
        command: buildEmbeddedAgentLoopCommand(this.bunPath, this.entryPath),
        // The loop starts outside the session directory and stays there; the
        // session directory reaches it in the `init` line.
        cwd: '/',
        baseEnv: getCleanChildProcessEnv(),
        // Loop-only runtime config (the outbound TLS CA file path) rides the
        // same env channel; never the `init` line (a schema boundary).
        // `asrtEnv` (Layer 2 PR E, #2365) is `{}` unless this is an
        // `openai-api` worker with the sandbox resolved+enabled.
        // `gatewayScratchEnv` (Major 2) is sent unconditionally, both
        // engines, regardless of sandbox status.
        env: {
          ...agentConsoleEnv,
          ...(this.deps.buildRuntimeEnv ?? buildAgentConsoleRuntimeEnv)(),
          ...gatewayScratchEnv,
          ...asrtEnv,
        },
      });
      spawned = subprocess;
      spawnedStdin = stdin;
      worker.subprocess = subprocess;
      worker.stdin = stdin;
      start.unsentToken = token;

      const ctx: StreamContext = { sessionId, workerId, worker, resolver };

      // Single writer of the context-window rule (agent-surface.md Ruling
      // 4): see embedded-agent-context-window.ts.
      const effectiveContextWindowTokens = resolveEffectiveContextWindow(definition, worker);

      // Single writer of the model/reasoning-effort override rule
      // (agent-surface.md Ruling 3): see embedded-agent-model-params.ts.
      // Engine-agnostic -- `resolvedModelParams.reasoningEffort` is a bare
      // `string | null` here; each engine arm below narrows/threads it into
      // its own `provider` shape.
      const resolvedModelParams = resolveEffectiveModelParams(definition, worker);

      // epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md
      // §4.5's "the approval record"): the scope's current `allow`
      // decisions, read fresh at every activation -- `claude-sdk`
      // activations only (worktree AND quick sessions;
      // `openai-api` never carries this field at all).
      const allowedProjectMcpServers =
        definition.engine === 'claude-sdk'
          ? await listAllowedProjectMcpServerPairs(
              this.deps.mcpServerPermissionRepository,
              await resolveMcpPermissionScope(session),
            )
          : [];

      // The per-user claude.ai connectors toggle: the session owner's
      // connectors preference, read fresh at every activation --
      // `claude-sdk` only (`openai-api` has no claude.ai
      // connectors concept). `createdByUserId` is the SAME id used to mint
      // the MCP caller identity above, never a value read from `AuthUser`/
      // the JWT (see `EmbeddedAgentWorkerServiceDeps.resolveDisableClaudeAiConnectors`'s
      // doc comment).
      const disableClaudeAiConnectors =
        definition.engine === 'claude-sdk'
          ? await this.deps.resolveDisableClaudeAiConnectors(createdByUserId)
          : false;

      // Layer 2 PR D2 (#2359), revised by Layer 2 PR F3a (#2371): the
      // reduction from the already-resolved `sandboxConfig:
      // EmbeddedAgentSandboxResolution` local (above, feeding
      // `runtime.sandboxConfig` for the UNRELATED gateway `run_process` use)
      // to the wire value every engine's subprocess actually consumes.
      // `unresolved` -> `null`; `resolved` (REGARDLESS of
      // `config.enabled`) -> the config, always. This is a WIDENING from
      // D2's original rule (`resolved && !enabled` used to also map to
      // `null`) -- each engine's own consumer now decides its OWN
      // mechanism's enablement (the ASRT `srt` wrap for `openai-api`,
      // `Options.sandbox` for `claude-sdk`) from `config.enabled` itself,
      // never from this field's nullness (`sandbox-srt-wrap.ts`'s
      // `buildSrtSandboxWrapContext` and `sandbox-options-builder.ts`'s
      // `buildSandboxOptions`, both gated on `config === null ||
      // !config.enabled` now). This is what lets the `openai-api` arm's
      // `Bash` tool read `.bashRules` off this SAME field independently of
      // whether the OS-level sandbox itself is enabled (#2371) -- a
      // `!enabled` config still carries real `bashRules` that must reach
      // the subprocess.
      const wireSandboxConfig: EmbeddedAgentSandboxConfig | null =
        sandboxConfig.status === 'resolved' ? sandboxConfig.config : null;
      // What both engines' `Bash` tool answers when it refuses on an
      // unresolved policy. `null` (no finding blocks) leaves the field out.
      const sandboxRefusalText =
        sandboxConfig.status === 'unresolved' && sandboxConfig.findings
          ? buildSandboxRefusalText(sandboxConfig.findings)
          : null;

      // The reads above can outlast a deletion or replacement, whose stop found no exit observer yet.
      this.assertStartMayProceed(session, worker, start);

      // Step 6: write the init command as the FIRST stdin line. Branched on
      // `definition.engine` (SDK Engine Phase 1) so each arm's `provider`
      // shape matches the discriminated `EmbeddedAgentCommand` union --
      // claude-sdk carries no `apiKey` (absent by construction, never merely
      // undefined; see docs/design/embedded-agent-sdk-engine.md §3.2).
      const initCommandShared = {
        v: 1 as const,
        type: 'init' as const,
        mcp: { baseUrl: this.deps.getMcpBaseUrl(), token },
        context: restoreContext,
        ...(sandboxRefusalText !== null ? { sandboxRefusalText } : {}),
        ...(definition.systemPrompt !== undefined ? { systemPrompt: definition.systemPrompt } : {}),
        ...(definition.enabledTools !== undefined ? { enabledTools: definition.enabledTools } : {}),
        ...(definition.instructions !== undefined ? { instructions: definition.instructions } : {}),
        maxToolIterations: definition.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS,
        ...(restoredConversation !== undefined ? { restoredConversation } : {}),
        // Compaction: `auto` comes from the WORKER (its own toggle), the
        // other two from the definition. Composed here rather than read
        // separately by each engine so there is one place that decides what
        // the subprocess is told about compaction.
        compaction: {
          auto: ctx.worker.autoCompaction,
          ...(effectiveContextWindowTokens !== undefined
            ? { contextWindowTokens: effectiveContextWindowTokens }
            : {}),
          ...(definition.compaction?.threshold !== undefined
            ? { threshold: definition.compaction.threshold }
            : {}),
        },
      };
      const initCommand: EmbeddedAgentCommand =
        definition.engine === 'openai-api'
          ? {
              ...initCommandShared,
              engine: 'openai-api',
              provider: {
                baseUrl: definition.provider.baseUrl,
                model: resolvedModelParams.model,
                ...(apiKey !== undefined ? { apiKey } : {}),
                // Pass-through, no local value validation (the provider is
                // the authority) -- see EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES.
                ...(resolvedModelParams.reasoningEffort !== null
                  ? { reasoningEffort: resolvedModelParams.reasoningEffort }
                  : {}),
                // Straight pass-through of the definition's own declared
                // capability flag -- no per-worker override concept exists
                // for this field (unlike reasoningEffort).
                supportsImages: definition.provider.supportsImages,
              },
              // The restore-boundary seed, this arm only: `claude-sdk` carries its own
              // context state through the SDK resume and computes no ratio,
              // so a seed there would be a field nothing reads. Absent when
              // the restored log held no reading, or when there was no
              // restore at all.
              ...(restoredUsage !== undefined ? { restoredUsage } : {}),
              // Phase B (#1343 R4), this arm only -- same rationale as
              // `restoredUsage` immediately above: `claude-sdk` resumes its
              // own session state rather than being handed a
              // reconstruction, so seeded rule names are not representable
              // there. Absent when there was no restore, or the restored
              // window carried no `activatedRules`.
              ...(activatedRuleNames !== undefined ? { activatedRuleNames } : {}),
              // Layer 2 PR E (#2365): REQUIRED, never omitted -- same
              // `wireSandboxConfig` reduction the `claude-sdk` arm uses
              // below, now extended to this arm so its own `Bash` tool can
              // be wrapped through `srt`.
              sandboxConfig: wireSandboxConfig,
            }
          : {
              ...initCommandShared,
              engine: 'claude-sdk',
              provider: {
                model: resolvedModelParams.model,
                // Closed domain (EFFORT_LEVELS); narrowed defensively here,
                // not re-validated -- see `isEffortLevel`'s doc comment.
                // The `isEffortLevel` false branch (silently dropping the
                // value instead of throwing) is UNREACHABLE in production
                // today: `WorkerLifecycleManager.createWorker`'s embedded
                // branch already rejects any `reasoningEffort` outside
                // `capabilities.reasoningEffort.acceptedValues` before a
                // worker can be created, AND an embedded agent's `engine`
                // is immutable after creation (no mutation updates it), so
                // a worker that reaches activation with a `reasoningEffort`
                // set can only hold a value that was valid for its
                // `engine` at creation time -- and the engine cannot have
                // changed since. If a future change makes `engine`
                // mutable (or otherwise weakens either guarantee above),
                // re-examine whether this branch is still unreachable
                // rather than assuming it stays protected.
                ...(resolvedModelParams.reasoningEffort !== null &&
                isEffortLevel(resolvedModelParams.reasoningEffort)
                  ? { effort: resolvedModelParams.reasoningEffort }
                  : {}),
              },
              // Transcript Restore, R1. Absent = fresh session, which is
              // what a first-ever activation and a worker with no persisted
              // id both get. The subprocess pre-flights this id before
              // handing it to the SDK -- it runs as the requesting OS user
              // and can read that user's own session store, which this
              // process cannot in multi-user mode.
              ...(resumeId !== null ? { resume: { sdkSessionId: resumeId } } : {}),
              // epic #1636 Phase 5 PR-2: REQUIRED, never omitted -- an
              // absent field is a schema validation error, not "nothing is
              // approved yet" (see the wire type's own doc comment). Empty
              // for a quick session or a repository with no `allow` rows.
              allowedProjectMcpServers,
              // The per-user claude.ai connectors toggle: REQUIRED, never
              // omitted -- see the wire type's own doc comment.
              disableClaudeAiConnectors,
              // Layer 2 PR D2 (#2359): REQUIRED, never omitted -- see the
              // wire type's own doc comment and `wireSandboxConfig`'s
              // reduction above.
              sandboxConfig: wireSandboxConfig,
            };
      this.writeCommand(stdin, initCommand);
      start.unsentToken = undefined;

      // Step 7: start readers, register the exit observer, and mark idle.
      const runtime: Runtime = {
        ctx,
        turnActive: false,
        activeTurnId: null,
        shutdownRequested: false,
        consecutiveParseFailures: 0,
        streamsDone: Promise.resolve(),
        exitSettled: Promise.resolve(),
        exitObserved: false,
        restoreInfo,
        requestedResumeId: resumeId,
        resumeRecoveryStarted: false,
        fatalRoutedToReplacement: fatalLeavesHarnessAlive(definition.engine),
        fatalReplacementStarted: false,
        ready: false,
        evicting: false,
        evictable: isEvictableEngine(definition.engine),
        credentialLogSubject: {
          sessionId,
          workerId,
          engine: definition.engine,
          osUser: username,
          sessionOwner: createdByUserId,
        },
        credentialSourceLogged: false,
        pendingNotifications: [],
        holdsInheritedQueue: (this.heldNotifications.get(workerId)?.entries.length ?? 0) > 0,
        untakenNotice: null,
        readyHandled: false,
        activationCompleted: false,
        stderrTail: '',
        projectDiscovery: null,
        sandboxConfig,
      };
      this.runtimes.set(workerId, runtime);

      // R1 (the local half of #1273): record the previous incarnation's
      // unanswered turn. Appended here, after the runtime exists and the
      // new incarnation has been spawned, so the marker sits in the stream
      // AFTER everything it describes and BEFORE anything this incarnation
      // goes on to say. Server-authored, and deliberately not a synthesized
      // `turn-error` -- see the event's doc comment.
      if (interruptedTurnId !== null) {
        this.appendEvent(ctx, { v: 1, type: 'turn-interrupted', turnId: interruptedTurnId });
      }

      runtime.streamsDone = Promise.all([
        this.readStdout(runtime, subprocess).catch((err) => {
          logger.warn({ sessionId, workerId, err }, 'Embedded-agent stdout reader error');
        }),
        this.readStderr(runtime, subprocess).catch((err) => {
          logger.warn({ sessionId, workerId, err }, 'Embedded-agent stderr reader error');
        }),
      ]).then(() => {});

      runtime.exitSettled = subprocess.exited
        .then(async (code) => {
          // Set FIRST, synchronously, before the streams-done await
          // below -- this is the signal `readStdout`/`readStderr`'s outer
          // catch reads to tell "stream errored because the process already
          // exited" (expected, DEBUG) from "stream errored while the
          // incarnation still looks alive" (unexpected, WARN).
          runtime.exitObserved = true;
          // Exit handling is ordered AFTER stream completion so the final events
          // flush before the server-authored `exited` row (mirrors
          // interactive-process-manager.ts exit observation). The exiting
          // subprocess is passed so handleExit can detect a superseded incarnation.
          await runtime.streamsDone;
          await this.handleExit(runtime, subprocess, code);
        })
        .catch((err) => {
          logger.error({ sessionId, workerId, err }, 'Embedded-agent exit handler error');
        });

      // Interrupted-turn parent notification, Site 2: the previous
      // incarnation died WITHOUT the server ever observing its exit (e.g. a
      // server restart) -- so Site 1 in handleExit never ran for it, and
      // this is the first and only chance to tell a delegating parent the
      // turn will not complete. Gated on `!interrupted.exitObserved`
      // specifically so a death the server DID observe (which already got
      // its notification from Site 1) is not reported a second time here.
      //
      // Placed AFTER `runtime.exitSettled`/`streamsDone` are wired to their
      // real chains (not before): while this call is in flight, a concurrent
      // `deactivate()` or child exit must observe the real exit-observer
      // chain, not the placeholder `Promise.resolve()` these fields start
      // as. Detached (`void`) rather than awaited -- see
      // `notifyParentOfInterruptedTurn`'s own doc comment for why.
      if (interrupted !== null && !interrupted.exitObserved) {
        void this.notifyParentOfInterruptedTurn(sessionId, workerId, session, {
          turnId: interrupted.turnId,
          cause: 'unobserved',
          exitReason: 'server-restart',
          exitCode: 'unknown',
        });
      }

      worker.activityState = 'idle';
      this.broadcastActivity(ctx, 'idle');

      await this.deps.persistSession(session);
      this.deps.onSessionUpdated(session);

      logger.info({ sessionId, workerId, pid: subprocess.pid }, 'Embedded-agent worker activated');
      // `openai-api` picks its key by name at activation; `claude-sdk` only
      // knows its credential once the subprocess reports it (first turn). The
      // name is logged, never the key it resolved to.
      if (definition.engine === 'openai-api') {
        logger.info(
          { ...runtime.credentialLogSubject, apiKeyRef: definition.provider.apiKeyRef ?? null },
          CREDENTIAL_SOURCE_LOG_MESSAGE,
        );
      }

      // Activation is complete: nothing from here on rolls the process back.
      runtime.activationCompleted = true;
      if (runtime.holdsInheritedQueue) await this.releaseInheritedQueue(runtime);
    } catch (err) {
      const sessionEnding = err instanceof SessionDeletingError || err instanceof SessionPausingError;
      if (start.stopAsked) {
        // No `init` was sent: only what this start made is its to undo. The worker's fields and runtime may
        // already belong to a later start.
        this.deps.mcpTokenRegistry.revoke(token);
        if (spawned) {
          this.safeKill(spawned, 9);
          this.releaseSubprocess(worker, spawned);
        }
        this.endStdinSafely(spawnedStdin);
        await this.deleteOutputOfDeletedWorker(session, workerId);
        throw sessionEnding ? err : new ActivationSupersededError();
      }
      // Revoke the minted token and tear down any spawned subprocess so the
      // failed activation leaves no orphaned token or process.
      // Another worker object under the id may already hold a token of its own: then, and below, touch only
      // what this start made.
      const current = this.deps.getSession(sessionId)?.workers.get(workerId);
      if (current !== undefined && current !== worker) this.deps.mcpTokenRegistry.revoke(token);
      else this.deps.mcpTokenRegistry.revokeByWorker(workerId);
      if (spawned) {
        this.safeKill(spawned, 9);
      }
      this.endStdinSafely(spawnedStdin);
      worker.subprocess = null;
      worker.stdin = null;
      // epic #1636 Phase 5 PR-2, Q14: a `mcp-servers-discovered` event may
      // have already landed on this incarnation before a LATER activation
      // step failed (e.g. the persist below it). Clear the reading so a
      // failed activation never leaves a stale discovery snapshot behind
      // for the next attempt to inherit.
      worker.mcpServers = undefined;
      // epic #1636 Phase 5 PR-3a, Q14: the runtime's own discovery snapshot
      // (see Runtime.projectDiscovery's doc comment) must not survive a
      // failed re-activation either -- mirrors the `worker.mcpServers` reset
      // immediately above. Read via `this.runtimes.get` rather than a local
      // `runtime` variable: the `const runtime` created a few steps into the
      // happy path is block-scoped inside the `try`, out of reach here; an
      // activation failure BEFORE that point never installed one at all.
      const runtimeForRollback = this.runtimes.get(workerId);
      if (!runtimeForRollback || runtimeForRollback.ctx.worker === worker) {
        if (runtimeForRollback) runtimeForRollback.projectDiscovery = null;
        this.runtimes.delete(workerId);
        // Idle eviction: there is no incarnation left to drop, so a countdown
        // armed by this activation must not survive it.
        this.idleEviction.clear(workerId);
      }
      logger.warn({ sessionId, workerId, err }, 'Embedded-agent activation failed; revoked token and cleaned up');

      // A deleted or replaced worker's start saves nothing and answers as given way, whatever failed. A session
      // being deleted or paused keeps its own answer.
      if (!sessionEnding && this.isStartOvertaken(session, worker)) {
        await this.deleteOutputOfDeletedWorker(session, workerId);
        throw new ActivationSupersededError();
      }

      // `mcpServers` is never a persisted field (`toPersistedWorker` only
      // durably tracks `pid`/`sdkSessionId` for an embedded worker), so the
      // in-memory reverts above cover it on their own. What CAN have gone
      // durable is `pid`: if a `mcp-servers-discovered` event landed on this
      // incarnation before the later step that actually failed, that
      // event's own `persistSession` call already wrote `spawned.pid` to
      // disk. `handleExit` cannot correct it here -- its own stale-exit
      // guard (`worker.subprocess !== subprocess`) makes a rolled-back
      // incarnation's exit unobservable, since `worker.subprocess` was just
      // reset above. Re-persist and broadcast so a stray durable pid does
      // not survive a failed activation. A local try/catch keeps a persist
      // failure here from masking the original `err` this catch block must
      // still propagate; the broadcast always fires afterward regardless of
      // whether the re-persist succeeded, since clients should follow the
      // in-memory truth even when the row is momentarily behind it.
      const sessionForRollback = this.deps.getSession(sessionId);
      if (sessionForRollback) {
        try {
          await this.deps.persistSession(sessionForRollback);
        } catch (persistErr) {
          logger.warn(
            { sessionId, workerId, err: persistErr },
            'Failed to persist embedded-agent activation rollback; broadcasting the in-memory state anyway',
          );
        }
        this.deps.onSessionUpdated(sessionForRollback);
      }
      throw err;
    }
  }

  /**
   * Forward a user message to the loop. Admission is a SYNCHRONOUS check-and-set
   * (before any await) so two concurrent WS callers cannot double-admit.
   *
   * Returns a machine-checkable `code` alongside the human-readable `error`
   * string on failure so callers (routes.ts) can switch on `code` instead of
   * string-matching `error` -- a future wording tweak to one of the messages
   * below must not silently change which WorkerErrorCode a caller derives.
   */
  async sendUserMessage(
    sessionId: string,
    workerId: string,
    text: string,
    clientMessageId?: string,
    attachments?: EmbeddedAgentAttachment[],
  ): Promise<SendUserMessageResult> {
    // Slash commands (#1572): only user-typed composer input asks for them
    // (`consoleCommands`, resolved in `deliverUserTurn`) -- sendSystemNotification
    // (below) deliberately never does, since an internal system notification is
    // never a slash command the console should intercept.
    return this.deliverUserTurn(sessionId, workerId, text, { clientMessageId, attachments, consoleCommands: true });
  }

  /**
   * Slash commands (#1572): resolves the worker's current engine (same
   * definition-lookup path `activate()` uses -- `worker.embeddedAgentId` ->
   * `getEmbeddedAgent`) and delegates to the table-driven pure resolver.
   * Returns `null` whenever the worker/definition cannot be resolved here;
   * `deliverUserTurn`'s own admission check is the authoritative place that
   * rejects an undeliverable message, so this method fails open into "not a
   * console command" rather than duplicating that check.
   */
  private resolveConsoleSlashCommand(
    sessionId: string,
    workerId: string,
    text: string,
  ): EmbeddedAgentCommand | null {
    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') return null;
    const definition = this.deps.getEmbeddedAgent(worker.embeddedAgentId);
    if (!definition) return null;
    return resolveConsoleSlashCommandOverride(definition.engine, text);
  }

  /**
   * Compose a system notification's stdin text and persisted-event marker
   * from its structured params -- the pure part of what `sendSystemNotification`
   * does, factored out so the mid-turn queue flush (R3, see
   * {@link handleLoopLine}'s `state: 'idle'` arm) can recompose the SAME
   * template from a queued entry's stored `params`/`opts` at flush time,
   * rather than from a stale pre-composed string captured at enqueue time
   * (which would carry a stale `buildPtyNotificationText` timestamp).
   */
  private composeSystemNotificationTurn(
    params: PtyNotificationParams,
    opts: { replyToSessionId?: string },
  ): { text: string; notification: EmbeddedAgentServerNotification } {
    const text =
      buildPtyNotificationText(params) +
      (opts.replyToSessionId !== undefined ? buildReplyInstructions(opts.replyToSessionId) : '');
    const summary = extractNotificationSummary(params);
    return {
      text,
      notification: { kind: params.kind, ...(summary !== undefined ? { summary } : {}) },
    };
  }

  /**
   * Deliver a system-originated internal notification to the loop as an
   * ordinary user turn, but persist it with a `notification` marker so the
   * client can render it distinctly from a real
   * human/API-caller message. `params` is the structured PTY-notification
   * params type -- composition (buildPtyNotificationText, and
   * buildReplyInstructions when `opts.replyToSessionId` is set) happens
   * internally; callers never hand over a pre-composed string. See
   * SessionManager.sendEmbeddedAgentSystemNotification.
   *
   * R3, mid-turn notification queue: unless `opts.whenBusy` is `'refuse'`, a
   * busy worker does NOT reject this call with TURN_IN_PROGRESS --
   * `deliverUserTurn` is told (via `queueOnBusy`) to park it on the worker's
   * pending-notification queue instead, and this resolves
   * `{ ok: true, queued: true }`. The
   * queued entry is delivered as the next turn on the worker's next
   * `state: 'idle'` event (see {@link handleLoopLine}). A process that takes
   * no more input (see {@link takesNoInput}) queues it too, and the exit
   * handling settles the queue.
   *
   * With `whenBusy: 'refuse'` (a notice the outbox holds in its stored row)
   * nothing is queued: a worker mid-turn, or still holding an inherited
   * queue, answers `TURN_IN_PROGRESS`, and a process that takes no more input
   * answers `STOPPING`. A written one answers with `taken`.
   */
  async sendSystemNotification(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: QueuedNotificationOptions & { whenBusy?: 'refuse' } = {},
  ): Promise<SendUserMessageResult> {
    const { text, notification } = this.composeSystemNotificationTurn(params, opts);
    return this.deliverUserTurn(sessionId, workerId, text, {
      notification,
      ...(opts.whenBusy === 'refuse'
        ? { storedNotice: true as const }
        : { queueOnBusy: { params, opts: { replyToSessionId: opts.replyToSessionId, sourceId: opts.sourceId } } }),
    });
  }

  /**
   * R3: park a notification on the worker's pending queue, dropping the
   * OLDEST entry (with a warning naming its kind) when already at
   * {@link MAX_PENDING_NOTIFICATIONS}. A plain synchronous helper (no
   * `await`) so callers can invoke it from within a synchronous
   * admission section without breaking that section's check-and-set
   * guarantee.
   */
  private enqueuePendingNotification(
    runtime: Runtime,
    workerId: string,
    entry: QueuedNotification,
  ): void {
    if (runtime.pendingNotifications.length >= MAX_PENDING_NOTIFICATIONS) {
      const dropped = runtime.pendingNotifications.shift();
      if (dropped) {
        logger.warn(
          { workerId, droppedKind: dropped.params.kind },
          'Notification queue overflow, dropping oldest',
        );
      }
    }
    runtime.pendingNotifications.push(entry);
  }

  /**
   * R3: deliver the next queued notification (if any) as a fresh turn.
   * Called right after `runtime.turnActive` is cleared on `state: 'idle'` --
   * see {@link handleLoopLine}. Delivers at most ONE entry per call; the
   * next queued entry (if any) waits for the NEXT idle event.
   *
   * Re-queue: `deliverUserTurn` awaits before its admission, so by then the
   * worker can be busy again, or its process can have stopped taking input
   * (see {@link takesNoInput}). In both cases the entry is put back at the
   * head rather than lost.
   *
   * No self-deadlock: the `await this.deliverUserTurn(...)` below only
   * writes the composed notification to the subprocess's stdin and appends
   * the persisted event -- it never reads or waits on the subprocess's
   * stdout, so `handleLoopLine` awaiting this method from within the
   * stdout-line reading loop is never blocked on more stdout arriving.
   */
  private async flushPendingNotification(
    runtime: Runtime,
    sessionId: string,
    workerId: string,
  ): Promise<void> {
    const next = runtime.pendingNotifications.shift();
    if (!next) return;

    const { text, notification } = this.composeSystemNotificationTurn(next.params, next.opts);
    const result = await this.deliverUserTurn(sessionId, workerId, text, { notification });
    if (result.ok) return;

    if (result.code === 'TURN_IN_PROGRESS') {
      logger.warn(
        { sessionId, workerId, kind: next.params.kind },
        'Queued notification re-delivery found the worker busy; re-queuing at head',
      );
      runtime.pendingNotifications.unshift(next);
      return;
    }
    if (result.code === 'STOPPING') {
      // Expected during a stop, hence not a warning.
      logger.info(
        { sessionId, workerId, kind: next.params.kind },
        'Queued notification not delivered to a stopping process; re-queuing at head',
      );
      runtime.pendingNotifications.unshift(next);
      return;
    }
    logger.warn(
      { sessionId, workerId, kind: next.params.kind, code: result.code, error: result.error },
      'Failed to deliver queued notification',
    );
  }

  /**
   * Empty the runtime's queue: inherited entries not yet released come first,
   * then what queued behind them. Over the cap the oldest are dropped.
   */
  private takeQueue(runtime: Runtime): QueuedNotification[] {
    const queued = runtime.pendingNotifications;
    runtime.pendingNotifications = [];
    if (!runtime.holdsInheritedQueue) return queued;
    runtime.holdsInheritedQueue = false;
    const { workerId } = runtime.ctx;
    const inherited = this.heldNotifications.get(workerId)?.entries ?? [];
    this.heldNotifications.delete(workerId);
    const all = [...inherited, ...queued];
    for (const dropped of all.splice(0, Math.max(0, all.length - MAX_PENDING_NOTIFICATIONS))) {
      logger.warn({ workerId, droppedKind: dropped.params.kind }, 'Notification queue overflow, dropping oldest');
    }
    return all;
  }

  /**
   * Move the inherited entries from the holding place into the runtime's queue
   * and start delivering, once the process has reported `ready` AND the
   * activation has completed; the later of the two calls does the work. Never
   * throws: it runs inside the activation's try block.
   */
  private async releaseInheritedQueue(runtime: Runtime): Promise<void> {
    if (!runtime.holdsInheritedQueue || !runtime.readyHandled || !runtime.activationCompleted) return;
    const { sessionId, workerId } = runtime.ctx;
    // A stopping or exited process takes nothing: `handleExit` settles the entries.
    if (takesNoInput(runtime)) return;
    runtime.pendingNotifications = this.takeQueue(runtime);
    // With a turn already active, its `idle` delivers them.
    if (runtime.turnActive) return;
    try {
      await this.flushPendingNotification(runtime, sessionId, workerId);
    } catch (err) {
      logger.warn({ sessionId, workerId, err }, 'Failed to deliver an inherited notification');
    }
  }

  /**
   * Shared admission/write/append logic for both `sendUserMessage` and
   * `sendSystemNotification` (a pure extraction -- no behavior change to the
   * pre-existing sendUserMessage path). Admission is
   * a SYNCHRONOUS check-and-set (before any await) so two concurrent callers
   * cannot double-admit.
   */
  private async deliverUserTurn(
    sessionId: string,
    workerId: string,
    text: string,
    opts: {
      clientMessageId?: string;
      notification?: EmbeddedAgentServerNotification;
      attachments?: EmbeddedAgentAttachment[];
      /**
       * Slash commands (#1572): set ONLY by `sendUserMessage`. A matched
       * command is the WIRE command sent to stdin in place of the ordinary
       * `{ type: 'user-message', ... }` shape -- the PERSISTED `event` below is unaffected and always shows
       * `text` exactly as typed, matching how an `engine`-handled slash
       * command (e.g. claude-sdk's own `/compact`) already looks in the
       * transcript. See `resolveConsoleSlashCommand`.
       */
      consoleCommands?: boolean;
      /**
       * R3: set ONLY by `sendSystemNotification`. When admission finds
       * `runtime.turnActive` true, or a process that takes no more input,
       * park these on the queue instead of returning TURN_IN_PROGRESS or
       * STOPPING. Human `sendUserMessage` never sets this, so it is refused
       * in both cases.
       */
      queueOnBusy?: Omit<QueuedNotification, 'queuedAt'>;
      /**
       * A stored notice: it is not queued, and it must not overtake the
       * inherited entries, so it is refused while they are held. Once written
       * the result carries whether the process took it.
       */
      storedNotice?: true;
    } = {},
  ): Promise<SendUserMessageResult> {
    const failure = await this.ensureDeliverable(sessionId, workerId);
    if (failure !== null) return failure;

    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    const runtime = this.runtimes.get(workerId);

    // Resolved after the wake: it may have ended at a worker with another engine.
    const commandOverride = opts.consoleCommands ? this.resolveConsoleSlashCommand(sessionId, workerId, text) : null;

    // --- synchronous admission (no await before turnActive is set) ---
    if (
      !session ||
      !worker ||
      worker.type !== 'embedded-agent' ||
      worker.subprocess === null ||
      !worker.stdin ||
      !runtime
    ) {
      return { ok: false, code: 'NOT_ACTIVATED', error: 'not activated' };
    }
    const stdin = worker.stdin;
    const noInput = takesNoInput(runtime);
    if (opts.queueOnBusy && (runtime.turnActive || runtime.holdsInheritedQueue || noInput)) {
      this.enqueuePendingNotification(runtime, workerId, {
        ...opts.queueOnBusy,
        queuedAt: new Date().toISOString(),
      });
      return { ok: true, queued: true };
    }
    if (runtime.turnActive || (opts.storedNotice && runtime.holdsInheritedQueue)) {
      return { ok: false, code: 'TURN_IN_PROGRESS', error: 'turn in progress' };
    }
    if (noInput) {
      return { ok: false, code: 'STOPPING', error: AGENT_STOPPING_MESSAGE };
    }
    runtime.turnActive = true;
    // --- end synchronous admission ---

    // Idle eviction: the worker just did something, so the countdown restarts.
    this.touchIdle(workerId);

    const id = crypto.randomUUID();
    // Interrupted-turn parent notification: record which turn is now in
    // flight, so a later mid-turn exit (Site 1 in handleExit) knows which
    // turn it cut off. No await since the admission section above and this
    // point, so this cannot race a concurrent admission.
    runtime.activeTurnId = id;
    // Two separate objects: `command` (stdin, loop protocol -- unchanged
    // shape) and `event` (persisted stream, may carry `clientMessageId` /
    // `notification`). The loop protocol is correlation-agnostic; only the
    // persisted/broadcast event carries the client's correlation id or the
    // notification marker. Do NOT reuse one object for both -- see
    // docs/design/embedded-agent-worker.md.
    // Slash commands (#1572) x attachments (#1587): when `commandOverride` is
    // set, the WIRE command replaces the whole `user-message` shape with a
    // payload-free one (e.g. `{type:'compact'}`) -- no attachments were
    // delivered to the engine. The PERSISTED `event` must mirror that: #1587
    // documents `attachments` on a persisted user-message row as "mirrors the
    // originating command's attachments", and restore re-resolves every
    // persisted row's attachments from that field -- so a `/compact` sent
    // alongside an attachment would otherwise seed a restored conversation
    // with an image the live turn never actually delivered. Scoping
    // `hasAttachments` to `commandOverride === null` keeps both the
    // command (already correct, since `commandOverride` bypasses this
    // entirely) and the event honest about what was actually sent.
    const hasAttachments =
      commandOverride === null && opts.attachments !== undefined && opts.attachments.length > 0;
    const command: EmbeddedAgentCommand =
      commandOverride ??
      {
        v: 1,
        type: 'user-message',
        id,
        text,
        ...(hasAttachments ? { attachments: opts.attachments } : {}),
      };
    const event: EmbeddedAgentServerEvent = {
      v: 1,
      type: 'user-message',
      id,
      text,
      ...(opts.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
      ...(opts.notification !== undefined ? { notification: opts.notification } : {}),
      ...(hasAttachments ? { attachments: opts.attachments } : {}),
    };
    // Forward BEFORE appending: both calls are synchronous (no await between
    // them, nothing else can interleave), so ordering doesn't affect replay
    // stability either way -- but writing first means a WRITE_FAILED never
    // leaves a persisted/broadcast echo for a message the loop never
    // actually received (which would falsely resolve the client's pending
    // send despite the error response).
    try {
      this.writeCommand(stdin, command);
    } catch (err) {
      runtime.turnActive = false;
      runtime.activeTurnId = null;
      logger.warn({ sessionId, workerId, err }, 'Failed to forward user message to embedded-agent stdin');
      return { ok: false, code: 'WRITE_FAILED', error: 'failed to write to subprocess stdin' };
    }
    // No await since the write: no event of this turn can have been read yet.
    let taken: Promise<WrittenNoticeOutcome> | undefined;
    if (opts.storedNotice) {
      taken = new Promise<WrittenNoticeOutcome>((resolve) => {
        runtime.untakenNotice = { id, resolve };
      });
    }
    this.appendEvent(runtime.ctx, event);

    return { ok: true, id, ...(taken ? { taken } : {}) };
  }

  /**
   * Idle eviction, the delivery invariant.
   *
   * This is the SINGLE choke point every input path passes on its way to a
   * worker: `sendUserMessage` and `sendSystemNotification` both delegate to
   * {@link deliverUserTurn}, and WebSocket delivery, inter-session delivery
   * and MCP delivery all end there. It either wakes the worker or fails
   * loudly -- it NEVER silently drops a message.
   *
   * The wake condition is "there is no live subprocess", and it is
   * deliberately NOT gated on an evicted marker. A marker-gated check would
   * only cover the states someone remembered to enumerate; the point of
   * checking the subprocess itself is to make a silent drop unrepresentable
   * for callers that do not exist yet.
   *
   * Returns `null` when delivery may proceed (including when the worker or
   * session is missing -- the caller's existing synchronous admission block
   * reports that, and duplicating its error strings here would let the two
   * drift). Returns a failure result only when a wake was attempted and
   * failed.
   */
  private async ensureDeliverable(
    sessionId: string,
    workerId: string,
  ): Promise<SendUserMessageResult | null> {
    // An eviction that started before this message arrived is still tearing
    // the subprocess down. Delivering into it would echo the message into a
    // transcript that dies with the process, so wait it out first.
    const eviction = this.evictions.get(workerId);
    if (eviction) {
      await eviction;
    }

    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    if (!session || !worker || worker.type !== 'embedded-agent') return null;
    if (worker.subprocess !== null) return null;

    try {
      await this.activate(sessionId, workerId);
      return null;
    } catch (err) {
      if (err instanceof ActivationSupersededError) {
        // A deleted worker is reported by the admission check; a replaced one is asked for again.
        if (!this.hasWorker(sessionId, workerId)) return null;
        return { ok: false, code: 'STOPPING', error: AGENT_STOPPING_MESSAGE };
      }
      // Same classification websocket/routes.ts applies to an activation
      // failure: an EmbeddedAgentActivationError's message is from a curated
      // allowlist and is client-safe; anything else stays server-side.
      const message =
        err instanceof EmbeddedAgentActivationError
          ? err.message
          : GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE;
      logger.warn(
        { sessionId, workerId, err },
        'Failed to wake an embedded-agent worker for message delivery',
      );
      return { ok: false, code: 'NOT_ACTIVATED', error: message };
    }
  }

  /**
   * Idle eviction: (re)start this worker's idle countdown, if it is a worker
   * idle eviction applies to at all.
   *
   * The `ready` guard is load-bearing -- see the `ready` branch of
   * {@link handleLoopLine}. Until an incarnation has reported readiness and
   * discharged its initial-prompt obligation, an expiring countdown could
   * deadlock the stdout reader against an eviction waiting on that same
   * reader.
   */
  private touchIdle(workerId: string): void {
    const runtime = this.runtimes.get(workerId);
    if (!runtime || !runtime.evictable || !runtime.ready) return;
    this.idleEviction.touch(workerId);
  }

  /**
   * Idle eviction commit point: the countdown for `workerId` has elapsed.
   *
   * The countdown was armed at a moment when the worker looked idle, and
   * everything can have changed by the time it fires. So this re-reads the
   * three conditions that make an eviction wrong right now:
   *
   * - `turnActive` -- a worker is NEVER evicted mid-turn. The countdown
   *   simply restarts.
   * - `evicting` -- an eviction is already in flight; a second one would tear
   *   down the incarnation the first one's wake goes on to create.
   * - `shutdownRequested` (R1, #1558) -- a shutdown is ALREADY in flight for
   *   some OTHER reason (restart-all's own deactivate, a manual deactivate,
   *   anything that is not this method). Committing an eviction on top of it
   *   would label the shared exit `'evicted'` and let that caller's
   *   subsequent `activate()` revive the worker this (newer) eviction
   *   believes it just dropped. Unlike the two conditions above, this bails
   *   WITHOUT re-arming the countdown: a worker already being shut down has
   *   no idle time left to count, and whatever incarnation replaces it (if
   *   any) arms its own countdown from its own `ready`.
   *
   * The re-check and the `evicting` write are one synchronous section with no
   * `await` between them, which is what makes "checked idle, then evicted"
   * atomic with respect to a concurrently-admitted turn.
   *
   * If that race were lost, the next activation's `turn-interrupted` marker
   * would eventually describe the killed turn -- but the marker is a backstop
   * for exits nobody chose, NOT the mechanism keeping this one correct.
   *
   * The eviction itself is the ordinary {@link deactivate} path, unchanged
   * and with no kill of its own: the exit observer must cover this exit, and
   * routing through `deactivate` is what guarantees it does.
   */
  private onIdleExpired(workerId: string): void {
    const runtime = this.runtimes.get(workerId);
    // The worker exited between the arm and the fire; nothing to drop.
    if (!runtime) return;
    if (!runtime.evictable) return;
    if (runtime.turnActive || runtime.evicting) {
      this.idleEviction.touch(workerId);
      return;
    }
    if (runtime.shutdownRequested) return;
    runtime.evicting = true;
    const { sessionId } = runtime.ctx;

    logger.info({ sessionId, workerId }, 'Evicting idle embedded-agent worker');

    const p = this.deactivate(sessionId, workerId)
      .catch((err) => {
        // A failed eviction leaves the worker as it was; it must never
        // surface as an unhandled rejection.
        logger.warn({ sessionId, workerId, err }, 'Idle eviction failed');
      })
      .finally(() => {
        // Superseding guard, same shape as `activate()`'s: only clear the
        // slot if it still holds THIS eviction.
        if (this.evictions.get(workerId) === p) {
          this.evictions.delete(workerId);
        }
      });
    this.evictions.set(workerId, p);
  }

  /**
   * Compaction: forward a change to the worker's auto-compaction toggle to a
   * RUNNING subprocess, so the change applies without waiting for the next
   * activation.
   *
   * Deliberately NOT gated on `turnActive`, unlike every other command this
   * service forwards: the loop only reads the flag at the turn boundary, so
   * recording it mid-turn is safe and means the very next boundary already
   * honours it. Gating would silently drop the change for the duration of a
   * long turn -- exactly when a user is most likely to reach for the toggle.
   *
   * Returns `false` when there is no live subprocess to tell. That is not a
   * failure: the durable value is already persisted by the caller and will be
   * read at the next activation. The caller must not surface it as an error.
   */
  forwardAutoCompaction(workerId: string, enabled: boolean): boolean {
    const runtime = this.runtimes.get(workerId);
    const stdin = runtime?.ctx.worker.stdin;
    if (!runtime || !stdin) return false;
    try {
      this.writeCommand(stdin, { v: 1, type: 'set-auto-compaction', enabled });
      return true;
    } catch (err) {
      logger.warn(
        { workerId, err },
        'Failed to forward auto-compaction toggle to embedded-agent stdin',
      );
      return false;
    }
  }

  /**
   * agent-surface.md Phase 3: forward a change to the worker's model /
   * reasoning-effort / context-window override to a RUNNING subprocess, so
   * the change applies without waiting for the next activation.
   *
   * Takes the RESOLVED EFFECTIVE TRIPLE, never the caller's patch: the
   * command is full state every time (see `EmbeddedAgentCommand`'s
   * `set-model-params` doc comment), so the subprocess never merges partial
   * state and never has to know the precedence rules that produced these
   * values.
   *
   * Deliberately NOT gated on `turnActive`, for the same reason
   * `forwardAutoCompaction` above is not: this is a durable configuration
   * write that has already been persisted, and each engine decides for
   * itself when the new values take hold. Gating would silently drop the
   * change for the duration of a long turn -- exactly when a user is most
   * likely to reach for the control.
   *
   * Returns `false` when there is no live subprocess to tell. That is not a
   * failure: the durable value is already persisted by the caller and will be
   * read at the next activation. The caller must not surface it as an error.
   */
  applyModelParams(
    workerId: string,
    params: { model: string; reasoningEffort: string | null; contextWindowTokens: number | null },
  ): boolean {
    const runtime = this.runtimes.get(workerId);
    const stdin = runtime?.ctx.worker.stdin;
    if (!runtime || !stdin) return false;
    try {
      this.writeCommand(stdin, {
        v: 1,
        type: 'set-model-params',
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        contextWindowTokens: params.contextWindowTokens,
      });
      return true;
    } catch (err) {
      logger.warn(
        { workerId, err },
        'Failed to forward model parameters to embedded-agent stdin',
      );
      return false;
    }
  }

  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5
   * D-D "activation never waits"): forward a change to the repository's
   * `.mcp.json` (Project scope) permission set to a RUNNING subprocess, so
   * the change applies without waiting for the next activation.
   *
   * `allowedProjectMcpServers` is the FULL currently-allowed (name, hash)
   * set, never a delta -- the same full-state contract `applyModelParams`
   * documents for `set-model-params`, and the `set-mcp-servers` wire
   * command's own doc comment. Architect ruling (B), 2026-09-21: NO server
   * config crosses this call either -- only names and hashes. The caller
   * (`SessionManager.setMcpServerPermissions`) composes this array the same
   * way `activate`'s own `init` composition does: every currently-`allow`
   * row for the session's repository.
   *
   * `{ ok: true, live: false }` means no live subprocess, not a failure --
   * the durable permission row is already written by the caller before this
   * is invoked, and a dormant worker picks it up at its next activation.
   * `{ ok: true, live: true }` means the command reached the running
   * subprocess. `{ ok: false, error }` is the THIRD, distinct case a plain
   * boolean could not express: a live subprocess existed but the stdin write
   * threw, so the SDK session was never told -- the caller must not treat
   * this the same as the no-runtime case (see
   * {@link ApplyMcpServerPermissionsResult}'s own doc comment).
   *
   * A live write failure must not be silently
   * indistinguishable from a clean apply -- the API response stays HTTP 200
   * either way (the durable decision IS recorded, and that is the truth a
   * dormant/future activation reads), but the failure is made OBSERVABLE by
   * appending a synthetic `mcp-servers-applied` event -- shaped exactly like
   * the engine's own report of the same failure class -- into the worker's
   * persisted stream via the SAME `appendEvent`/fan-out path
   * `handleLoopLine` uses for the engine's genuine reports. This is the one
   * place the server synthesizes an ENGINE-shaped event rather than a
   * `EmbeddedAgentServerEvent`: the engine never got a chance to report
   * `applied: false` itself, because the write that would have carried the
   * command never reached it.
   */
  applyMcpServerPermissions(
    workerId: string,
    allowedProjectMcpServers: Array<{ name: string; hash: string }>,
  ): ApplyMcpServerPermissionsResult {
    const runtime = this.runtimes.get(workerId);
    const stdin = runtime?.ctx.worker.stdin;
    if (!runtime || !stdin) return { ok: true, live: false };
    try {
      this.writeCommand(stdin, {
        v: 1,
        type: 'set-mcp-servers',
        allowedProjectMcpServers,
      });
      return { ok: true, live: true };
    } catch (err) {
      logger.warn(
        { workerId, err },
        'Failed to forward MCP server permissions to embedded-agent stdin',
      );
      this.appendEvent(runtime.ctx, { v: 1, type: 'mcp-servers-applied', applied: false, reason: 'delivery-failed' });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Deliver the session's initialPrompt as this embedded worker's first user
   * message, exactly once, right after the loop reports readiness. Reuses
   * the normal sendUserMessage path (turn admission, transcript append, WS
   * broadcast) so the client renders it as an ordinary user message with no
   * client-side changes. See docs/design/embedded-agent-worker.md "Initial
   * prompt delivery".
   */
  private async maybeDeliverInitialPrompt(ctx: StreamContext): Promise<void> {
    const session = this.deps.getSession(ctx.sessionId);
    if (!session) return;
    if (!hasUndeliveredInitialPrompt(ctx.worker, session)) return;
    const prompt = session.initialPrompt!.trim();
    const result = await this.sendUserMessage(ctx.sessionId, ctx.workerId, prompt);
    if (!result.ok) {
      logger.warn(
        { sessionId: ctx.sessionId, workerId: ctx.workerId, code: result.code },
        'Failed to deliver initial prompt to embedded-agent worker; will retry on next activation',
      );
      return;
    }
    session.initialPromptDelivered = true;
    await this.deps.persistSession(session);
  }

  /**
   * Forward a cancel command (the loop no-ops it while idle). Returns whether it
   * was forwarded.
   */
  cancel(sessionId: string, workerId: string): boolean {
    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent' || worker.subprocess === null || !worker.stdin) {
      return false;
    }
    try {
      this.writeCommand(worker.stdin, { v: 1, type: 'cancel' });
      return true;
    } catch (err) {
      logger.warn({ sessionId, workerId, err }, 'Failed to forward cancel to embedded-agent stdin');
      return false;
    }
  }

  /**
   * Whether the worker has a process that no deactivation is stopping. A loop
   * told to shut down cancels its turn and still reports that turn's `idle`
   * before it exits.
   */
  isServing(sessionId: string, workerId: string): boolean {
    const worker = this.deps.getSession(sessionId)?.workers.get(workerId);
    if (worker?.type !== 'embedded-agent' || worker.subprocess === null) return false;
    return !(this.runtimes.get(workerId)?.shutdownRequested ?? false);
  }

  /**
   * Gracefully deactivate: request shutdown, then escalate SIGTERM -> SIGKILL on
   * the configured timeouts. Resolves only after the exit observer's cleanup
   * (exited event append, token revocation) has run.
   */
  async deactivate(sessionId: string, workerId: string): Promise<void> {
    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') return;
    const pending = this.activations.get(workerId);
    const start = pending?.worker === worker ? pending.start : undefined;
    // A start that has not sent `init` gives way. It is not waited for, so a pause never hangs on it.
    if (start && (worker.subprocess === null || start.unsentToken !== undefined)) {
      start.stopAsked = true;
      this.activations.delete(workerId);
    }
    if (worker.subprocess === null) return;
    const runtime = this.runtimes.get(workerId);
    const subprocess = worker.subprocess;

    if (runtime) {
      runtime.shutdownRequested = true;
    }

    if (worker.stdin) {
      try {
        this.writeCommand(worker.stdin, { v: 1, type: 'shutdown' });
      } catch (err) {
        logger.debug({ sessionId, workerId, err }, 'Shutdown command write failed (subprocess may be exiting)');
      }
    }

    let alive = !(await this.raceExit(subprocess, this.shutdownGraceMs));
    if (alive) {
      logger.info({ sessionId, workerId }, 'Embedded-agent did not exit on shutdown; sending SIGTERM');
      this.safeKill(subprocess, 15);
      alive = !(await this.raceExit(subprocess, this.sigtermTimeoutMs));
      if (alive) {
        logger.warn({ sessionId, workerId }, 'Embedded-agent did not exit on SIGTERM; sending SIGKILL');
        this.safeKill(subprocess, 9);
      }
    }

    // No exit observer exists before `init`, so this stop releases what the start would otherwise leave.
    if (start?.unsentToken !== undefined) {
      this.deps.mcpTokenRegistry.revoke(start.unsentToken);
      this.releaseSubprocess(worker, subprocess);
    }

    if (runtime) {
      // Ensure the exit observer's cleanup (exited event, token revoke, persist)
      // completed before returning so downstream output cleanup runs after.
      await runtime.exitSettled;
    }

    // Put the exit observer's rows on disk before returning, so a following
    // activate (or any reset) cannot discard them while they are only buffered.
    await this.deps.workerOutputFileManager.forceFlush(sessionId, workerId);
  }

  /**
   * Bulk-restart entry point for {@link SessionManager.restartAllAgentWorkers}
   * (#1558): restart this worker if, and only if, it is genuinely active --
   * as ONE atomic classify-and-initiate operation inside this service,
   * rather than a caller-side check followed by a separately-timed act.
   *
   * Two interleavings used to let restart-all revive a worker idle eviction
   * had already committed to stopping:
   *
   * 1. A caller reads "not evicting" and then calls `deactivate()` then
   *    `activate()` as separate steps; an eviction can commit in the gap
   *    between the read and the act. Closed HERE: the reads of
   *    `worker.subprocess` and `runtime.evicting`, and the call to
   *    `deactivate()` below, sit in one synchronous section with no `await`
   *    between them -- mirroring {@link onIdleExpired}'s own atomic
   *    check-and-set -- so nothing can interleave an eviction's commit point
   *    between the classification and the initiation.
   * 2. This worker's OWN deactivate (this caller's, or any other caller's)
   *    is already in flight when the idle countdown independently elapses.
   *    `onIdleExpired` used to see `turnActive` and `evicting` both false and
   *    commit its OWN eviction on top of the shutdown already underway,
   *    labelling the shared exit `'evicted'` -- and this caller's subsequent
   *    `activate()` would then revive the worker that (newer) eviction
   *    believed it had just dropped. Closed by R1 in `onIdleExpired`, which
   *    also bails on `runtime.shutdownRequested`.
   *
   * {@link activateAfterEviction}'s own eviction wait (R3) is belt for this
   * method's braces: it makes "don't revive a worker whose latest decision
   * is stop" hold for ANY caller of `activate`, not only this one.
   */
  async restartIfActive(sessionId: string, workerId: string): Promise<'restarted' | 'skipped'> {
    const session = this.deps.getSession(sessionId);
    const worker = session?.workers.get(workerId);
    const runtime = this.runtimes.get(workerId);
    if (!worker || worker.type !== 'embedded-agent' || worker.subprocess === null || (runtime?.evicting ?? false)) {
      return 'skipped';
    }
    await this.deactivate(sessionId, workerId);
    try {
      await this.activate(sessionId, workerId);
    } catch (err) {
      // Deleted meanwhile: there is nothing left to restart.
      if (err instanceof ActivationSupersededError) return 'skipped';
      throw err;
    }
    return 'restarted';
  }

  // ========== Internals ==========

  /** Clear the worker's process fields, unless a later start has put its own process there. */
  private releaseSubprocess(worker: InternalEmbeddedAgentWorker, subprocess: PipedSubprocess): void {
    if (worker.subprocess !== subprocess) return;
    this.endStdinSafely(worker.stdin);
    worker.subprocess = null;
    worker.stdin = null;
  }

  /** Serialize a command as a single NDJSON line and flush it to stdin. */
  private writeCommand(stdin: FileSink, command: EmbeddedAgentCommand): void {
    stdin.write(`${JSON.stringify(command)}\n`);
    stdin.flush();
  }

  /**
   * Append an already-serialized NDJSON line to the worker output stream and fan
   * it out to every attached connection ((a)+(b) in the spec).
   */
  private appendLine(ctx: StreamContext, line: string): void {
    const { worker, sessionId, workerId, resolver } = ctx;
    const data = `${line}\n`;
    worker.outputOffset += Buffer.byteLength(data, 'utf-8');
    this.deps.workerOutputFileManager.bufferOutput(sessionId, workerId, data, resolver, worker.epoch);
    const snapshot = Array.from(worker.connectionCallbacks.values());
    for (const cb of snapshot) {
      cb.onData(data, worker.outputOffset, worker.epoch);
    }
  }

  /**
   * Append a server-authored event object to the persisted stream. Also
   * accepts the ENGINE-shaped `mcp-servers-applied` event for the one case
   * where the SERVER synthesizes it: a live `applyMcpServerPermissions`
   * whose stdin write THREW, so the engine itself never got the chance to
   * report `applied: false` -- see `applyMcpServerPermissions`'s catch
   * block. This is a deliberately narrow widening (one named `Extract`, not
   * the full `EmbeddedAgentEvent` union): every OTHER engine-authored event
   * still reaches the stream only via `handleLoopLine`'s raw-line append.
   */
  private appendEvent(
    ctx: StreamContext,
    event: EmbeddedAgentServerEvent | Extract<EmbeddedAgentEvent, { type: 'mcp-servers-applied' }>,
  ): void {
    this.appendLine(ctx, JSON.stringify(event));
  }

  /**
   * Transcript Restore (#1123 success / #1205 completion / #1449 failure):
   * poke every currently-attached connection's `onRestoreInfo` callback.
   * Shared by the fast-path push (right after a restore attempt -- success
   * OR failure -- before the subprocess spawns), the completion push (once a
   * SUCCESSFUL incarnation's `ready` event fires), and the resume-correction
   * push (either member, `sdkResumed` corrected downward) -- `cb.onRestoreInfo`
   * re-derives its payload from `getRestoreInfo()` at send time (see
   * routes.ts), so the argument passed here only needs to satisfy the
   * callback's declared parameter type.
   */
  private pushRestoreInfoToConnections(worker: InternalEmbeddedAgentWorker, info: RestoreInfo): void {
    const snapshot = Array.from(worker.connectionCallbacks.values());
    for (const cb of snapshot) {
      cb.onRestoreInfo?.(info);
    }
  }

  /** Fire activity-change side channels (per-connection + global). */
  private broadcastActivity(ctx: StreamContext, state: AgentActivityState): void {
    const snapshot = Array.from(ctx.worker.connectionCallbacks.values());
    for (const cb of snapshot) {
      cb.onActivityChange?.(state);
    }
    this.deps.getGlobalActivityCallback()?.(ctx.sessionId, ctx.workerId, state);
  }

  private async readStdout(runtime: Runtime, subprocess: PipedSubprocess): Promise<void> {
    const { ctx } = runtime;
    const splitter = new NdjsonLineSplitter({ maxLineBytes: MAX_LINE_BYTES });
    const decoder = new TextDecoder();
    const reader = subprocess.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (!text) continue;
        const result = splitter.push(text);
        if (result.oversized) {
          logger.warn(
            { sessionId: ctx.sessionId, workerId: ctx.workerId },
            'Oversized NDJSON line from embedded-agent loop; killing subprocess (protocol violation)',
          );
          this.safeKill(subprocess, 9);
          return;
        }
        for (const line of result.lines) {
          if (line.length === 0) continue;
          // A rejected handler must not end the reader. A side effect
          // inside `handleLoopLine` (a DB persist, etc.) rejecting is a
          // runtime fault in THIS event's handling, not a protocol
          // violation -- it must never reach `handleParseFailure` or touch
          // `runtime.consecutiveParseFailures` (that counter is reserved for
          // genuine NDJSON corruption), and it must never end this loop: the
          // incarnation's subprocess is still alive and every later line
          // still needs a reader, or the worker looks alive while nothing
          // about it responds ever again. `type` is derived only inside the
          // catch, from a second, self-guarded re-parse of the same line --
          // the success path pays no extra parsing cost for it.
          try {
            await this.handleLoopLine(runtime, subprocess, line);
          } catch (err) {
            let type: string | undefined;
            try {
              const reparsed: unknown = JSON.parse(line);
              const candidate =
                typeof reparsed === 'object' && reparsed !== null ? (reparsed as { type?: unknown }).type : undefined;
              type = typeof candidate === 'string' ? candidate : undefined;
            } catch {
              type = undefined;
            }
            logger.warn(
              { sessionId: ctx.sessionId, workerId: ctx.workerId, type, err },
              'Embedded-agent event handler failed; line skipped, reader continues',
            );
          }
        }
      }
    } catch (err) {
      if (runtime.exitObserved) {
        logger.debug({ sessionId: ctx.sessionId, workerId: ctx.workerId, err }, 'Embedded-agent stdout stream ended');
      } else {
        // The exit observer's `.then` callback (whose first statement
        // sets `exitObserved`) has not run yet by this reckoning, so the
        // incarnation is still alive from the reader's point of view -- a
        // stream error here is worth a WARN rather than folding into the
        // ordinary quiet DEBUG close. Best-effort ordering only: a stream
        // error racing the exit callback within the same tick can still
        // produce this WARN once even though the process was already
        // exiting; that is an acceptable false positive, not a bug.
        logger.warn(
          { sessionId: ctx.sessionId, workerId: ctx.workerId, err },
          'Embedded-agent stdout stream ended while the incarnation is still alive',
        );
      }
    }
  }

  private async readStderr(runtime: Runtime, subprocess: PipedSubprocess): Promise<void> {
    const { ctx } = runtime;
    const decoder = new TextDecoder();
    const reader = subprocess.stderr.getReader();
    let unfinishedLine = '';
    let versionLogged = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (!text) continue;
        if (!versionLogged) {
          const lines = (unfinishedLine + text).split('\n');
          unfinishedLine = (lines.pop() ?? '').slice(0, VERSION_LINE_BUFFER_CAP);
          const versions = lines.map(parseClaudeCodeVersionLine).find((parsed) => parsed !== null);
          if (versions) {
            versionLogged = true;
            logger.info(
              { sessionId: ctx.sessionId, workerId: ctx.workerId, ...versions },
              CLAUDE_CODE_VERSION_LOG_MESSAGE,
            );
          }
        }
        runtime.stderrTail = (runtime.stderrTail + text).slice(-STDERR_TAIL_CAP);
        logger.debug(
          { sessionId: ctx.sessionId, workerId: ctx.workerId, stderr: text.slice(0, STDERR_LOG_CAP) },
          'Embedded-agent stderr',
        );
      }
    } catch (err) {
      // Same alive-vs-exited level split as `readStdout`'s outer
      // catch, for the same reason -- see its comment.
      if (runtime.exitObserved) {
        logger.debug({ sessionId: ctx.sessionId, workerId: ctx.workerId, err }, 'Embedded-agent stderr stream ended');
      } else {
        logger.warn(
          { sessionId: ctx.sessionId, workerId: ctx.workerId, err },
          'Embedded-agent stderr stream ended while the incarnation is still alive',
        );
      }
    }
  }

  private async handleLoopLine(runtime: Runtime, subprocess: PipedSubprocess, line: string): Promise<void> {
    const { ctx } = runtime;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Unparseable line: genuine protocol corruption → counts toward the strike counter.
      this.handleParseFailure(runtime, subprocess);
      return;
    }

    // Forward-compat: a parseable object whose `type` this build does not
    // recognize is a version-skew event (newer/older loop). Skip + log WITHOUT
    // incrementing the strike counter — it is not corruption. A recognized type
    // that then fails its own schema shape IS corruption (handled below).
    const parsedType =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { type?: unknown }).type
        : undefined;
    // Server-only events end here: logged, never appended to the worker output
    // file and never fanned out.
    if (typeof parsedType === 'string' && SERVER_ONLY_EVENT_TYPES.has(parsedType)) {
      const serverOnly = v.safeParse(EmbeddedAgentServerOnlyEventSchema, parsed);
      if (!serverOnly.success) {
        this.handleParseFailure(runtime, subprocess);
        return;
      }
      runtime.consecutiveParseFailures = 0;
      this.logCredentialSource(runtime, serverOnly.output);
      return;
    }
    if (typeof parsedType !== 'string' || !KNOWN_EVENT_TYPES.has(parsedType)) {
      logger.debug(
        { sessionId: ctx.sessionId, workerId: ctx.workerId, type: parsedType },
        'Skipping embedded-agent event with unrecognized type (forward-compat)',
      );
      return;
    }

    const result = v.safeParse(EmbeddedAgentEventSchema, parsed);
    if (!result.success) {
      // Recognized type but shape-invalid: genuine corruption (same-deployment
      // version parity) → counts toward the strike counter.
      this.handleParseFailure(runtime, subprocess);
      return;
    }
    runtime.consecutiveParseFailures = 0;
    const event = result.output;

    // A stop cancels the running turn (`turn-error`, then `idle`): after the request neither shows that
    // the agent acted on the notice.
    if (!runtime.shutdownRequested && 'turnId' in event && event.turnId === runtime.untakenNotice?.id) {
      settleUntakenNotice(runtime, 'taken');
    }

    // (a)+(b): append the raw line and fan out.
    this.appendLine(ctx, line);

    // Window-declaration drift: feed the definition's observation register.
    // Only a worker whose effective window IS the definition's declaration
    // (`worker.model === null`, the same rule `resolveEffectiveContextWindow`
    // applies) is evidence about the definition; a worker with a model
    // override produces evidence about its override and is not recorded.
    if (ctx.worker.model === null) {
      if (event.type === 'context-compacted' && event.providerStatedWindowTokens !== undefined) {
        this.deps.recordWindowObservation(ctx.worker.embeddedAgentId, {
          kind: 'providerStated',
          tokens: event.providerStatedWindowTokens,
        });
      } else if (event.type === 'context-usage' && event.appearsClamped === true) {
        this.deps.recordWindowObservation(ctx.worker.embeddedAgentId, { kind: 'apparentClamp' });
      }
    }

    // (c): side-channel activity state.
    if (event.type === 'state') {
      ctx.worker.activityState = event.state;
      this.broadcastActivity(ctx, event.state);
      // The process reads no command until it reports `ready`, so an `idle`
      // before that (the restore-boundary compaction's) ends no turn: a
      // message already written to it has not run.
      if (event.state === 'idle' && runtime.readyHandled) {
        // A turn that ended without an event of its own (a throw) was still run.
        if (!runtime.shutdownRequested) settleUntakenNotice(runtime, 'taken');
        runtime.turnActive = false;
        runtime.activeTurnId = null;
        // Ending a fatal chain: a turn that reached its own end is the engine
        // demonstrating it still round-trips. An errored
        // turn counts -- `turn-error` is followed by `idle` and still proves
        // the loop is alive; what the bound guards against is a cause so
        // persistent that no turn completes at all.
        this.fatalChainReplacementSpent.delete(ctx.workerId);
        // R3, mid-turn notification queue: deliver ONE queued notification
        // (if any) as the next turn now that this one has ended. Sets
        // `turnActive` back to true when it delivers.
        // A stopping loop reports `idle` for the turn it cancels: nothing is
        // written into it, and the queue is left for `handleExit`.
        if (!runtime.shutdownRequested && !runtime.holdsInheritedQueue) {
          await this.flushPendingNotification(runtime, ctx.sessionId, ctx.workerId);
        }
        // Still free after that step: a notice refused while this turn ran can go now.
        if (!runtime.turnActive && !runtime.shutdownRequested) {
          try {
            this.deps.onWorkerIdle(ctx.sessionId, ctx.workerId);
          } catch (err) {
            logger.warn({ sessionId: ctx.sessionId, workerId: ctx.workerId, err }, 'The worker-idle callback threw');
          }
        }
      }
      // Idle eviction: any state report is the worker being alive, so the
      // countdown restarts on all of them -- not only on `idle`. A long
      // `active` stretch must not accumulate toward an eviction it would then
      // have to refuse at the commit point.
      this.touchIdle(ctx.workerId);
    }

    // (d): deliver the session's initialPrompt as this worker's first user
    // message, exactly once, right after the loop reports readiness.
    if (event.type === 'ready') {
      try {
        await this.maybeDeliverInitialPrompt(ctx);
      } finally {
        runtime.readyHandled = true;
        // Inherited notifications go after the initial prompt.
        if (runtime.holdsInheritedQueue) await this.releaseInheritedQueue(runtime);
      }

      // Transcript Restore completion (#1205): a successful restore leaves
      // the epoch unchanged, so the client can't tell "still restoring" from
      // "restore delivered, new incarnation ready" from epoch alone. Flip
      // `completed` and re-push once this incarnation is actually ready.
      // Guarded on `completed === false` so a duplicate `ready` (should never
      // happen, but the guard makes it a safe no-op) doesn't double-push.
      // `failed !== true` (#1449): the failure member has no `completed`
      // field -- a later `ready` on a failed-restore incarnation must not
      // touch or re-push `restoreInfo` at all.
      if (runtime.restoreInfo !== null && runtime.restoreInfo.failed !== true && runtime.restoreInfo.completed === false) {
        runtime.restoreInfo = { ...runtime.restoreInfo, completed: true };
        this.pushRestoreInfoToConnections(ctx.worker, runtime.restoreInfo);
      }

      // Idle eviction: the countdown is armed HERE, and not one line earlier,
      // and the delay is structural rather than arbitrary.
      //
      // `maybeDeliverInitialPrompt` above calls into the delivery path from
      // INSIDE the stdout reader. The delivery choke point awaits any
      // in-flight eviction; an eviction awaits `deactivate` -> `exitSettled`
      // -> `streamsDone` -> that same reader. So a countdown armed before
      // this point could fire while the reader is still inside the initial
      // prompt, and the reader would end up awaiting an eviction that is
      // waiting on the reader. A millisecond-scale threshold makes that
      // trivially reachable, and it is the same deadlock shape the
      // refused-resume recovery hit (see
      // `replaceIncarnationAfterRefusedResume`).
      //
      // Arming only once the incarnation is ready AND its initial-prompt
      // obligation is discharged removes the window structurally instead of
      // by timing luck. `touchIdle`'s `!ready` guard is what enforces it for
      // every other arm site, whatever order the engine emits its events in.
      runtime.ready = true;
      this.touchIdle(ctx.workerId);
      try {
        this.deps.onWorkerReady(ctx.sessionId, ctx.workerId);
      } catch (err) {
        logger.warn({ sessionId: ctx.sessionId, workerId: ctx.workerId, err }, 'The worker-ready callback threw');
      }
    }

    // (e): SDK engine only -- persist the worker's CURRENT SDK session id.
    // Emitted on activation and on every future SDK-session replacement
    // (a future re-session); last-write-wins. Persisted
    // immediately per-event rather than batched: this event fires rarely
    // (activation, and later occasional reseed), unlike a chatty streaming
    // event, so inline persistence (mirroring maybeDeliverInitialPrompt's
    // fetch-and-persist shape) is the right-sized choice for Phase 1. See
    // docs/design/embedded-agent-sdk-engine.md §4 "Process lifetime" row.
    if (event.type === 'sdk-session-id') {
      // Transcript Restore, R1 (PS5 belt): before overwriting, check whether
      // the session we asked to resume is the one that came back. A
      // successful resume reports the id it was asked for, so a DIFFERENT id
      // means the SDK quietly started fresh. That is not a shape the SDK
      // exhibits today -- a refused resume produces no `system:init` at all,
      // which the subprocess reports as `sdk-resume-failed` instead -- so
      // this arm is a guard against a future SDK changing that, not a path
      // production reaches. It must run BEFORE the assignment: afterwards
      // the requested id is gone.
      if (runtime.requestedResumeId !== null && runtime.requestedResumeId !== event.sdkSessionId) {
        logger.warn(
          { sessionId: ctx.sessionId, workerId: ctx.workerId, requested: runtime.requestedResumeId, reported: event.sdkSessionId },
          'SDK reported a different session id than the one it was asked to resume; treating the resume as failed (PS5)',
        );
        this.markResumeNotResumed(runtime);
      }
      runtime.requestedResumeId = null;
      ctx.worker.sdkSessionId = event.sdkSessionId;
      const session = this.deps.getSession(ctx.sessionId);
      if (session) {
        await this.deps.persistSession(session);
      }
    }

    // (e2) epic #1636 Phase 5 PR-2/PR-3a (docs/design/embedded-agent-sdk-engine.md
    // §4.5): the claude-sdk engine's own discovery of its
    // project `.mcp.json` fired. Per §4.5 D-D, discovery may report up to
    // three times per activation -- but a plain last-write-wins replacement
    // over `ctx.worker.mcpServers` is WRONG: forms (b)/(c) (`system:init` /
    // a live `setMcpServers` read) never carry `hash`/`decision` on ANY
    // entry, project-scope included (`emitMcpServersDiscovered`'s own doc
    // comment states this explicitly), so a later arrival of either form
    // would silently erase the `hash`/`decision` pair a still-`pending`
    // project server needs for `set_mcp_server_permission` to find it
    // (`resolvePermissionDecisions` matches by `(name, hash)`).
    //
    // The merge below: form (a) (`runtime.projectDiscovery`, populated once
    // below and never again this incarnation) is the FALLBACK decision for
    // a project-scope row, but this repository's DURABLE record (both
    // `allow` and `deny` rows, re-read from `listByScope` on every
    // arrival) is authoritative whenever a row exists for the SAME
    // `(name, hash)` key. This is load-bearing, not merely a deny-only
    // override: `SessionManager.setMcpServerPermissions` patches
    // `worker.mcpServers` directly the instant a live `allow` lands, but
    // `runtime.projectDiscovery` (this handler's own snapshot) is NEVER
    // told about that -- so the very next `mcp-servers-discovered` event
    // (form (c), fired right after the live `setMcpServers` call this same
    // permission triggered) would otherwise rebuild from the STALE
    // `'pending'` reading and silently revert a server the caller just
    // approved back to `'pending'` (with a self-contradictory
    // `status: 'connected'` alongside it) -- see this PR's own
    // CHANGES-REQUESTED review, "live allow reverts to pending on the next
    // discovered event". The subprocess itself never emits `'allowed'` or
    // `'denied'` for a NOT-YET-durable decision, so re-reading the
    // repository on every arrival is the only way this handler's own
    // rebuild can reflect a decision recorded after the incarnation's form
    // (a) snapshot was taken. The LATEST arrival (this event, whichever
    // form it is) remains authoritative for `status` on any row it names,
    // and fully REPLACES every non-project row
    // (`reserved`/`user`/`local`/`connector`), matching the previous
    // last-write-wins contract for exactly those rows.
    if (event.type === 'mcp-servers-discovered') {
      const session = this.deps.getSession(ctx.sessionId);
      let permissionRows: Awaited<ReturnType<McpServerPermissionRepository['listByScope']>>;
      if (session !== undefined) {
        // CodeRabbit MAJOR / Architect ruling: a transient DB read failure
        // here must not kill the incarnation. Catch locally, WARN, and skip
        // the REBUILD for THIS event only -- `ctx.worker.mcpServers` stays
        // exactly as it was before this event arrived. The record is
        // re-read on the very next discovered event (form (c) after any
        // live apply, form (b) on the next activation), so the state
        // self-heals with nothing fabricated in between. This mirrors the
        // §4.5 D-E wall's own fail-closed direction for an unreadable
        // `~/.claude.json`: "unreadable record" means "no new claim", never
        // a reason to tear down a live turn (which killing would do, by
        // converting a read hiccup into a lost turn and a restart).
        try {
          const scope = await resolveMcpPermissionScope(session);
          permissionRows = await this.deps.mcpServerPermissionRepository.listByScope(scope);
        } catch (err) {
          logger.warn(
            { sessionId: ctx.sessionId, workerId: ctx.workerId, err },
            'Failed to load MCP server permission records; skipping this discovered event (worker.mcpServers unchanged, next event retries)',
          );
          return;
        }
      } else {
        permissionRows = [];
      }
      const decisionByKey = new Map(
        permissionRows.map((row) => [
          `${row.serverName}\u0000${row.configHash}`,
          row.decision === 'allow' ? ('allowed' as const) : ('denied' as const),
        ]),
      );

      // Form (a) detection: `main.ts`'s activation-time discovery reports
      // EVERY entry as `scope: 'project'` with `decision` always set (even
      // `'invalid'`); `emitMcpServersDiscovered` (forms (b)/(c)) never sets
      // `decision` on any entry. "every entry is project-scope with a
      // defined decision" is therefore an unambiguous form (a) signal --
      // deliberately NOT a `hash`-presence check, since form (a) itself
      // omits `hash` for a `decision: 'invalid'` entry (see
      // `DiscoveredMcpServer`'s own doc comment: "hash: '' only when
      // invalid").
      const isFormA =
        event.servers.length > 0 &&
        event.servers.every((entry) => entry.scope === 'project' && entry.decision !== undefined);
      if (isFormA) {
        const discovery = new Map<
          string,
          { hash: string; decision: 'allowed' | 'pending' | 'rejected-reserved' | 'invalid' }
        >();
        for (const entry of event.servers) {
          // `entry.decision` is guaranteed defined by `isFormA` above;
          // `entry.hash` defaults to '' for an `'invalid'` entry, mirroring
          // `DiscoveredMcpServer`'s own "hash: '' only when invalid" pre-wire
          // representation (main.ts omits the wire `hash` key in that case).
          discovery.set(entry.name, { hash: entry.hash ?? '', decision: entry.decision! });
        }
        runtime.projectDiscovery = discovery;
      }

      if (runtime.projectDiscovery !== null) {
        const projectDiscovery = runtime.projectDiscovery;
        const liveByName = new Map(event.servers.map((entry) => [entry.name, entry]));
        const projectRows = Array.from(projectDiscovery.entries()).map(([name, { hash, decision }]) => {
          const key = `${name}\u0000${hash}`;
          const finalDecision = decisionByKey.get(key) ?? decision;
          const status = liveByName.get(name)?.status;
          return {
            name,
            scope: 'project' as const,
            // Empty string is discovery's own "invalid, no computable hash"
            // sentinel (see above) -- omit the key entirely to match the
            // worker-state contract ("hash is absent only for an entry the
            // loader could not normalize at all").
            ...(hash !== '' ? { hash } : {}),
            decision: finalDecision,
            ...(status !== undefined ? { status } : {}),
          };
        });
        const nonProjectRows = event.servers
          .filter((entry) => entry.scope !== 'project')
          .map((entry) => ({
            name: entry.name,
            scope: entry.scope,
            ...(entry.hash !== undefined ? { hash: entry.hash } : {}),
            ...(entry.decision !== undefined ? { decision: entry.decision } : {}),
            ...(entry.status !== undefined ? { status: entry.status } : {}),
          }));
        ctx.worker.mcpServers = [...projectRows, ...nonProjectRows];
      } else {
        // Defensive fallback: no form (a) discovery has landed yet for this
        // incarnation. Should not happen in production -- `main.ts` always
        // emits form (a) before `createSdkEngine` even constructs the
        // engine -- but falls back to the previous (pre-merge) behavior
        // rather than leaving `ctx.worker.mcpServers` stale.
        ctx.worker.mcpServers = event.servers.map((entry) => {
          const key = entry.hash !== undefined ? `${entry.name}\u0000${entry.hash}` : undefined;
          const decision = (key !== undefined ? decisionByKey.get(key) : undefined) ?? entry.decision;
          return {
            name: entry.name,
            scope: entry.scope,
            ...(entry.hash !== undefined ? { hash: entry.hash } : {}),
            ...(decision !== undefined ? { decision } : {}),
            ...(entry.status !== undefined ? { status: entry.status } : {}),
          };
        });
      }

      if (session) {
        await this.deps.persistSession(session);
        this.deps.onSessionUpdated(session);
      }
    }

    // (f) Transcript Restore, R1: the subprocess could not resume the
    // session it was given.
    if (event.type === 'sdk-resume-failed') {
      await this.handleResumeFailed(runtime, event.requestedSdkSessionId, event.reason);
    }

    // (g) #1414: the engine is reporting its own death.
    if (event.type === 'fatal') {
      this.handleEngineFatal(runtime);
    }
  }

  /**
   * #1414: route an engine `fatal` into an observed death, and replace the
   * incarnation once per fatal chain.
   *
   * The wedge this closes: on `claude-sdk` the engine dies inside a harness
   * that stays alive, so no exit reaches the exit observer. `turnActive` is
   * never cleared, the MCP token is never revoked, and every later message is
   * refused with `TURN_IN_PROGRESS` forever while the worker looks healthy
   * from every surface the client can see.
   *
   * **This method clears nothing itself.** It routes the incarnation into
   * `deactivate`, whose exit the observer covers, and the observer's single
   * existing choke point collects both dangling obligations (`turnActive`,
   * `revokeByWorker`) exactly as it does for an ordinary death.
   *
   * The property being preserved is about TURN-ENDING writers, of which there
   * are two: the `state: 'idle'` arm and the exit observer. `deliverUserTurn`
   * assigns the flag in two more places, and neither is a counterexample --
   * the optimistic set at admission, and the rollback in its `writeCommand`
   * catch, which undoes that set for a message the subprocess never received,
   * so no turn ever began. A genuine third turn-ending writer here is what
   * would break the property that made this bug findable at all.
   *
   * Ordering, stated: the incarnation's own `fatal` has ALREADY been appended
   * and fanned out by the time this runs (the append is unconditional, above)
   * and the replacement runs after it. An unfinished turn's user-facing
   * marker is the `turn-interrupted` row the FRESH incarnation appends from
   * `findInterruptedTurnId` -- so it lands after the replacement, not before.
   * No `turn-error` is synthesized here: it would close the turn for
   * `findInterruptedTurnId`, whose terminal set includes `turn-error`, and
   * make that marker structurally unreachable for the one turn it describes.
   */
  private handleEngineFatal(runtime: Runtime): void {
    const { sessionId, workerId } = runtime.ctx;
    if (!runtime.fatalRoutedToReplacement) return;
    if (runtime.fatalReplacementStarted) return;
    // A shutdown is already in flight for this incarnation, so its death is
    // going to be observed by the path that requested it. Replacing here would
    // revive a worker somebody deliberately took down -- `deactivate` sets this
    // flag synchronously, before the shutdown command is even written, so a
    // fatal emitted while the engine is being torn down (the escalation kills
    // the SDK's child, and the transport throw beats the harness's own exit)
    // lands after the flag rather than racing it.
    if (runtime.shutdownRequested) {
      logger.debug(
        { sessionId, workerId },
        'Embedded-agent engine reported fatal during a requested shutdown; leaving it to the shutdown path',
      );
      return;
    }
    runtime.fatalReplacementStarted = true;

    // Crash-loop bound. A persistent cause (a bad definition, an
    // unauthenticated CLI) would otherwise loop fatal -> respawn -> fatal
    // forever, which is worse than the brick: the second fatal in a chain
    // tears the worker down and leaves it visibly `exited` instead.
    const respawn = !this.fatalChainReplacementSpent.has(workerId);
    if (respawn) {
      this.fatalChainReplacementSpent.add(workerId);
    }
    logger.warn(
      { sessionId, workerId, respawn },
      respawn
        ? 'Embedded-agent engine reported fatal; replacing the incarnation'
        : 'Embedded-agent engine reported fatal again in the same chain; tearing it down without a replacement',
    );

    // DETACHED, for the same load-bearing reason as the refused-resume
    // recovery above: this runs inside the stdout reader's own loop, and
    // `deactivate` awaits `runtime.exitSettled` -> `runtime.streamsDone` ->
    // that same reader. Awaiting here deadlocks the reader against itself and
    // hangs the worker this exists to rescue.
    void this.collectFatalIncarnation(sessionId, workerId, respawn);
  }

  /**
   * #1414: tear the fatal incarnation down through `deactivate` -- the path
   * the exit observer covers -- and start a fresh one unless the chain's one
   * replacement is already spent.
   *
   * Separate from {@link handleEngineFatal} solely so the deadlock its
   * caller's comment describes is impossible to reintroduce by adding an
   * `await`: this function is never called from inside the stream reader.
   *
   * Deliberately NOT merged with {@link replaceIncarnationAfterRefusedResume},
   * whose shape this reuses. What the two share is a two-call sequence; what
   * they do not share is the policy around it -- a refused resume always
   * replaces exactly once by construction (the failure cannot recur, because
   * the id that failed is cleared), whereas a fatal can recur indefinitely and
   * so carries the chain bound and the leave-it-exited branch. Folding both
   * into one parameterized method would put two policies behind one
   * conditional to save six lines.
   *
   * The teardown runs in BOTH cases. Skipping it when the bound is reached
   * would leave the second-fatal worker in the exact dead-but-unobserved
   * state this Issue is about, only now permanently -- "visibly dead" is what
   * the bound promises, and only the observed exit delivers it.
   */
  private async collectFatalIncarnation(sessionId: string, workerId: string, respawn: boolean): Promise<void> {
    try {
      await this.deactivate(sessionId, workerId);
      if (!respawn) {
        logger.warn(
          { sessionId, workerId },
          'Embedded-agent worker left deactivated after a repeated fatal; it stays exited until it is activated again',
        );
        return;
      }
      await this.activate(sessionId, workerId);
      logger.info({ sessionId, workerId }, 'Replaced embedded-agent incarnation after an engine fatal');
    } catch (err) {
      if (err instanceof ActivationSupersededError) return;
      if (err instanceof SessionPausingError) {
        logger.info({ sessionId, workerId }, 'Embedded-agent incarnation not replaced: the session is pausing');
        return;
      }
      if (err instanceof SessionDeletingError) {
        logger.info({ sessionId, workerId }, 'Embedded-agent incarnation not replaced: the session is being deleted');
        return;
      }
      logger.error(
        { sessionId, workerId, err },
        'Failed to replace embedded-agent incarnation after an engine fatal; it stays deactivated and the next access re-activates it',
      );
    }
  }

  /**
   * R1: report `sdkResumed: false` to every attached connection, idempotently.
   *
   * Re-pushes the CURRENT restore-info with the flag corrected downward
   * rather than minting a new one -- the same re-push shape `completed`
   * already uses (#1205), for the same reason: the client keyed this
   * incarnation's restore off a message it has already seen, and a second
   * message with different bookkeeping would look like a second restore.
   *
   * A null `restoreInfo` means only "first-ever activation, or no activation
   * yet" (#1449) -- a restore failure is a non-null `{failed: true, ...}`
   * record, and there is consequently no continuity claim to walk back on a
   * genuinely null one. `sdkResumed` exists (optionally) on BOTH the success
   * and failure members, so the `=== false` guard and the spread below work
   * identically whether `runtime.restoreInfo` is a success or a failure
   * record -- this is precisely how a failed restore's optimistic
   * `sdkResumed: true`-equivalent gets corrected downward via this SAME
   * existing recovery path, with no new logic needed for the failure case.
   */
  private markResumeNotResumed(runtime: Runtime): void {
    if (runtime.restoreInfo === null || runtime.restoreInfo.sdkResumed === false) return;
    runtime.restoreInfo = { ...runtime.restoreInfo, sdkResumed: false };
    this.pushRestoreInfoToConnections(runtime.ctx.worker, runtime.restoreInfo);
  }

  /**
   * R1: recover from a resume the subprocess could not use.
   *
   * All three reasons agree on this incarnation: it runs on a fresh SDK
   * session, and `restore-info.sdkResumed` is corrected to `false` so the
   * divergence notice tells the user their transcript is now ahead of the
   * model's memory. They differ on the two questions below.
   *
   * **Is the persisted `sdkSessionId` cleared here?** Only for `refused`.
   *
   * - `refused` -- yes. The id was offered to the SDK and the SDK said no.
   *   Re-offering it would repeat the damage that made it a refusal: a
   *   refused resume costs the turn in flight and leaves the query dead. So
   *   **a refused id is never retried** -- the narrowed form of an invariant
   *   that used to read "there is never a second resume attempt, on any
   *   path", and whose justification was always this property of refusal
   *   specifically.
   * - `not-found` -- no. The session was looked for and was not there, but
   *   the lookup reads a filesystem whose state can change between
   *   activations, and re-checking costs one pre-flight (6-63 ms) with no
   *   resume sent and so no turn at risk. Clearing bought nothing and cost
   *   the conversation whenever the absence was transient.
   * - `lookup-failed` -- no, and here the id is not even evidence: the
   *   lookup did not run (an unreadable session store, an EACCES under a
   *   different OS user, an I/O blip), so nothing was learned about the
   *   session at all.
   *
   * **What clears a kept id, then?** The fresh session does, by
   * superseding it: its first turn reports a `sdk-session-id`, which
   * overwrites and persists last-write-wins. That is the right moment and
   * the right authority -- once the user has spoken to the fresh session,
   * the fresh session IS the conversation, and reviving the old one would
   * abandon what was just said. So a kept id is retried only in the window
   * before the user speaks again, which is exactly the window in which
   * retrying is free.
   *
   * **Does the incarnation have to be replaced?** Again only for `refused`,
   * and for an unrelated reason: a rejected resume leaves the SDK query dead
   * while the harness process stays alive. That is the shape of #1414 -- the
   * server would never observe an exit, `turnActive` would stay set, and the
   * worker would be bricked. So the incarnation is replaced through
   * `deactivate`, a path the exit observer covers, and re-activated once.
   * The user's message is already in the transcript and the engine's own
   * `turn-error` has told them to resend it. `not-found` and `lookup-failed`
   * are decided BEFORE a resume is attempted, so their subprocess is healthy
   * and mid-activation; replacing it would throw away a working process.
   *
   * Guarded so one recovery runs per incarnation: the refusal is observable
   * from more than one place inside the engine, and a second recovery would
   * deactivate the replacement incarnation this one just started.
   */
  private async handleResumeFailed(
    runtime: Runtime,
    requestedSdkSessionId: string,
    reason: SdkResumeFailureReason,
  ): Promise<void> {
    const { sessionId, workerId, worker } = runtime.ctx;
    if (runtime.resumeRecoveryStarted) return;
    runtime.resumeRecoveryStarted = true;
    runtime.requestedResumeId = null;
    this.markResumeNotResumed(runtime);

    if (reason !== 'refused') {
      // No durable state changes, so nothing is written back either -- a
      // persist of an unchanged session would only obscure, in the store's
      // own history, that these routes deliberately leave the id alone.
      logger.info(
        { sessionId, workerId, requestedSdkSessionId, reason },
        'Embedded-agent SDK session was not resumed; keeping the stored session id so the next activation pre-flights it again',
      );
      return;
    }

    logger.info(
      { sessionId, workerId, requestedSdkSessionId, reason },
      'Embedded-agent SDK session resume was refused; clearing the stored session id so it is never retried',
    );

    // Clear only if it is still the id that failed. A `sdk-session-id` from
    // the fresh session the subprocess started may have already overwritten
    // it, and clobbering THAT would throw away a live session and guarantee
    // the next activation is fresh too.
    if (worker.sdkSessionId === requestedSdkSessionId) {
      worker.sdkSessionId = null;
    }
    const session = this.deps.getSession(sessionId);
    if (session) {
      // A local catch, not the per-line catch `readStdout` now wraps
      // `handleLoopLine` in. That per-line catch stops a rejection from
      // ending the READER, but it does so by unwinding out of
      // `handleLoopLine` entirely -- which would also skip everything below
      // this `await`, including the detached recovery call. This is the one
      // site inside `handleLoopLine`'s call tree where a reject changes what
      // runs NEXT, not merely whether the reader survives: the recovery must
      // run whether or not the id was durably cleared, per this method's own
      // doc comment ("the incarnation is replaced... for an unrelated
      // reason"). Skip it here and the incarnation stays exactly as bricked
      // as before, with one extra log line to show for it.
      try {
        await this.deps.persistSession(session);
      } catch (err) {
        logger.warn(
          { sessionId, workerId, requestedSdkSessionId, err },
          'Failed to persist cleared SDK session id; proceeding with incarnation replacement',
        );
      }
    }

    // `refused`: the SDK query is dead while the harness stays alive, which
    // is #1414's exact shape -- no exit the server can observe, `turnActive`
    // stuck, worker bricked. So the incarnation is replaced through
    // `deactivate`, a path the exit observer does cover.
    //
    // DETACHED, and that is load-bearing rather than stylistic. This method
    // runs inside the stdout reader's own loop, and `deactivate` awaits
    // `runtime.exitSettled` -> `runtime.streamsDone` -> that same reader.
    // Awaiting it here deadlocks the reader against itself, and the worker
    // hangs instead of recovering -- the failure this recovery exists to
    // prevent, reintroduced by the recovery. (Found by the test below, not
    // by review.) The `resumeRecoveryStarted` guard above is what keeps the
    // detached call single-flight.
    void this.replaceIncarnationAfterRefusedResume(sessionId, workerId);
  }

  /**
   * R1: tear the refused-resume incarnation down and start a fresh one.
   *
   * Separate from {@link handleResumeFailed} solely so the deadlock its
   * caller's comment describes is impossible to reintroduce by adding an
   * `await`: this function is never called from inside the stream reader.
   */
  private async replaceIncarnationAfterRefusedResume(sessionId: string, workerId: string): Promise<void> {
    try {
      await this.deactivate(sessionId, workerId);
      await this.activate(sessionId, workerId);
      logger.info({ sessionId, workerId }, 'Re-activated embedded-agent worker with a fresh SDK session after a refused resume');
    } catch (err) {
      if (err instanceof ActivationSupersededError) return;
      if (err instanceof SessionPausingError) {
        logger.info({ sessionId, workerId }, 'Embedded-agent worker not re-activated: the session is pausing');
        return;
      }
      if (err instanceof SessionDeletingError) {
        logger.info({ sessionId, workerId }, 'Embedded-agent worker not re-activated: the session is being deleted');
        return;
      }
      logger.error(
        { sessionId, workerId, err },
        'Failed to re-activate embedded-agent worker after a refused resume; it stays deactivated and the next access re-activates it',
      );
    }
  }

  /**
   * Record what the `claude-sdk` subprocess reported about its credential,
   * once per incarnation. The fields are picked one by one so the line holds
   * exactly what is listed here.
   */
  private logCredentialSource(runtime: Runtime, event: EmbeddedAgentServerOnlyEvent): void {
    const { sessionId, workerId } = runtime.ctx;
    if (runtime.credentialSourceLogged) {
      logger.warn({ sessionId, workerId }, 'Embedded-agent reported its credential source twice; ignoring');
      return;
    }
    runtime.credentialSourceLogged = true;
    logger.info(
      {
        ...runtime.credentialLogSubject,
        apiKeySource: event.apiKeySource,
        claudeCodeVersion: event.claudeCodeVersion,
        accountInfo: event.accountInfo,
        apiProvider: event.apiProvider,
        organization: event.organization,
        subscriptionType: event.subscriptionType,
        tokenSource: event.tokenSource,
      },
      CREDENTIAL_SOURCE_LOG_MESSAGE,
    );
  }

  private handleParseFailure(runtime: Runtime, subprocess: PipedSubprocess): void {
    runtime.consecutiveParseFailures += 1;
    logger.warn(
      {
        sessionId: runtime.ctx.sessionId,
        workerId: runtime.ctx.workerId,
        consecutive: runtime.consecutiveParseFailures,
      },
      'Malformed NDJSON line from embedded-agent loop; skipping',
    );
    if (runtime.consecutiveParseFailures >= MAX_CONSECUTIVE_PARSE_FAILURES) {
      logger.error(
        { sessionId: runtime.ctx.sessionId, workerId: runtime.ctx.workerId },
        'Too many consecutive parse failures; killing subprocess (protocol integrity lost)',
      );
      this.safeKill(subprocess, 9);
    }
  }

  private async handleExit(
    runtime: Runtime,
    subprocess: PipedSubprocess,
    code: number | null,
  ): Promise<void> {
    const { ctx } = runtime;
    const { worker, sessionId, workerId } = ctx;

    // The streams are drained: a notice not settled by now was not taken. Before any guard or `await`.
    // A fatal's replacement requests the stop itself: that exit is nobody's request.
    const stopped = runtime.shutdownRequested && !runtime.fatalReplacementStarted;
    settleUntakenNotice(runtime, stopped ? 'stopped' : 'exited');

    // Stale-exit guard: if a newer activation has already replaced the live
    // subprocess handle, this is a superseded incarnation's exit. Touching the
    // worker fields / revoking the token here would corrupt the CURRENT live
    // subprocess's state (null its handle, revoke its token). Skip entirely.
    if (worker.subprocess !== subprocess) {
      logger.warn(
        { sessionId, workerId },
        'Ignoring stale embedded-agent exit (subprocess superseded by a newer activation)',
      );
      return;
    }

    // Computed BEFORE the append so the persisted row can carry it.
    //
    // `evicting` is checked before `shutdownRequested` because an eviction
    // routes through `deactivate` and therefore sets BOTH -- `evicted` is the
    // more specific truth, and the order is what keeps it from being reported
    // as the `managed` it technically also is.
    const reason: ExitReason = runtime.evicting
      ? 'evicted'
      : runtime.shutdownRequested
        ? 'managed'
        : 'unexpected';

    // Interrupted-turn parent notification, Site 1: captured BEFORE
    // `runtime.turnActive` is cleared below, so a mid-turn exit can be told
    // apart from an idle one. `reason === 'evicted'`
    // is excluded explicitly even though eviction never actually reaches this
    // branch with `wasMidTurn` true today (the eviction commit-point re-check
    // only drops an incarnation that is idle) -- stated here so a future
    // change to eviction's semantics cannot silently start firing this
    // notification for a deliberate eviction.
    const wasMidTurn = runtime.turnActive;
    const interruptedTurnIdOnExit = runtime.activeTurnId;

    // Append the server-authored exited row so the on-disk log is complete.
    this.appendEvent(ctx, {
      v: 1,
      type: 'exited',
      code: code ?? null,
      reason,
      ...(reason === 'unexpected' && runtime.stderrTail !== '' ? { stderrTail: runtime.stderrTail } : {}),
    });

    // Idle eviction: there is no subprocess left to drop, so any countdown
    // still in flight for this worker is meaningless.
    this.idleEviction.clear(workerId);

    // The queue leaves the runtime before any `await`: a concurrent
    // `deactivate` returns as soon as `worker.subprocess` is null, so a
    // deletion's discard must not be followed by entries reappearing.
    const pending = this.takeQueue(runtime);
    let toStore: HeldNotifications | null = null;
    if (pending.length > 0) {
      if (reason === 'unexpected') {
        logger.warn(
          { sessionId, workerId, count: pending.length, droppedKinds: pending.map((n) => n.params.kind) },
          'Clearing pending notification queue on exit',
        );
      } else {
        const held: HeldNotifications = { sessionId, entries: pending };
        this.heldNotifications.set(workerId, held);
        if (reason === 'managed' && this.deps.isSessionPausing(sessionId)) toStore = held;
      }
    }

    this.endStdinSafely(worker.stdin);
    // epic #1636 Phase 5 PR-3a (CHANGES-REQUESTED Item 2): a
    // dead incarnation's per-server `status` (e.g. `'connected'`) goes
    // stale the instant the subprocess exits -- there is no live SDK
    // session left for it to describe. `name`/`scope`/`hash`/`decision`
    // stay exactly as last known: the durable RECORD is still correct, and
    // a dormant worker's panel/tools still need it to decide what a future
    // activation should do. Only `status` is dropped. This is deliberately
    // NOT the Q14 activation-failure rollback below (`worker.mcpServers =
    // undefined`, a full clear for a FAILED incarnation that never
    // produced a trustworthy reading at all) -- a clean exit's reading was
    // trustworthy, it is just no longer live. Rebuilds a FRESH array
    // (never mutates rows in place) so a reader comparing the array
    // REFERENCE (e.g. the project-mcp-permission smoke's `activate()`
    // helper, which waits for exactly this kind of change) still sees it.
    if (worker.mcpServers !== undefined) {
      worker.mcpServers = worker.mcpServers.map(({ status: _status, ...rest }) => rest);
    }
    worker.subprocess = null;
    worker.stdin = null;
    this.deps.mcpTokenRegistry.revokeByWorker(workerId);
    runtime.turnActive = false;
    runtime.activeTurnId = null;
    worker.activityState = 'idle';
    this.broadcastActivity(ctx, 'idle');

    // Done before `exitSettled` resolves, so before the pause that is waiting
    // on this exit completes.
    if (toStore) await this.handOverToStore(workerId, toStore);

    // Persist so the (now-null) pid is durable. Re-resolve the session: it may
    // have been deleted during the async gap — skip persistence if so.
    const session = this.deps.getSession(sessionId);
    if (session) {
      // A pause that already took its snapshot, or a deletion that already
      // removed the session from memory, refuses this save. The rest of the
      // exit handling below still has to run.
      try {
        await this.deps.persistSession(session);
        this.deps.onSessionUpdated(session);
      } catch (err) {
        if (err instanceof SessionPausingError) {
          logger.info({ sessionId, workerId }, 'Embedded-agent exit not saved: the session is pausing');
        } else if (err instanceof SessionDeletingError) {
          logger.info({ sessionId, workerId }, 'Embedded-agent exit not saved: the session is being deleted');
        } else {
          throw err;
        }
      }
    }

    // Interrupted-turn parent notification, Site 1 (continued): the turn was
    // mid-flight and the subprocess just exited, so it will never complete.
    // Deliberately placed after the session persist above and before the
    // connection-callback/global-exit fanout below -- this is additive
    // telemetry to a DIFFERENT worker's stream, not part of this worker's
    // own exit contract. Wrapped entirely inside the helper's own try/catch
    // so a failure here can never alter this method's own cleanup or return.
    // Detached (`void`) rather than awaited -- `handleExit`'s own completion
    // is `runtime.exitSettled`, which `deactivate()` / idle eviction /
    // restart-all / shutdown all await, and none of them should be blocked on
    // notification delivery, which can itself activate another worker. See
    // `notifyParentOfInterruptedTurn`'s own doc comment for why.
    if (wasMidTurn && interruptedTurnIdOnExit !== null && reason !== 'evicted' && session) {
      void this.notifyParentOfInterruptedTurn(sessionId, workerId, session, {
        turnId: interruptedTurnIdOnExit,
        cause: 'exit',
        exitReason: reason,
        exitCode: String(code ?? 'null'),
      });
    }

    const snapshot = Array.from(worker.connectionCallbacks.values());
    for (const cb of snapshot) {
      cb.onExit(code ?? 0, null, reason);
    }
    this.deps.getGlobalWorkerExitCallback()?.(sessionId, workerId, code ?? 0, reason);

    // Only clear the runtime slot if it still holds THIS activation's runtime.
    if (this.runtimes.get(workerId) === runtime) {
      this.runtimes.delete(workerId);
    }
    logger.info({ sessionId, workerId, code, reason }, 'Embedded-agent worker exited');
  }

  /**
   * Interrupted-turn parent notification (notifying a delegating parent session that a child worker's turn was interrupted): tells a
   * delegating parent session that THIS worker's turn was interrupted by
   * death and will not complete, so the parent is not left waiting on a
   * reply that can never come. Called from two sites: `handleExit` (Site 1,
   * `cause: 'exit'`, the server observed the death directly) and the
   * activation restore branch (Site 2, `cause: 'unobserved'`, the previous
   * incarnation died without the server ever seeing its exit -- e.g. a
   * server restart).
   *
   * A no-op when the session has no `parentSessionId` (not a delegated
   * session at all). Logs and returns when it has a `parentSessionId` but no
   * `parentWorkerId` -- a shape that should not occur in practice (a
   * delegated session always records both together), but is not treated as
   * an error since there is genuinely nowhere to deliver to.
   *
   * Entirely wrapped in its own try/catch so a delivery failure (or an
   * unexpected throw from the delivery seam) can NEVER alter the caller's
   * own cleanup or control flow -- both call sites are deep inside paths
   * (activation, exit handling) that must complete regardless of whether
   * this best-effort notification succeeds.
   *
   * ALWAYS called detached (`void`, never `await`ed) at both call sites.
   * Delivering to a parent can activate that parent's worker -- a whole new
   * subprocess chain -- so delivery can be slow. Awaiting here would delay
   * `handleExit`'s own completion (Site 1) or leave `runtime.exitSettled` /
   * `streamsDone` unwired while the child's real exit-observer chain is not
   * yet in place (Site 2), both of which other callers (`deactivate()`,
   * idle eviction, restart-all, shutdown) depend on settling promptly. Do
   * not add an `await` here at a call site; that would reintroduce the
   * blocking this method's call sites were fixed to avoid.
   */
  private async notifyParentOfInterruptedTurn(
    sessionId: string,
    workerId: string,
    session: InternalSession,
    info: { turnId: string; cause: 'exit' | 'unobserved'; exitReason: string; exitCode: string },
  ): Promise<void> {
    const { parentSessionId, parentWorkerId } = session;
    if (parentSessionId === undefined) return;
    if (parentWorkerId === undefined) {
      logger.info(
        { sessionId, workerId, parentSessionId },
        'Embedded-agent turn interrupted, but the delegating session has no parentWorkerId to notify',
      );
      return;
    }
    const summary = `Embedded worker ${workerId} (session ${sessionId}): turn ${info.turnId} was interrupted (${info.cause}, ${info.exitReason}) and will not complete`;
    const params: PtyNotificationParams = {
      kind: 'internal-worker-interrupted',
      tag: 'internal:worker-interrupted',
      fields: {
        sessionId,
        workerId,
        turnId: info.turnId,
        cause: info.cause,
        exitReason: info.exitReason,
        exitCode: info.exitCode,
        summary,
        hint: 'Re-send your instruction with send_session_message, or restart the worker; do not wait for a reply to the interrupted turn',
      },
      intent: 'triage',
    };
    try {
      const result = await this.deps.deliverWorkerNotification(parentSessionId, parentWorkerId, params);
      if (!result.ok) {
        logger.warn(
          { sessionId, workerId, parentSessionId, parentWorkerId, error: result.error },
          'Failed to deliver interrupted-turn notification to delegating parent',
        );
      }
    } catch (err) {
      logger.warn(
        { sessionId, workerId, parentSessionId, parentWorkerId, err },
        'Interrupted-turn notification to delegating parent threw',
      );
    }
  }

  /**
   * Store a pausing session's held entries, one at a time to keep queue order.
   * Each leaves the holding place only once it is stored or dropped, so one that
   * fails to store waits for the next activation.
   */
  private async handOverToStore(workerId: string, held: HeldNotifications): Promise<void> {
    for (const entry of [...held.entries]) {
      const failed = await this.deps.storeNotificationForPausingSession(
        held.sessionId,
        workerId,
        entry.params,
        { ...entry.opts, queuedAt: entry.queuedAt },
      );
      const index = held.entries.indexOf(entry);
      if (!failed && index !== -1) held.entries.splice(index, 1);
    }
    if (held.entries.length === 0 && this.heldNotifications.get(workerId) === held) {
      this.heldNotifications.delete(workerId);
    }
  }

  private safeKill(subprocess: PipedSubprocess, signal: number): void {
    try {
      subprocess.kill(signal);
    } catch {
      // Process may have already exited.
    }
  }

  /**
   * Close a subprocess's stdin sink at teardown so the OS pipe fd is
   * released deterministically rather than left for incidental GC -- see
   * the class-level JSDoc's "feeding-consumer teardown obligation" note.
   * Tolerates: no sink, an already-exited child (broken pipe on `end()`),
   * and being invoked more than once for the same sink.
   */
  private endStdinSafely(stdin: FileSink | null): void {
    if (!stdin) return;
    try {
      stdin.end();
    } catch (err) {
      logger.warn({ err }, 'Failed to close subprocess stdin sink at teardown');
    }
  }

  /** Resolve true if the subprocess exited within `timeoutMs`, false on timeout. */
  private async raceExit(subprocess: PipedSubprocess, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([
      subprocess.exited.then(() => 'exited' as const),
      timeout,
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return outcome === 'exited';
  }
}
