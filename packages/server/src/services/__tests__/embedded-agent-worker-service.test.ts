import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import { describe, it, expect, mock, setSystemTime, spyOn, afterAll, beforeEach, afterEach, type Mock } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile, symlink, unlink, readFile } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as shared from '@agent-console/shared';
import * as v from 'valibot';
import {
  EMBEDDED_AGENT_SLASH_COMMANDS,
  sandboxSettingsFinding,
  SandboxSettingsError,
  type AgentActivityState,
  type EmbeddedAgentDefinition,
  type SdkResumeFailureReason,
} from '@agent-console/shared';
import type { SpawnAsUserFn, SpawnAsUserOpts, SpawnAsUserResult } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { resolveUploadDir } from '../../lib/message-upload-dir.js';
import { computeQuickCwdSlug } from '../../lib/session-data-path.js';
import type { EnsureMemoryDirFn } from '../../lib/memory-dir.js';
import type { McpPermissionScope } from '../../lib/mcp-server-permissions.js';
import { buildPtyNotificationText, buildReplyInstructions, type PtyNotificationParams } from '../../lib/pty-notification.js';
import type { InternalSession } from '../internal-types.js';
import {
  buildInternalEmbeddedAgentWorker,
  buildInternalWorktreeSession,
  buildInternalQuickSession,
} from '../../__tests__/utils/build-test-data.js';

/**
 * Memory layer (epic #1636 Phase 2): `getPathResolver` needs a REAL base
 * directory (not the fake `/test/config/repositories/test-repo` path used
 * before this layer existed), because `EmbeddedAgentWorkerService.activate`
 * now calls `ensureMemoryDirFn` (default `prepareMemoryDir`) on every
 * activation, which performs a real `mkdir` + `lstat` under the resolver's
 * base dir. A real per-file temp dir, created once at module load and
 * removed in `afterAll`, keeps every existing (pre-memory-layer) test in
 * this file passing unmodified.
 */
const TEST_BASE_DIR = join(tmpdir(), `ea-worker-service-test-${randomUUID()}`);
await mkdir(TEST_BASE_DIR, { recursive: true });

afterAll(async () => {
  await rm(TEST_BASE_DIR, { recursive: true, force: true }).catch(() => {});
});
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import {
  EmbeddedAgentWorkerService,
  type EmbeddedAgentWorkerServiceDeps,
  EmbeddedAgentActivationError,
  EmbeddedMessageDeliveryError,
  resolveEmbeddedAgentEntryPath,
  resolveConstructorEntryPath,
  hasUndeliveredInitialPrompt,
  fatalLeavesHarnessAlive,
  isEvictableEngine,
  resolveConsoleSlashCommandOverride,
  CONSOLE_SLASH_COMMAND_HANDLERS,
  KNOWN_EVENT_TYPES,
} from '../embedded-agent-worker-service.js';
import {
  ProviderKeyStoreError,
  PROVIDER_KEY_STORE_UI_MESSAGES,
  type ProviderKeyStoreErrorKind,
} from '../provider-key-store.js';
import { serverConfig } from '../../lib/server-config.js';
import { resolveSandboxConfigScratchDir } from '../../lib/sandbox-config-file.js';
import { rootLogger } from '../../lib/logger.js';
import { resolveEmbeddedAgentSandboxConfig } from '../embedded-agent-sandbox-config.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import type { WindowObservation } from '../embedded-agent-window-observations.js';

const MCP_BASE_URL = 'http://localhost:3457/mcp';
const ENTRY_PATH = '/install/embedded-agent/src/main.ts';
const TOKEN = 'mcp-token-abcdef';
const API_KEY = 'sk-provider-secret';
const NEW_EPOCH = 4242;
const USERNAME = 'alice';
/**
 * R1 (#1447 stage 4): the epoch/offset `appendRestoreFailureMarker` reports
 * back on the PRIMARY preserve-and-declare path -- distinct sentinel values
 * from `NEW_EPOCH` (the FALLBACK reset path's epoch) so a test asserting
 * `worker.epoch` pins WHICH path ran, not just that some epoch was set.
 */
const MARKER_EPOCH = 7777;
const MARKER_OFFSET = 5555;

function buildDefinition(
  overrides?: Partial<Extract<EmbeddedAgentDefinition, { engine: 'openai-api' }>>
): EmbeddedAgentDefinition {
  return {
    id: 'def-1',
    name: 'Ollama qwen',
    engine: 'openai-api',
    provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b', apiKeyRef: 'openai' },
    isBuiltIn: false,
    createdBy: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * Test seam: `EmbeddedAgentWorkerService.runtimes` is private, in-memory
 * only, and has no public surface (see `Runtime.projectDiscovery`'s own doc
 * comment in the production file: "kept OFF the worker object"). A handful
 * of tests below need to observe or inject state on it directly (a
 * straggler discovery event landing mid-activation, `consecutiveParseFailures`,
 * `exitObserved`'s exact flip point) that no public API exposes, and
 * `runtimes` is constructed inside `activate()` rather than injected via
 * `EmbeddedAgentWorkerServiceDeps` -- there is no harness-side seam for it.
 * This is the file's single reach point for that private state, kept to
 * one documented access instead of one per call site. `runtimes` is a TS
 * `private` field (not `#private`), so bracket access is typed -- no cast
 * needed, and inference carries the real `Runtime` type (Architect ruling
 * 2026-09-24).
 */
function getRuntimesForTest(service: EmbeddedAgentWorkerService) {
  return service['runtimes'];
}

interface ControllableStream {
  stream: ReadableStream<Uint8Array>;
  push: (s: string) => void;
  close: () => void;
  /** Error the stream out from under an in-flight reader.read(). */
  error: (err: unknown) => void;
}

function makeControllableStream(): ControllableStream {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
  });
  const enc = new TextEncoder();
  let closed = false;
  return {
    stream,
    push: (s: string) => ctrl.enqueue(enc.encode(s)),
    close: () => {
      if (!closed) {
        closed = true;
        ctrl.close();
      }
    },
    error: (err: unknown) => {
      if (!closed) {
        closed = true;
        ctrl.error(err);
      }
    },
  };
}

interface FakeSpawn {
  fn: SpawnAsUserFn;
  captured: SpawnAsUserOpts[];
  stdinWrites: string[];
  flushCount: () => number;
  killSignals: number[];
  /** Issue #1230: number of times the fake stdin sink's `end()` was called. */
  endCount: () => number;
  pushStdout: (s: string) => void;
  pushStderr: (s: string) => void;
  /** Error the stdout stream out from under readStdout's reader.read(). */
  errorStdout: (err: unknown) => void;
  /**
   * Resolve `exited` WITHOUT closing either stream -- lets a test
   * observe `runtime.exitObserved` flip true (via the exit observer's own
   * `.then` callback) while stdout/stderr are still open, so a LATER stream
   * error can be distinguished from one racing the exit itself. Deliberately
   * separate from `simulateExit`, which both resolves `exited` AND closes
   * both streams for every pre-existing test in this file.
   */
  resolveExitCode: (code: number) => void;
  /** Resolve `exited` AND close both streams so the exit observer can complete. */
  simulateExit: (code: number) => void;
  /** Optional hook fired on kill(signal); tests use it to escalate to exit. */
  setOnKill: (fn: (signal: number) => void) => void;
  /** Hook fired at the moment stdin.write is called (for call-time ordering). */
  setOnStdinWrite: (fn: (chunk: string) => void) => void;
}

/**
 * Issue #1230: options controlling the fake stdin sink's `end()` behavior, so
 * teardown tests can assert `endStdinSafely` was invoked (via `endCount`) and
 * that a throwing `end()` (simulating an already-exited child / broken pipe)
 * does not propagate out of the teardown path.
 */
function makeFakeSpawn(opts?: { endThrows?: boolean }): FakeSpawn {
  const captured: SpawnAsUserOpts[] = [];
  const stdinWrites: string[] = [];
  const killSignals: number[] = [];
  let flushes = 0;
  let ends = 0;
  let onKill: ((signal: number) => void) | undefined;
  // Fired at the exact moment stdin.write is called (Finding 3: lets the
  // append-before-forward test record ordering at call-time, not after await).
  let onStdinWrite: ((chunk: string) => void) | undefined;

  const stdout = makeControllableStream();
  const stderr = makeControllableStream();

  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });

  const stdin: FakeFileSink = {
    write: (chunk) => {
      // Real FileSink.write also accepts SharedArrayBuffer; this fixture is only
      // ever driven with string/Uint8Array chunks in practice, so narrow the cast.
      const s = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array);
      stdinWrites.push(s);
      onStdinWrite?.(s);
      return 0;
    },
    end: () => {
      ends += 1;
      if (opts?.endThrows) {
        throw new Error('EPIPE: stdin already closed');
      }
      return 0;
    },
    flush: () => {
      flushes += 1;
      return 0;
    },
  };

  const subprocess: FakeSubprocess = {
    pid: 4321,
    exited,
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    kill: (signal) => {
      // Real Subprocess['kill'] signal param also accepts `Signals` (name strings);
      // every caller in this codebase passes a numeric signal, so coerce defensively
      // and keep the existing `?? 15` default for an omitted signal.
      const sig = typeof signal === 'number' ? signal : 15;
      killSignals.push(sig);
      onKill?.(sig);
    },
  };

  const fn: SpawnAsUserFn = (opts) => {
    captured.push(opts);
    return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  };

  return {
    fn,
    captured,
    stdinWrites,
    flushCount: () => flushes,
    killSignals,
    endCount: () => ends,
    pushStdout: stdout.push,
    pushStderr: stderr.push,
    errorStdout: stdout.error,
    resolveExitCode: (code: number) => {
      resolveExited(code);
    },
    simulateExit: (code: number) => {
      resolveExited(code);
      stdout.close();
      stderr.close();
    },
    setOnKill: (f) => {
      onKill = f;
    },
    setOnStdinWrite: (f: (chunk: string) => void) => {
      onStdinWrite = f;
    },
  };
}

interface Recorder {
  onData: ReturnType<typeof mock>;
  onExit: ReturnType<typeof mock>;
  onActivityChange: ReturnType<typeof mock>;
  onRestoreInfo: ReturnType<typeof mock>;
}

interface Harness {
  service: EmbeddedAgentWorkerService;
  recordWindowObservation: ReturnType<typeof mock>;
  deps: EmbeddedAgentWorkerServiceDeps;
  sessionId: string;
  workerId: string;
  worker: ReturnType<typeof buildInternalEmbeddedAgentWorker>;
  session: InternalSession;
  fake: FakeSpawn;
  mint: ReturnType<typeof mock>;
  revoke: ReturnType<typeof mock>;
  revokeByWorker: ReturnType<typeof mock>;
  resetWorkerOutput: ReturnType<typeof mock>;
  bufferOutput: ReturnType<typeof mock>;
  hasEverBeenActivated: ReturnType<typeof mock>;
  readHistoryWithOffset: ReturnType<typeof mock>;
  readHistoryForRestore: ReturnType<typeof mock>;
  appendRestoreFailureMarker: ReturnType<typeof mock>;
  forceFlush: ReturnType<typeof mock>;
  loadProviderKeyFn: ReturnType<typeof mock>;
  persistSession: ReturnType<typeof mock>;
  onSessionUpdated: ReturnType<typeof mock>;
  globalActivity: ReturnType<typeof mock>;
  globalExit: ReturnType<typeof mock>;
  listByScope: ReturnType<typeof mock>;
  deliverWorkerNotification: ReturnType<typeof mock>;
  recorder: Recorder;
}

function setup(opts?: {
  /** Replace the mocked output manager with a real one (disk-backed), to observe what actually reaches the file. */
  realWorkerOutputFileManager?: EmbeddedAgentWorkerServiceDeps['workerOutputFileManager'];
  definition?: EmbeddedAgentDefinition | undefined;
  createdBy?: string | undefined;
  loadProviderKeyFn?: ReturnType<typeof mock>;
  spawnAsUserFnOverride?: SpawnAsUserFn;
  shutdownGraceMs?: number;
  sigtermTimeoutMs?: number;
  /** Omit the entryPath override so the service resolves its real default. */
  omitEntryPath?: boolean;
  /** Issue #1221: test seam override for the configured bun binary path. */
  embeddedAgentBunPathOverride?: string;
  /** Issue #1068: session.initialPrompt, undefined by default (no delivery). */
  initialPrompt?: string;
  /** Issue #1068: session.initialPromptDelivered, undefined by default. */
  initialPromptDelivered?: boolean;
  /** Issue #1068: worker.deliverInitialPromptOnActivation, false by default. */
  deliverInitialPromptOnActivation?: boolean;
  /**
   * Transcript Restore (#1123): whether the worker has ever been activated
   * BEFORE this activation. Defaults to false, i.e. every EXISTING test
   * (written before restore existed) takes the "first-ever activation"
   * branch and continues to exercise the byte-identical v1 reset path.
   */
  everActivated?: boolean;
  /** Transcript Restore (#1123): the persisted stream `readHistoryWithOffset` returns when everActivated is true. */
  readHistoryWithOffsetResult?: { data: string; offset?: number; epoch?: number };
  /** CodeRabbit re-review Finding 1: stale pre-activation in-memory epoch/outputOffset to seed the worker with, so a restore-success test can assert they get replaced. */
  staleEpoch?: number;
  staleOutputOffset?: number;
  /** Transcript Restore (#1123): readHistoryWithOffset rejects instead of resolving (simulates a persistent I/O error on an existing worker). */
  readHistoryWithOffsetThrows?: boolean;
  /** Issue #1230: make the fake stdin sink's `end()` throw (simulates an already-exited child / broken pipe at teardown). */
  spawnEndThrows?: boolean;
  /** Transcript Restore, R1: a `sdkSessionId` already persisted on the worker, as a re-activation would find. */
  sdkSessionId?: string;
  /**
   * R1 (#1447 stage 4): make `appendRestoreFailureMarker` reject, forcing
   * the FALLBACK reset+sidecar path instead of the PRIMARY preserve-and-
   * declare path. Defaults to false -- every restore-failure test that does
   * not opt in exercises the new PRIMARY path.
   */
  appendRestoreFailureMarkerThrows?: boolean;
  /**
   * R4 (#1447 stage 4): whether the FALLBACK path's sidecar rename succeeds,
   * surfaced via `resetWorkerOutput`'s `onSidecarResult` callback. Defaults
   * to true (the common case). Only observable when the fallback path runs
   * (`appendRestoreFailureMarkerThrows: true`).
   */
  sidecarRenameSucceeds?: boolean;
  /** Memory layer (epic #1636 Phase 2): test/polarity seam override for `ensureMemoryDirFn`. */
  ensureMemoryDirFnOverride?: EnsureMemoryDirFn;
  /** Memory layer (epic #1636 Phase 2): build a quick session instead of a worktree session. */
  quickSession?: boolean;
  /** Issue #1694 (C3): a delegated session's parent ids, undefined by default (no parent). */
  parentSessionId?: string;
  parentWorkerId?: string;
  /**
   * epic #1636 Phase 5 PR-2 (Issue #1786): rows
   * `mcpServerPermissionRepository.listByScope` returns REGARDLESS of the
   * scope it is called with -- the fake ignores its argument entirely, so
   * a test opts into these rows landing on whichever scope the session
   * under test resolves to (`repo-1` for the default worktree session via
   * `buildInternalWorktreeSession`, or the quick session's realpath'd
   * `locationPath` when `quickSession: true`). Defaults to `[]` (no
   * decisions recorded).
   */
  mcpServerPermissionRows?: Array<{
    scope: McpPermissionScope;
    serverName: string;
    configHash: string;
    decision: 'allow' | 'deny';
    decidedBy: string;
    createdAt: string;
    decidedAt: string;
  }>;
  /**
   * The per-user claude.ai connectors toggle: the value
   * `resolveDisableClaudeAiConnectors` resolves to. Defaults to `false`
   * (connectors ON). Ignored unless `resolveDisableClaudeAiConnectorsFn` is
   * also unset.
   */
  disableClaudeAiConnectors?: boolean;
  /** Overrides the whole `resolveDisableClaudeAiConnectors` fn, e.g. to assert call args or simulate a throwing repository. */
  resolveDisableClaudeAiConnectorsFn?: ReturnType<typeof mock>;
  /** Interrupted-turn parent notification: the result `deliverWorkerNotification` resolves to. Defaults to `{ ok: true }`. */
  deliverWorkerNotificationResult?: { ok: true } | { ok: false; error: string };
  /** #2347 Layer 2 PR B: test seam override for the sandbox-policy resolver. Defaults to a fake that always resolves `{enabled:false,...}` without touching any real fs/elevation. */
  resolveSandboxConfigFnOverride?: EmbeddedAgentWorkerServiceDeps['resolveSandboxConfigFn'];
  /** Layer 2 PR E (#2365): test seam override for the ASRT CLI path resolver. Defaults to a fake that returns a fixed `{path, source: 'env'}` without touching the real `Bun.resolveSync`/env lookup. */
  resolveAsrtCliPathFnOverride?: EmbeddedAgentWorkerServiceDeps['resolveAsrtCliPathFn'];
}): Harness {
  const definition = 'definition' in (opts ?? {}) ? opts!.definition : buildDefinition();
  const createdBy = opts && 'createdBy' in opts ? opts.createdBy : 'user-1';

  const worker = buildInternalEmbeddedAgentWorker({
    id: 'w-emb',
    embeddedAgentId: 'def-1',
    deliverInitialPromptOnActivation: opts?.deliverInitialPromptOnActivation ?? false,
  });
  if (opts?.sdkSessionId !== undefined) worker.sdkSessionId = opts.sdkSessionId;
  if (opts?.staleEpoch !== undefined) worker.epoch = opts.staleEpoch;
  if (opts?.staleOutputOffset !== undefined) worker.outputOffset = opts.staleOutputOffset;
  const parentIds = {
    ...(opts?.parentSessionId !== undefined ? { parentSessionId: opts.parentSessionId } : {}),
    ...(opts?.parentWorkerId !== undefined ? { parentWorkerId: opts.parentWorkerId } : {}),
  };
  const session: InternalSession = opts?.quickSession
    ? buildInternalQuickSession([worker], {
        createdBy,
        initialPrompt: opts?.initialPrompt,
        initialPromptDelivered: opts?.initialPromptDelivered,
        ...parentIds,
      })
    : buildInternalWorktreeSession([worker], {
        createdBy,
        initialPrompt: opts?.initialPrompt,
        initialPromptDelivered: opts?.initialPromptDelivered,
        ...parentIds,
      });
  const fake = makeFakeSpawn({ endThrows: opts?.spawnEndThrows });

  const mint = mock(() => TOKEN);
  const revoke = mock(() => {});
  const revokeByWorker = mock(() => {});
  const resetWorkerOutput = mock(
    async (
      _sessionId: string,
      _workerId: string,
      _resolver: unknown,
      resetOpts?: { onSidecarResult?: (succeeded: boolean) => void; persistentMarkerLine?: string },
    ) => {
      resetOpts?.onSidecarResult?.(opts?.sidecarRenameSucceeds ?? true);
      return NEW_EPOCH;
    },
  );
  // R1 (#1447 stage 4): the PRIMARY preserve-and-declare path's write.
  // Succeeds by default -- every restore-failure test that does not opt
  // into `appendRestoreFailureMarkerThrows` exercises the new primary path.
  const appendRestoreFailureMarker = mock(async () => {
    if (opts?.appendRestoreFailureMarkerThrows) {
      throw new Error('restore-failure marker append boom');
    }
    return { epoch: MARKER_EPOCH, offset: MARKER_OFFSET };
  });
  const bufferOutput = mock(() => {});
  const hasEverBeenActivated = mock(async () => opts?.everActivated ?? false);
  // Mirrors `readHistoryWithOffset`'s fixture so restore's input is the same
  // text either way: these tests are about what restore DOES with a stream,
  // not about where the walk-back found it.
  const readHistoryForRestore = mock(async () => {
    if (opts?.readHistoryWithOffsetThrows) {
      throw new Error('persisted stream read boom');
    }
    return {
      data: opts?.readHistoryWithOffsetResult?.data ?? '',
      stoppedAt: 'true-start' as const,
      epoch: opts?.readHistoryWithOffsetResult?.epoch ?? 0,
    };
  });
  const readHistoryWithOffset = mock(async () => {
    if (opts?.readHistoryWithOffsetThrows) {
      throw new Error('persisted stream read boom');
    }
    return {
      data: opts?.readHistoryWithOffsetResult?.data ?? '',
      offset: opts?.readHistoryWithOffsetResult?.offset ?? 0,
      startOffset: 0,
      epoch: opts?.readHistoryWithOffsetResult?.epoch ?? 0,
    };
  });
  const loadProviderKeyFn =
    opts?.loadProviderKeyFn ?? mock(async () => API_KEY);
  const forceFlush = mock(async () => {});
  const persistSession = mock(async () => {});
  const recordWindowObservation = mock((_definitionId: string, _observation: WindowObservation) => {});
  const onSessionUpdated = mock((_session: InternalSession) => {});
  const globalActivity = mock(() => {});
  const globalExit = mock(() => {});
  const listByScope = mock(async () => opts?.mcpServerPermissionRows ?? []);
  const deliverWorkerNotification = mock(
    async (_sessionId: string, _workerId: string, _params: PtyNotificationParams) =>
      opts?.deliverWorkerNotificationResult ?? ({ ok: true } as const),
  );

  const recorder: Recorder = {
    onData: mock(() => {}),
    onExit: mock(() => {}),
    onActivityChange: mock(() => {}),
    onRestoreInfo: mock(() => {}),
  };
  worker.connectionCallbacks.set('conn-1', {
    onData: recorder.onData,
    onExit: recorder.onExit,
    onActivityChange: recorder.onActivityChange,
    onRestoreInfo: recorder.onRestoreInfo,
  });

  const deps: EmbeddedAgentWorkerServiceDeps = {
    getSession: (id) => (id === session.id ? session : undefined),
    persistSession: persistSession as never,
    onSessionUpdated: onSessionUpdated as never,
    getPathResolver: () => new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()),
    getEmbeddedAgent: () => definition,
    recordWindowObservation: recordWindowObservation as never,
    resolveSpawnUsername: async () => USERNAME,
    // Host-independent default: the production default would read this host's
    // CA files. Tests that care override `deps.buildRuntimeEnv`.
    buildRuntimeEnv: () => ({}),
    resolveDisableClaudeAiConnectors:
      (opts?.resolveDisableClaudeAiConnectorsFn as never) ??
      (async () => opts?.disableClaudeAiConnectors ?? false),
    // #2347 Layer 2 PR B: a harness-local deterministic default (never the
    // real `resolveEmbeddedAgentSandboxConfig`, which touches real fs /
    // elevation) so every pre-existing test in this file -- none of which
    // knows about the sandbox-config resolver -- stays hermetic.
    resolveSandboxConfigFn:
      opts?.resolveSandboxConfigFnOverride ??
      (async () => ({
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      })),
    // Layer 2 PR E (#2365): a harness-local deterministic default (never
    // the real `resolveAsrtCliPath`, which touches `Bun.resolveSync`/env)
    // so every pre-existing test in this file stays hermetic.
    resolveAsrtCliPathFn:
      opts?.resolveAsrtCliPathFnOverride ?? (() => ({ path: '/fake/asrt/cli.js', source: 'env' as const })),
    mcpTokenRegistry: { mint: mint as never, revoke: revoke as never, revokeByWorker: revokeByWorker as never },
    deletionMark: { isWorkerDeleted: () => false, isWorkerDeletionFinished: () => false },
    mcpServerPermissionRepository: { listByScope: listByScope as never },
    workerOutputFileManager: opts?.realWorkerOutputFileManager ?? {
      forceFlush: forceFlush as never,
      deleteWorkerOutput: (async () => {}) as never,
      resetWorkerOutput: resetWorkerOutput as never,
      bufferOutput: bufferOutput as never,
      hasEverBeenActivated: hasEverBeenActivated as never,
      readHistoryWithOffset: readHistoryWithOffset as never,
      readHistoryForRestore: readHistoryForRestore as never,
      appendRestoreFailureMarker: appendRestoreFailureMarker as never,
    },
    getMcpBaseUrl: () => MCP_BASE_URL,
    loadProviderKeyFn: loadProviderKeyFn as never,
    spawnAsUserFn: opts?.spawnAsUserFnOverride ?? fake.fn,
    ensureMemoryDirFn: opts?.ensureMemoryDirFnOverride,
    ...(opts?.omitEntryPath ? {} : { entryPath: ENTRY_PATH }),
    embeddedAgentBunPath: opts?.embeddedAgentBunPathOverride,
    getGlobalActivityCallback: () => globalActivity as never,
    getGlobalWorkerExitCallback: () => globalExit as never,
    deliverWorkerNotification: deliverWorkerNotification as never,
    isSessionPausing: () => false,
    onWorkerReady: () => {},
    onWorkerIdle: () => {},
    storeNotificationForPausingSession: async () => false,
    shutdownGraceMs: opts?.shutdownGraceMs,
    sigtermTimeoutMs: opts?.sigtermTimeoutMs,
  };
  const service = new EmbeddedAgentWorkerService(deps);

  return {
    service,
    deps,
    readHistoryForRestore,
    sessionId: session.id,
    workerId: worker.id,
    worker,
    session,
    fake,
    mint,
    revoke,
    revokeByWorker,
    resetWorkerOutput,
    bufferOutput,
    hasEverBeenActivated,
    readHistoryWithOffset,
    appendRestoreFailureMarker,
    forceFlush,
    loadProviderKeyFn,
    persistSession,
    recordWindowObservation,
    onSessionUpdated,
    globalActivity,
    globalExit,
    listByScope,
    deliverWorkerNotification,
    recorder,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Extract appended NDJSON lines (drop trailing newline) from bufferOutput calls. */
function appendedLines(bufferOutput: ReturnType<typeof mock>): string[] {
  return bufferOutput.mock.calls.map((c) => (c[2] as string).replace(/\n$/, ''));
}

/**
 * #1449 widened `RestoreInfo` to a two-branch union (success / failure).
 * Narrows a `getRestoreInfo()` result into the success branch -- an
 * assertion, not a cast, so a test that expected success but got the
 * failure form fails loudly here instead of silently widening every
 * `.completed` / `.restoredMessageCount` access at the call site.
 */
function expectRestoreSuccess<T extends { failed?: boolean }>(info: T | null | undefined): Exclude<T, { failed: true }> {
  if (info == null) throw new Error('expected a non-null restore-info value');
  if (info.failed === true) throw new Error('expected the restore-info SUCCESS form, got the #1449 failure form');
  return info as Exclude<T, { failed: true }>;
}

const READY_LINE = `${JSON.stringify({ v: 1, type: 'ready' })}\n`;

describe('EmbeddedAgentWorkerService.activate', () => {
  it('refuses to activate while the session is pausing and spawns nothing', async () => {
    const h = setup();
    h.deps.isSessionPausing = (id) => id === h.sessionId;

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(SessionPausingError);
    expect(h.fake.captured.length).toBe(0);

    // The guard is read at call time: once the pause has settled, activation proceeds.
    h.deps.isSessionPausing = () => false;
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.fake.captured.length).toBe(1);
  });

  it('refuses to activate while the session is being deleted and spawns nothing', async () => {
    const h = setup();
    h.deps.isSessionDeleting = (id) => id === h.sessionId;

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(SessionDeletingError);
    expect(h.fake.captured.length).toBe(0);

    // Deletion is terminal: it wins over a simultaneous pause.
    h.deps.isSessionPausing = (id) => id === h.sessionId;
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(SessionDeletingError);
    expect(h.fake.captured.length).toBe(0);
  });

  // The entry guard only sees the state at call time. A deletion that starts and finishes while activation is parked
  // on a pre-spawn await must still stop the spawn, or a subprocess and token outlive the session's registry entry.
  for (const [label, finishDeletion] of [
    ['the deletion marker is set again', (h: ReturnType<typeof setup>) => { h.deps.isSessionDeleting = (id) => id === h.sessionId; }],
    ['the session has left the registry (marker already cleared)', (h: ReturnType<typeof setup>) => { h.deps.getSession = () => undefined; }],
  ] as const) {
    it(`does not spawn when a deletion completes during activation: ${label}`, async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = false;
      const h = setup({
        ensureMemoryDirFnOverride: async () => {
          reached = true;
          await gate;
          return undefined;
        },
      });

      const activation = h.service.activate(h.sessionId, h.workerId);
      const outcome = activation.then(
        () => null,
        (err: unknown) => err,
      );
      for (let i = 0; i < 400 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(reached).toBe(true);
      finishDeletion(h);
      release();

      expect(await outcome).toBeInstanceOf(SessionDeletingError);
      expect(h.fake.captured.length).toBe(0);
      expect(h.mint).toHaveBeenCalledTimes(1);
      expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    });
  }

  for (const [label, interfere] of [
    ['the pause marker is set', (h: ReturnType<typeof setup>) => { h.deps.isSessionPausing = (id) => id === h.sessionId; }],
    ['the session object was replaced by a resume (marker already cleared)', (h: ReturnType<typeof setup>) => { const replacement = { ...h.session }; h.deps.getSession = () => replacement; }],
  ] as const) {
    it(`does not spawn when a pause begins or completes during activation: ${label}`, async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = false;
      const h = setup({
        ensureMemoryDirFnOverride: async () => {
          reached = true;
          await gate;
          return undefined;
        },
      });

      const activation = h.service.activate(h.sessionId, h.workerId);
      const outcome = activation.then(
        () => null,
        (err: unknown) => err,
      );
      for (let i = 0; i < 400 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(reached).toBe(true);
      interfere(h);
      release();

      expect(await outcome).toBeInstanceOf(SessionPausingError);
      expect(h.fake.captured.length).toBe(0);
      expect(h.mint).toHaveBeenCalledTimes(1);
      expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    });
  }

  // A completed pause and a completed deletion both leave the registry with both markers clear. The pause tombstone
  // on the captured session object tells them apart (a map miss without it is a deletion).
  for (const [label, endedBy, expected] of [
    ['a completed pause', 'pause', SessionPausingError],
    ['a completed deletion', undefined, SessionDeletingError],
  ] as const) {
    it(`does not spawn when ${label} removed the session from the registry during activation`, async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = false;
      const h = setup({
        ensureMemoryDirFnOverride: async () => {
          reached = true;
          await gate;
          return undefined;
        },
      });

      const outcome = h.service.activate(h.sessionId, h.workerId).then(
        () => null,
        (err: unknown) => err,
      );
      for (let i = 0; i < 400 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(reached).toBe(true);
      if (endedBy !== undefined) h.session.endedBy = endedBy;
      h.deps.getSession = () => undefined;
      release();

      expect(await outcome).toBeInstanceOf(expected);
      expect(h.fake.captured.length).toBe(0);
      expect(h.mint).toHaveBeenCalledTimes(1);
      expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    });
  }

  it('spawns once with a secret-free argv, a secret-free identity env, correct cwd and username', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.fake.captured.length).toBe(1);
    const opts = h.fake.captured[0];
    // Not an override -- exercises the real default, which is
    // `serverConfig.EMBEDDED_AGENT_BUN_PATH` (`process.execPath` unless
    // overridden by env, Issue #1291), not a hardcoded bare 'bun'.
    expect(opts.command).toBe(`'${serverConfig.EMBEDDED_AGENT_BUN_PATH}' '--config=/dev/null' '--no-env-file' '--no-install' '${ENTRY_PATH}'`);
    // Negative assertions: no secrets in the command line.
    expect(opts.command).not.toContain(TOKEN);
    expect(opts.command).not.toContain(API_KEY);
    // Issue #1694: the env channel carries identity ONLY -- secrets still
    // travel exclusively over stdin. Every env value is checked, not just the
    // known keys, so a future key cannot smuggle either secret in.
    expect(opts.env).toBeDefined();
    for (const value of Object.values(opts.env ?? {})) {
      expect(value).not.toContain(TOKEN);
      expect(value).not.toContain(API_KEY);
    }
    for (const value of Object.values(opts.baseEnv ?? {})) {
      expect(value).not.toContain(TOKEN);
      expect(value).not.toContain(API_KEY);
    }
    expect(opts.cwd).toBe('/');
    expect(opts.username).toBe(USERNAME);
  });

  // Issue #1694: the embedded worker's OWN AGENT_CONSOLE_* identity is
  // injected at spawn (C1 / C3 / C6). Reach measured per test.
  describe('identity env at spawn (Issue #1694)', () => {
    it('C3: env carries BASE_URL (origin of the MCP dial-back URL, no /mcp path), SESSION_ID and WORKER_ID equal to init.context, and REPOSITORY_ID for a worktree session', async () => {
      // Reach: dropping `env:` from the spawnAsUserFn call fails (env
      // undefined); passing the raw `getMcpBaseUrl()` as baseUrl fails the
      // no-path assertion; swapping sessionId/workerId fails the
      // init.context equality.
      const h = setup();
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      const init = JSON.parse(h.fake.stdinWrites[0]);
      expect(opts.env?.AGENT_CONSOLE_SESSION_ID).toBe(init.context.sessionId);
      expect(opts.env?.AGENT_CONSOLE_WORKER_ID).toBe(init.context.workerId);
      expect(opts.env?.AGENT_CONSOLE_REPOSITORY_ID).toBe('repo-1');
      // The terminal shape: `http://localhost:<PORT>`, never the `/mcp` URL
      // the init line carries.
      expect(opts.env?.AGENT_CONSOLE_BASE_URL).toBe('http://localhost:3457');
      expect(new URL(opts.env!.AGENT_CONSOLE_BASE_URL).pathname).toBe('/');
      expect(init.mcp.baseUrl).toBe(MCP_BASE_URL);
      // Never the terminal arm's token-file channel on this arm.
      expect('AGENT_CONSOLE_MCP_TOKEN_FILE' in (opts.env ?? {})).toBe(false);
    });

    it('injects the runtime environment (outbound TLS CA file path) next to the identity keys, never via the init line', async () => {
      // Reach: dropping the runtime spread from the spawn environment fails
      // the key assertion; putting the path in init instead fails the
      // init-line assertion.
      const h = setup();
      h.deps.buildRuntimeEnv = () => ({ AGENT_CONSOLE_TLS_CA_FILE: '/etc/ssl/certs/ca-certificates.crt' });
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      expect(opts.env?.AGENT_CONSOLE_TLS_CA_FILE).toBe('/etc/ssl/certs/ca-certificates.crt');
      expect(opts.env?.AGENT_CONSOLE_SESSION_ID).toBe(h.sessionId);
      expect(h.fake.stdinWrites[0]).not.toContain('ca-certificates.crt');
    });

    it('omits the TLS CA key when the runtime environment is empty (Bun bundled list)', async () => {
      const h = setup();
      h.deps.buildRuntimeEnv = () => ({});
      await h.service.activate(h.sessionId, h.workerId);
      expect('AGENT_CONSOLE_TLS_CA_FILE' in (h.fake.captured[0].env ?? {})).toBe(false);
    });

    it('C3: a quick session (no repository) omits REPOSITORY_ID rather than sending an empty value', async () => {
      const h = setup({ quickSession: true });
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      expect('AGENT_CONSOLE_REPOSITORY_ID' in (opts.env ?? {})).toBe(false);
      expect(opts.env?.AGENT_CONSOLE_SESSION_ID).toBe(h.sessionId);
    });

    it('C3: PARENT_SESSION_ID / PARENT_WORKER_ID are present when the session has them (a delegated session)', async () => {
      // Reach: dropping the parentSessionId / parentWorkerId spreads from the
      // buildAgentConsoleEnv call fails here.
      const h = setup({ parentSessionId: 'parent-sess-9', parentWorkerId: 'parent-work-9' });
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      expect(opts.env?.AGENT_CONSOLE_PARENT_SESSION_ID).toBe('parent-sess-9');
      expect(opts.env?.AGENT_CONSOLE_PARENT_WORKER_ID).toBe('parent-work-9');
    });

    it('C1 polarity: a stale PARENT_SESSION_ID in the SERVER environment does not reach the composed spawn env for a session without a parent', async () => {
      // The bug this PR fixes, in its non-elevated shape: before #1694 the
      // loop inherited `process.env` wholesale, so a server started from a
      // delegated session leaked ITS parent ids into every embedded worker.
      // Reach: reverting `baseEnv: getCleanChildProcessEnv()` to omitting
      // baseEnv fails here (the composed env -- baseEnv layered under env,
      // which is what `spawnAsUser` does on the non-elevated branch -- would
      // carry the seeded stale value, and the C3 assertion above would still
      // pass, which is why this test exists separately).
      const previous = process.env.AGENT_CONSOLE_PARENT_SESSION_ID;
      process.env.AGENT_CONSOLE_PARENT_SESSION_ID = 'stale';
      try {
        const h = setup();
        await h.service.activate(h.sessionId, h.workerId);

        const opts = h.fake.captured[0];
        // What spawnAsUser's non-elevated branch composes: `{ ...baseEnv, ...env }`.
        expect(opts.baseEnv).toBeDefined();
        const composed = { ...opts.baseEnv, ...opts.env };
        expect('AGENT_CONSOLE_PARENT_SESSION_ID' in composed).toBe(false);
        expect(Object.values(composed)).not.toContain('stale');
        // And the base is the clean one: no AGENT_CONSOLE_* key at all comes
        // from it, and the server-only config is gone.
        for (const key of Object.keys(opts.baseEnv ?? {})) {
          expect(key.startsWith('AGENT_CONSOLE_')).toBe(false);
        }
        expect('PORT' in (opts.baseEnv ?? {})).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.AGENT_CONSOLE_PARENT_SESSION_ID;
        else process.env.AGENT_CONSOLE_PARENT_SESSION_ID = previous;
      }
    });

    it('C6: the spawn env carries the exact AGENT_CONSOLE_SESSION_ID=<sessionId> record the orphan sweep matches on', async () => {
      // The sweeper greps `/proc/<pid>/environ` for this exact NUL-delimited
      // record; an embedded loop tree is in its population from this PR on.
      // Reach measured: omitting `env:` from the spawnAsUserFn call fails
      // here; swapping the sessionId / workerId values fails here.
      const h = setup();
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      const environRecords = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
      expect(environRecords).toContain(`AGENT_CONSOLE_SESSION_ID=${h.sessionId}`);
    });
  });

  it('pins a configured EMBEDDED_AGENT_BUN_PATH override into the elevated argv verbatim (Issue #1221)', async () => {
    const h = setup({ embeddedAgentBunPathOverride: '/usr/local/bin/bun' });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.fake.captured.length).toBe(1);
    const opts = h.fake.captured[0];
    expect(opts.command).toBe(`'/usr/local/bin/bun' '--config=/dev/null' '--no-env-file' '--no-install' '${ENTRY_PATH}'`);
  });

  it('writes a valid init command as the first stdin line carrying secrets + context', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.fake.stdinWrites.length).toBeGreaterThanOrEqual(1);
    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.v).toBe(1);
    expect(first.type).toBe('init');
    expect(first.engine).toBe('openai-api');
    expect(first.mcp).toEqual({ baseUrl: MCP_BASE_URL, token: TOKEN });
    expect(first.provider).toEqual({
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen3:32b',
      apiKey: API_KEY,
    });
    expect(first.context).toEqual({
      sessionId: h.sessionId,
      workerId: h.workerId,
      repositoryId: 'repo-1',
      cwd: '/test/worktree',
      // attachmentRoots must include the messages dir so an embedded-agent
      // worker can Read a run_process outputMode: 'message' notification
      // file, which lives outside the session's locationPath.
      attachmentRoots: [resolveUploadDir(), new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()).getMessagesDir()],
      memoryDir: new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()).getMemoryDir('def-1', { kind: 'repository' }),
    });
    expect(first.maxToolIterations).toBe(25);
  });

  it('writes a claude-sdk init command whose provider carries only model (no apiKey field, structural absence)', async () => {
    const h = setup({
      definition: {
        id: 'def-sdk',
        name: 'Claude',
        engine: 'claude-sdk',
        provider: { model: 'claude-sonnet-5' },
        isBuiltIn: true,
        createdBy: 'system',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('claude-sdk');
    expect(first.provider).toEqual({ model: 'claude-sonnet-5' });
    expect('apiKey' in first.provider).toBe(false);
    expect('baseUrl' in first.provider).toBe(false);
  });

  it('uses the definition maxToolIterations when set', async () => {
    const h = setup({ definition: buildDefinition({ maxToolIterations: 7 }) });
    await h.service.activate(h.sessionId, h.workerId);
    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.maxToolIterations).toBe(7);
  });

  it('includes enabledTools in the init command when the definition sets it', async () => {
    const h = setup({ definition: buildDefinition({ enabledTools: ['Read'] }) });
    await h.service.activate(h.sessionId, h.workerId);
    const first = h.fake.stdinWrites[0];
    expect(first).toContain('"enabledTools":["Read"]');
    expect(JSON.parse(first).enabledTools).toEqual(['Read']);
  });

  it('omits enabledTools entirely from the init command when the definition has no enabledTools', async () => {
    const h = setup({ definition: buildDefinition() });
    await h.service.activate(h.sessionId, h.workerId);
    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('enabledTools' in first).toBe(false);
  });

  it('includes instructions in the init command when the definition sets it', async () => {
    const h = setup({ definition: buildDefinition({ instructions: ['docs/local-note.md'] }) });
    await h.service.activate(h.sessionId, h.workerId);
    const first = h.fake.stdinWrites[0];
    expect(first).toContain('"instructions":["docs/local-note.md"]');
    expect(JSON.parse(first).instructions).toEqual(['docs/local-note.md']);
  });

  it('omits instructions entirely from the init command when the definition has no instructions', async () => {
    const h = setup({ definition: buildDefinition() });
    await h.service.activate(h.sessionId, h.workerId);
    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('instructions' in first).toBe(false);
  });

  it('rejects a dangling definition without spawning or minting', async () => {
    const h = setup({ definition: undefined });
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('not found');
    expect(h.fake.captured.length).toBe(0);
    expect(h.mint).not.toHaveBeenCalled();
    // Enumerable, developer-authored reason -- must be allowlisted so
    // routes.ts forwards the message verbatim to the client.
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
  });

  it('rejects activation for a session id with no matching session', async () => {
    const h = setup();
    await expect(h.service.activate('no-such-session', h.workerId)).rejects.toThrow('not found');
    await expect(h.service.activate('no-such-session', h.workerId)).rejects.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
    expect(h.fake.captured.length).toBe(0);
    expect(h.mint).not.toHaveBeenCalled();
  });

  it('rejects activation for a worker id that is not an embedded-agent worker', async () => {
    const h = setup();
    await expect(h.service.activate(h.sessionId, 'no-such-worker')).rejects.toThrow(
      'not an embedded-agent worker',
    );
    await expect(h.service.activate(h.sessionId, 'no-such-worker')).rejects.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
    expect(h.fake.captured.length).toBe(0);
    expect(h.mint).not.toHaveBeenCalled();
  });

  it('rejects a dangling apiKeyRef without spawning', async () => {
    const throwingLoader = mock(async () => {
      throw new Error("Provider key ref 'missing' is not present");
    });
    const h = setup({
      definition: buildDefinition({ provider: { baseUrl: 'http://x/v1', model: 'm', apiKeyRef: 'missing' } }),
      loadProviderKeyFn: throwingLoader,
    });
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('not present');
    expect(h.fake.captured.length).toBe(0);
    // Downstream/unbounded reason -- must NOT be allowlisted, so routes.ts
    // replaces it with the generic client-facing fallback.
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.not.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
  });

  describe('ProviderKeyStoreError reclassification (Issue #1259)', () => {
    const ALL_KINDS = Object.keys(PROVIDER_KEY_STORE_UI_MESSAGES) as ProviderKeyStoreErrorKind[];
    const REF = 'missing';
    // Sentinels standing in for content that must never leak into the UI-facing
    // EmbeddedAgentActivationError message -- the real absolute path (or, for
    // `unreadable`, the underlying fs error text) that ProviderKeyStoreError's
    // OWN `message` carries for server logs.
    const SENTINEL_PATH = '/test/config/provider-keys.json#sentinel-real-path';
    const SENTINEL_FS_MESSAGE = 'ENOENT: sentinel-fs-error-text';

    for (const kind of ALL_KINDS) {
      it(`wraps a ProviderKeyStoreError(kind='${kind}') into EmbeddedAgentActivationError with the matching UI template`, async () => {
        const logFacingMessage =
          kind === 'unreadable'
            ? `Failed to read provider key store at ${SENTINEL_PATH}: ${SENTINEL_FS_MESSAGE}`
            : `some log-facing message naming ${SENTINEL_PATH} for kind ${kind}`;
        const storeError = new ProviderKeyStoreError(logFacingMessage, kind, REF);
        const throwingLoader = mock(async () => {
          throw storeError;
        });
        const h = setup({
          definition: buildDefinition({ provider: { baseUrl: 'http://x/v1', model: 'm', apiKeyRef: REF } }),
          loadProviderKeyFn: throwingLoader,
        });

        let caught: unknown;
        try {
          await h.service.activate(h.sessionId, h.workerId);
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(EmbeddedAgentActivationError);
        const activationError = caught as EmbeddedAgentActivationError;
        expect(activationError.message).toBe(PROVIDER_KEY_STORE_UI_MESSAGES[kind](REF));
        expect(activationError.message).not.toContain(SENTINEL_PATH);
        expect(activationError.message).not.toContain(SENTINEL_FS_MESSAGE);
        // `cause` preserves the original marker for server-side logging --
        // asserted with `toBe` (same instance), not just `toBeInstanceOf`.
        expect(activationError.cause).toBe(storeError);
        expect(h.fake.captured.length).toBe(0);
      });
    }

    // Note: the "UI message never contains the key VALUE" lock lives in
    // provider-key-store.test.ts's PROVIDER_KEY_STORE_UI_MESSAGES suite --
    // this seam only ever throws (never returns a resolved key), so there is
    // no key value to assert against here.

    // Allowlist-widening polarity lock (ii) (see .../__tests__/routes-embedded-agent.test.ts
    // for the WS-layer classification half of this lock): a bare
    // ProviderKeyStoreError reaching runActivation from OUTSIDE step 2's own
    // try/catch (e.g. thrown by a step-5 spawn seam, standing in for any
    // non-step-2 source) must NOT be reclassified into
    // EmbeddedAgentActivationError. This pins Ruling 1's mechanism choice: the
    // reclassification is a call-site wrap local to step 2, not a second
    // allowlisted class the WS/MCP/REST layer would need to know about.
    it('does NOT reclassify a bare ProviderKeyStoreError thrown from outside step 2 (e.g. the spawn step)', async () => {
      const storeError = new ProviderKeyStoreError(
        `Provider key store not found at ${SENTINEL_PATH}; cannot resolve apiKeyRef '${REF}'`,
        'not-found',
        REF,
      );
      const throwingSpawn = () => {
        throw storeError;
      };
      const h = setup({ spawnAsUserFnOverride: throwingSpawn });

      let caught: unknown;
      try {
        await h.service.activate(h.sessionId, h.workerId);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ProviderKeyStoreError);
      expect(caught).not.toBeInstanceOf(EmbeddedAgentActivationError);
    });
  });

  it('rejects a session without createdBy without minting or spawning', async () => {
    const h = setup({ createdBy: undefined });
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('createdBy');
    expect(h.mint).not.toHaveBeenCalled();
    expect(h.fake.captured.length).toBe(0);
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
  });

  it('resets output epoch and offset (restart semantics)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.resetWorkerOutput).toHaveBeenCalled();
    expect(h.worker.epoch).toBe(NEW_EPOCH);
    expect(h.worker.outputOffset).toBe(0);
  });

  it('is an idempotent no-op when already activated', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const spawnsAfterFirst = h.fake.captured.length;
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.fake.captured.length).toBe(spawnsAfterFirst);
  });

  it('revokes the minted token and clears the handle when a post-mint step throws', async () => {
    const throwingSpawn: SpawnAsUserFn = () => {
      throw new Error('spawn boom');
    };
    const h = setup({ spawnAsUserFnOverride: throwingSpawn });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('spawn boom');
    // The token was minted (step 3) but the spawn failed (step 5), so the
    // catch must revoke it rather than leak it in the registry.
    expect(h.mint).toHaveBeenCalled();
    expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    expect(h.worker.subprocess).toBeNull();
    expect(h.worker.stdin).toBeNull();
    // Polarity guard: a downstream/unbounded failure (process spawn here)
    // must propagate as whatever it originally was, NOT get wrapped in
    // EmbeddedAgentActivationError -- that would widen the client-safe
    // allowlist to a step whose error content is not enumerable.
    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.not.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
  });

  it('does NOT revoke the token on a successful activation', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.revokeByWorker).not.toHaveBeenCalled();
  });

  it('serializes two concurrent activate() calls into a single spawn', async () => {
    const h = setup();
    // Two concurrent callers (e.g. two WS clients hitting onOpen) — no await
    // between the calls, mirroring simultaneous entry.
    const p1 = h.service.activate(h.sessionId, h.workerId);
    const p2 = h.service.activate(h.sessionId, h.workerId);

    // The second caller must receive the SAME in-flight promise, not a second
    // independent activation.
    expect(p2).toBe(p1);

    await Promise.all([p1, p2]);

    // Exactly one spawn and one mint — not two orphaned subprocesses/tokens.
    expect(h.fake.captured.length).toBe(1);
    expect(h.mint).toHaveBeenCalledTimes(1);
  });

  it('resolves the default entry path to an existing packages/embedded-agent/src/main.ts', async () => {
    // Exercises the REAL default resolution (no entryPath override). The bug was
    // a resolution-mechanism defect, so this asserts the resolved path exists on
    // disk via the native Bun.file check (memfs-immune) rather than trusting types.
    const h = setup({ omitEntryPath: true });
    await h.service.activate(h.sessionId, h.workerId);

    const command = h.fake.captured[0].command;
    // Not an override -- exercises the real default (see the sibling test
    // above for why this is `serverConfig.EMBEDDED_AGENT_BUN_PATH`, not 'bun').
    const escapedBunPath = serverConfig.EMBEDDED_AGENT_BUN_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`^'${escapedBunPath}' '--config=/dev/null' '--no-env-file' '--no-install' '(.+)'$`).exec(command);
    expect(match).not.toBeNull();
    const resolvedEntry = match![1];
    expect(resolvedEntry.endsWith('packages/embedded-agent/src/main.ts')).toBe(true);
    expect(await Bun.file(resolvedEntry).exists()).toBe(true);
  });
});

/**
 * A persisted stream that fails reconstruction.
 *
 * The malformed line is deliberately the SECOND one, and NOT because the
 * first position stopped failing under this harness -- it did not.
 *
 * These tests are about what the SERVICE does when restore fails: reset with
 * sidecar, null restore-info, no `onRestoreInfo` push. The head tolerance
 * (#1445) is gated on `truncated`, which this harness pins to false
 * (`startOffset: 0`), so a lone `{not valid json` still throws here on the
 * corruption path. The original single-line fixture would still work.
 *
 * The fixture is position-independent anyway, because position became
 * load-bearing elsewhere: for a caller that does pass `truncated: true`, the
 * first record is the one the parser may drop. A test whose subject is the
 * service's failure handling should not quietly depend on which line is
 * malformed -- so this one states its own opening record rather than
 * inheriting a guarantee from a flag it never sets.
 */
const RESTORE_FAILING_STREAM = `${JSON.stringify({ v: 1, type: 'user-message', id: 'm0', text: 'opens the window' })}\n{not valid json`;

describe('EmbeddedAgentWorkerService — Transcript Restore (#1123)', () => {
  // The trailing `state: 'idle'` is what a real completed turn always
  // carries -- both engines emit it at the turn boundary. It was absent here
  // while nothing read it; R1's interrupted-turn detector does read it, and
  // without it this fixture describes a turn that was cut off rather than one
  // that finished, which would (correctly) get a `turn-interrupted` marker
  // appended and shift the offsets these tests assert on. Fixed here rather
  // than by loosening the detector: the fixture was under-specified, the rule
  // is not.
  const VALID_RESTORABLE_STREAM = [
    JSON.stringify({ v: 1, type: 'user-message', id: 'm1', text: 'hi there' }),
    JSON.stringify({ v: 1, type: 'assistant-message', turnId: 't1', text: 'hello back' }),
    JSON.stringify({ v: 1, type: 'state', state: 'idle' }),
  ].join('\n');

  it('does NOT reset the output stream and forwards a matching restoredConversation when restore succeeds', async () => {
    const epochBefore = 1_700_000_000_000;
    const offsetBefore = 999;
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM, offset: offsetBefore, epoch: epochBefore },
      staleEpoch: epochBefore,
      staleOutputOffset: offsetBefore,
    });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.resetWorkerOutput).not.toHaveBeenCalled();
    // The manifest's current coordinates already agree with the pre-activation
    // in-memory worker here (the common case: no server restart occurred), so
    // the post-restore sync (Finding 1) leaves epoch/outputOffset unchanged --
    // this test still proves "no reset" without conflating it with the sync
    // behavior, which the next test isolates.
    expect(h.worker.epoch).toBe(epochBefore);
    expect(h.worker.outputOffset).toBe(offsetBefore);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(Array.isArray(first.restoredConversation)).toBe(true);
    expect(first.restoredConversation[0]).toEqual({ role: 'system', content: expect.any(String) });
    expect(first.restoredConversation).toContainEqual({ role: 'user', content: 'hi there' });
    expect(first.restoredConversation).toContainEqual({ role: 'assistant', content: 'hello back' });
  });

  it('syncs worker.epoch/outputOffset to the manifest current coordinates on restore success, replacing stale in-memory values (CodeRabbit re-review Finding 1)', async () => {
    // Simulates a freshly-reconstructed in-memory worker (e.g. after a server
    // restart -- WorkerManager.initializeEmbeddedAgentWorker is a pure
    // in-memory factory with no filesystem I/O, so it cannot know the real
    // on-disk manifest's current epoch/offset) that is STALE relative to the
    // manifest's actual current generation.
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM, offset: 12345, epoch: 5 },
      staleEpoch: 1,
      staleOutputOffset: 0,
    });
    expect(h.worker.epoch).toBe(1);
    expect(h.worker.outputOffset).toBe(0);

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.resetWorkerOutput).not.toHaveBeenCalled();
    // The stale pre-activation values must be REPLACED by the manifest's
    // actual current coordinates, not left stale.
    expect(h.worker.epoch).toBe(5);
    expect(h.worker.outputOffset).toBe(12345);
  });

  it('R1 PRIMARY path: preserves the output stream in place (no reset), appends the restore-failure boundary marker, and omits restoredConversation when restore fails', async () => {
    const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM } });

    await h.service.activate(h.sessionId, h.workerId);

    // R1 inversion: preserve-and-declare is PRIMARY -- reset must NOT run.
    expect(h.resetWorkerOutput).not.toHaveBeenCalled();
    expect(h.appendRestoreFailureMarker).toHaveBeenCalledWith(
      h.sessionId,
      h.workerId,
      expect.anything(),
      JSON.stringify({ v: 1, type: 'restore-failure-boundary' }),
    );
    // R3: no epoch bump on the preserved path -- worker.epoch/outputOffset
    // sync to the marker append's own manifest read, mirroring the success
    // path's currentEpoch/currentOffset sync.
    expect(h.worker.epoch).toBe(MARKER_EPOCH);
    expect(h.worker.outputOffset).toBe(MARKER_OFFSET);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('restoredConversation' in first).toBe(false);
  });

  it('R1 FALLBACK path: falls back to resetWorkerOutput with preserveToSidecar when the marker append itself fails', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
    });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.appendRestoreFailureMarker).toHaveBeenCalled();
    expect(h.resetWorkerOutput).toHaveBeenCalledTimes(1);
    const [callSessionId, callWorkerId, , resetOpts] = h.resetWorkerOutput.mock.calls[0] as [
      string,
      string,
      unknown,
      { preserveToSidecar?: boolean; onSidecarResult?: unknown; persistentMarkerLine?: string },
    ];
    expect(callSessionId).toBe(h.sessionId);
    expect(callWorkerId).toBe(h.workerId);
    expect(resetOpts.preserveToSidecar).toBe(true);
    expect(typeof resetOpts.onSidecarResult).toBe('function');
    // openai-api has no sdkSessionId concept, so R6's persistent divergence
    // declaration must never be requested on this engine.
    expect(resetOpts.persistentMarkerLine).toBeUndefined();
    expect(h.worker.epoch).toBe(NEW_EPOCH);
    expect(h.worker.outputOffset).toBe(0);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('restoredConversation' in first).toBe(false);
  });

  it('performs the byte-identical v1 reset (no restore attempt) on a first-ever activation (hasEverBeenActivated=false)', async () => {
    const h = setup({ everActivated: false });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.readHistoryWithOffset).not.toHaveBeenCalled();
    expect(h.resetWorkerOutput).toHaveBeenCalledWith(h.sessionId, h.workerId, expect.anything());
    expect(h.resetWorkerOutput.mock.calls[0]!.length).toBe(3); // no opts argument at all
    expect(h.worker.epoch).toBe(NEW_EPOCH);
    expect(h.worker.outputOffset).toBe(0);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('restoredConversation' in first).toBe(false);
  });

  it('routes a persistent I/O error on an EXISTING worker through the R1 catch block, NOT the destructive first-activation shortcut (CodeRabbit CRITICAL)', async () => {
    // hasEverBeenActivated's real implementation is conservative on a
    // non-ENOENT stat failure: it reports `true` (assume activated) rather
    // than throwing, so this DI mock returns `true` too -- exercising the
    // caller-side contract that the injected hasEverBeenActivated never
    // throws. The restore attempt then hits the SAME underlying persistent
    // I/O failure via readHistoryWithOffset and correctly falls into the
    // R1 catch block instead of the destructive "nothing to restore"
    // shortcut -- by default (marker append succeeds) that means the
    // PRIMARY preserve-and-declare path, not the reset.
    const h = setup({ everActivated: true, readHistoryWithOffsetThrows: true });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.appendRestoreFailureMarker).toHaveBeenCalled();
    expect(h.resetWorkerOutput).not.toHaveBeenCalled();
    expect(h.worker.epoch).toBe(MARKER_EPOCH);
    expect(h.worker.outputOffset).toBe(MARKER_OFFSET);
  });

  it('routes a persistent I/O error through to the FALLBACK sidecar reset when the marker append also fails, still NOT the destructive first-activation shortcut', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetThrows: true,
      appendRestoreFailureMarkerThrows: true,
    });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.resetWorkerOutput).toHaveBeenCalledWith(
      h.sessionId,
      h.workerId,
      expect.anything(),
      expect.objectContaining({ preserveToSidecar: true }),
    );
    expect(h.worker.epoch).toBe(NEW_EPOCH);
    expect(h.worker.outputOffset).toBe(0);
  });

  describe('getRestoreInfo', () => {
    it('returns the current epoch + restore result after a successful restore', async () => {
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM } });
      await h.service.activate(h.sessionId, h.workerId);

      const info = expectRestoreSuccess(h.service.getRestoreInfo(h.workerId));
      expect(info.epoch).toBe(h.worker.epoch);
      // user + assistant. The synthetic system prompt is NOT restored content
      // and is excluded from the count.
      expect(info.restoredMessageCount).toBe(2);
      expect(info.repairedToolCallIds).toEqual([]);
      expect(info.completed).toBe(false);
    });

    it('#1449: declares a restore failure rather than returning null (openai-api, no sdkResumed)', async () => {
      // BUG-POLARITY PIN: against unmodified code (the #1449 assignment
      // commented out), `restoreInfo` stays null on this path and this
      // assertion fails with `null` !== the failure record. Verified by
      // commenting out `runActivation`'s catch-block `restoreInfo = {failed:
      // true, ...}` assignment (leaving everything else intact) and
      // confirming the test fails; restored, it passes. See
      // testing.md "Demonstrating polarity without breaking the build".
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM } });
      await h.service.activate(h.sessionId, h.workerId);

      // openai-api has no sdkResumed concept -- the failure record must omit
      // the field entirely, not carry it as `undefined`. R4: the default
      // (marker append succeeds) is the PRIMARY preserve-and-declare path,
      // so `preservation` reads `'in-band'` and `epoch` is the marker
      // append's own (unchanged) epoch, not a fresh one.
      const info = h.service.getRestoreInfo(h.workerId);
      expect(info).toEqual({ epoch: MARKER_EPOCH, failed: true, preservation: 'in-band' });
      expect('sdkResumed' in (info as object)).toBe(false);
    });

    it('reports restoredMessageCount 0 for a worker that was activated but never spoken to', async () => {
      // The count the client gates its "your conversation may not have
      // carried over" notice on. It has to be able to reach 0, or that
      // notice fires on a worker with no conversation at all -- a false
      // warning that teaches the user to ignore the real one.
      //
      // An activated worker's persisted stream is never literally empty (the
      // service treats an empty read as an I/O failure), so the reachable
      // production shape is a stream of lifecycle rows carrying no
      // conversation.
      const noiseOnlyStream = [
        JSON.stringify({ v: 1, type: 'ready' }),
        JSON.stringify({ v: 1, type: 'state', state: 'idle' }),
        JSON.stringify({ v: 1, type: 'exited', code: 0 }),
      ].join('\n');
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: noiseOnlyStream } });
      await h.service.activate(h.sessionId, h.workerId);

      // Restore SUCCEEDED -- this is not the failure-record path above.
      const info = expectRestoreSuccess(h.service.getRestoreInfo(h.workerId));
      expect(info.restoredMessageCount).toBe(0);
    });

    it('PRESENCE CONTROL: the same path reports non-zero once the stream carries real messages', async () => {
      // Pairs with the 0 assertion directly above. On its own, "the count
      // was 0" cannot tell "nothing was restored" apart from "this service
      // stopped reporting a count at all"; this control is what makes the
      // 0 meaningful.
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM } });
      await h.service.activate(h.sessionId, h.workerId);

      expect(expectRestoreSuccess(h.service.getRestoreInfo(h.workerId)).restoredMessageCount).toBe(2);
    });

    it('returns null after a first-ever activation (nothing to restore)', async () => {
      const h = setup({ everActivated: false });
      await h.service.activate(h.sessionId, h.workerId);

      expect(h.service.getRestoreInfo(h.workerId)).toBeNull();
    });

    it('returns null for a worker that was never activated', () => {
      const h = setup();
      expect(h.service.getRestoreInfo(h.workerId)).toBeNull();
    });
  });

  describe('fast-path push (onRestoreInfo)', () => {
    it('invokes onRestoreInfo on already-attached connections when restore succeeds, with completed: false (Issue #1205)', async () => {
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM } });

      await h.service.activate(h.sessionId, h.workerId);

      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(1);
      expect(h.recorder.onRestoreInfo).toHaveBeenCalledWith({
        restoredMessageCount: 2,
        repairedToolCallIds: [],
        completed: false,
      });
    });

    it('#1449: invokes onRestoreInfo with the failure form when restore fails', async () => {
      // BUG-POLARITY PIN, same mutation as the getRestoreInfo test above:
      // against unmodified code (the catch-block assignment commented out)
      // `restoreInfo` stays null, the `restoreInfo !== null` guard around the
      // fast-path push is never entered, and `onRestoreInfo` is never called
      // -- this assertion fails. Restored, it passes.
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM } });

      await h.service.activate(h.sessionId, h.workerId);

      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(1);
      // R4: default (marker append succeeds) is the PRIMARY path.
      expect(h.recorder.onRestoreInfo).toHaveBeenCalledWith({ failed: true, preservation: 'in-band' });
    });

    it('does NOT invoke onRestoreInfo on a first-ever activation', async () => {
      const h = setup({ everActivated: false });

      await h.service.activate(h.sessionId, h.workerId);

      expect(h.recorder.onRestoreInfo).not.toHaveBeenCalled();
    });
  });

  describe('restore completion on ready (Issue #1205)', () => {
    it('flips getRestoreInfo().completed to true and re-pushes onRestoreInfo exactly once when the loop reports ready', async () => {
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: VALID_RESTORABLE_STREAM } });
      await h.service.activate(h.sessionId, h.workerId);

      // (a) immediately after a successful restore, completed is false.
      expect(expectRestoreSuccess(h.service.getRestoreInfo(h.workerId)).completed).toBe(false);
      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(1);

      // (b) once the loop's `ready` event is processed, completed flips true
      // and the connection is poked again.
      h.fake.pushStdout('{"v":1,"type":"ready"}\n');
      await waitFor(() => expectRestoreSuccess(h.service.getRestoreInfo(h.workerId)).completed === true);

      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(2);
      expect(h.recorder.onRestoreInfo).toHaveBeenNthCalledWith(2, {
        restoredMessageCount: 2,
        repairedToolCallIds: [],
        completed: true,
      });

      // (c) a duplicate `ready` is a safe no-op -- no further push.
      h.fake.pushStdout('{"v":1,"type":"ready"}\n');
      await waitFor(() => appendedLines(h.bufferOutput).filter((l) => l === '{"v":1,"type":"ready"}').length === 2);

      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(2);
    });

    it('does NOT invoke onRestoreInfo on ready when there was nothing to restore (first-ever activation)', async () => {
      const h = setup({ everActivated: false });
      await h.service.activate(h.sessionId, h.workerId);

      h.fake.pushStdout('{"v":1,"type":"ready"}\n');
      await waitFor(() => appendedLines(h.bufferOutput).includes('{"v":1,"type":"ready"}'));

      expect(h.recorder.onRestoreInfo).not.toHaveBeenCalled();
      expect(h.service.getRestoreInfo(h.workerId)).toBeNull();
    });

    it('#1449: does NOT touch or re-push restoreInfo on ready after a FAILED restore', async () => {
      // MUTATION MEASURED, two shapes:
      //   (1) Deleting ONLY the `failed !== true` clause (leaving `!== null`
      //       and `completed === false`) does NOT reproduce a runtime bug:
      //       `undefined === false` is `false` in JS, so the block still
      //       never executes for a failure record -- `tsc` rejects this
      //       mutation at COMPILE time instead (TS2339 on `.completed`,
      //       TS2322 on the spread assignment). This test cannot catch that
      //       shape at runtime; the type checker is the layer that does.
      //   (2) Flipping the comparison sense too (so an absent `completed`
      //       reads as "not yet completed" instead of relying on the
      //       `failed !== true` guard, e.g. `.completed !== true` in place
      //       of `failed !== true && completed === false`, bypassing `tsc`
      //       via a cast) DOES reproduce at runtime and this test catches
      //       it: the block executes, spreads `completed: true` onto the
      //       failure record, and the final `toEqual` fails on the extra
      //       field. This is the mutation that confirms the test's runtime
      //       reach; shape (1) confirms the type system's reach on the same
      //       guard.
      const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM } });
      await h.service.activate(h.sessionId, h.workerId);

      // R4: default (marker append succeeds) is the PRIMARY path.
      expect(h.service.getRestoreInfo(h.workerId)).toEqual({
        epoch: MARKER_EPOCH,
        failed: true,
        preservation: 'in-band',
      });
      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(1);

      h.fake.pushStdout('{"v":1,"type":"ready"}\n');
      await waitFor(() => appendedLines(h.bufferOutput).includes('{"v":1,"type":"ready"}'));

      // Unchanged: still exactly the failure record, no `completed` field
      // ever appears, and no second push happened.
      expect(h.service.getRestoreInfo(h.workerId)).toEqual({
        epoch: MARKER_EPOCH,
        failed: true,
        preservation: 'in-band',
      });
      expect(h.recorder.onRestoreInfo).toHaveBeenCalledTimes(1);
    });
  });
});

describe('EmbeddedAgentWorkerService.restartIfActive', () => {
  // The commit-point re-check's fuller reach (the actual mid-eviction window
  // where `evicting === true` while `subprocess !== null`) is pinned in
  // embedded-agent-idle-eviction-service.test.ts, which already has the
  // exit-suppressed spawn fake needed to hold that window open, along with
  // the R5(a)/(b)/(c) regression tests for Issue #1558. These are the two
  // boundary cases reachable from this file's plain single-subprocess
  // fixture.
  it('skips a worker id with no runtime at all (never activated)', async () => {
    const h = setup();
    expect(await h.service.restartIfActive(h.sessionId, 'no-such-worker')).toBe('skipped');
  });

  it('restarts a genuinely active, non-evicting worker', async () => {
    // A genuine restart deactivates the current incarnation and spawns a
    // fresh one, so this needs the multi-activation fake (a fixed
    // single-subprocess fake's `exited` would already be resolved from the
    // first activation, giving the second activation a stale exit signal).
    const multi = makeFakeMultiActivationSpawn();
    const h = setup({ spawnAsUserFnOverride: multi.fn });
    await h.service.activate(h.sessionId, h.workerId);

    const restartPromise = h.service.restartIfActive(h.sessionId, h.workerId);
    multi.incarnations[0].simulateExit(0);

    expect(await restartPromise).toBe('restarted');
  });
});

describe('EmbeddedAgentWorkerService — sandbox config resolution (#2347 Layer 2 PR B)', () => {
  it("activate() wraps a throwing resolveSandboxConfigFn: activation still succeeds and the cached resolution is 'unresolved'", async () => {
    const h = setup({
      resolveSandboxConfigFnOverride: async () => {
        throw new Error('managed settings file: permission denied');
      },
    });

    // Must not reject -- the resolver's own failure is caught at the call
    // site and must never fail activation.
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.fake.captured.length).toBe(1);

    const resolution = h.service.getEmbeddedAgentSandboxResolution(h.workerId);
    expect(resolution).toEqual({
      status: 'unresolved',
      reason: 'managed settings file: permission denied',
    });
  });

  it('a settings error keeps its findings in the cached resolution (Issue #2440)', async () => {
    const finding = sandboxSettingsFinding('blocks', { file: '/f', layer: 'user', problem: 'p', fix: 'x' });
    const h = setup({
      resolveSandboxConfigFnOverride: async () => {
        throw new SandboxSettingsError([finding]);
      },
    });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toMatchObject({
      status: 'unresolved',
      findings: [finding],
    });
  });

  describe('init.sandboxRefusalText (Issue #2440)', () => {
    const finding = sandboxSettingsFinding('blocks', { file: '/f', layer: 'user', problem: 'p', fix: 'x' });
    const resolvedConfig = {
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };

    /** The init line as the subprocess reads it: parsed by the command schema. */
    async function initFor(
      definition: EmbeddedAgentDefinition,
      resolve: EmbeddedAgentWorkerServiceDeps['resolveSandboxConfigFn'],
    ) {
      const h = setup({ definition, resolveSandboxConfigFnOverride: resolve });
      await h.service.activate(h.sessionId, h.workerId);
      const init = v.parse(shared.EmbeddedAgentCommandSchema, JSON.parse(h.fake.stdinWrites[0]));
      if (init.type !== 'init') throw new Error('first stdin line is not init');
      return { init, spawnOpts: h.fake.captured[0] };
    }

    it.each([
      ['openai-api', buildDefinition],
      ['claude-sdk', buildSdkDefinition],
    ])('a blocking finding puts the refusal text in the %s init command only', async (_engine, build) => {
      const { init, spawnOpts } = await initFor(build(), async () => {
        throw new SandboxSettingsError([finding]);
      });
      const text = shared.buildSandboxRefusalText([finding])!;

      expect(init.sandboxConfig).toBeNull();
      expect(init.sandboxRefusalText).toBe(text);
      // Never through the spawn options (their environment included).
      expect(JSON.stringify(spawnOpts)).not.toContain('Refused:');
    });

    it('a resolved policy sends no refusal text', async () => {
      const { init } = await initFor(buildDefinition(), async () => resolvedConfig);

      expect('sandboxRefusalText' in init).toBe(false);
    });

    it('an unresolved policy without findings sends no refusal text', async () => {
      const { init } = await initFor(buildDefinition(), async () => {
        throw new Error('boom');
      });

      expect(init.sandboxConfig).toBeNull();
      expect('sandboxRefusalText' in init).toBe(false);
    });
  });

  it('activate() caches a successful resolution as status "resolved" with the returned config', async () => {
    const resolvedConfig = {
      enabled: true,
      filesystem: { denyRead: ['/secret'], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const h = setup({ resolveSandboxConfigFnOverride: async () => resolvedConfig });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toEqual({
      status: 'resolved',
      config: resolvedConfig,
    });
  });

  it('a worker with no live incarnation (never activated) resolves to null, not an error', () => {
    const h = setup();
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toBeNull();
  });

  it('same-incarnation: a later settings change is NOT picked up without a fresh activation; a fresh activation DOES pick it up', async () => {
    let currentConfig = {
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    let resolveCalls = 0;
    const multi = makeFakeMultiActivationSpawn();
    const h = setup({
      spawnAsUserFnOverride: multi.fn,
      resolveSandboxConfigFnOverride: async () => {
        resolveCalls += 1;
        return currentConfig;
      },
    });

    await h.service.activate(h.sessionId, h.workerId);
    expect(resolveCalls).toBe(1);
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toEqual({
      status: 'resolved',
      config: currentConfig,
    });

    // Mutate what the "settings file" would now report, and call activate()
    // again on the SAME, still-live incarnation. Per the worker's documented
    // idempotent-no-op contract (see the "is an idempotent no-op when
    // already activated" test above), this must be a complete no-op: the
    // resolver is not called again, and the cached resolution is unchanged.
    currentConfig = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    await h.service.activate(h.sessionId, h.workerId);
    expect(resolveCalls).toBe(1);
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)?.status).toBe('resolved');
    expect(
      (h.service.getEmbeddedAgentSandboxResolution(h.workerId) as { status: 'resolved'; config: typeof currentConfig })
        .config.enabled,
    ).toBe(false);

    // Deactivate (ending the incarnation) and activate afresh: THIS is the
    // moment the now-changed config must be read.
    const dp = h.service.deactivate(h.sessionId, h.workerId);
    multi.incarnations[0].simulateExit(0);
    await dp;

    await h.service.activate(h.sessionId, h.workerId);
    expect(resolveCalls).toBe(2);
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toEqual({
      status: 'resolved',
      config: currentConfig,
    });
  });

  it('integration: activate() drives the REAL resolveEmbeddedAgentSandboxConfig end-to-end; the cached resolution reflects a planted settings file', async () => {
    // Real temp dir, real fs (this file's own convention -- see TEST_BASE_DIR
    // above), never memfs: only `lookupOsUserFn` is faked (home-directory
    // resolution), and `managedSettingsPath`/`managedSettingsDropInDir` are
    // pointed at nonexistent paths under the same temp dir so the test is
    // hermetic regardless of this host's real managed-settings content.
    const homeDir = join(tmpdir(), `sandbox-config-it-${randomUUID()}`);
    await mkdir(join(homeDir, '.claude'), { recursive: true });
    const plantedSettingsPath = join(homeDir, '.claude', 'settings.json');
    await writeFile(plantedSettingsPath, JSON.stringify({ sandbox: { enabled: true } }));
    try {
      const h = setup({
        resolveSandboxConfigFnOverride: (opts) =>
          resolveEmbeddedAgentSandboxConfig({
            ...opts,
            managedSettingsPath: join(homeDir, 'no-such-managed.json'),
            managedSettingsDropInDir: join(homeDir, 'no-such-managed.d'),
            // The default session's `locationPath` ('/test/worktree', see
            // `buildInternalWorktreeSession`) does not exist on real disk.
            // Since Issue #2360, the project-local / project-shared layers
            // are read directly from `projectPath` (no git-root resolution,
            // no subprocess spawn), so a nonexistent `projectPath` simply
            // ENOENTs into "absent" like any other missing settings file --
            // nothing special to bypass here anymore.
            lookupOsUserFn: async () => ({ uid: 1000, homeDir }),
            osSandbox: true,
          }),
      });

      await h.service.activate(h.sessionId, h.workerId);

      const resolution = h.service.getEmbeddedAgentSandboxResolution(h.workerId);
      expect(resolution?.status).toBe('resolved');
      if (resolution?.status === 'resolved') {
        expect(resolution.config.enabled).toBe(true);
        expect(resolution.config.filesystem.denyWrite).toContain(plantedSettingsPath);
      }
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it('returns null during the async window between handleExit nulling worker.subprocess and the runtime map entry being deleted', async () => {
    const resolvedConfig = {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
    const h = setup({ resolveSandboxConfigFnOverride: async () => resolvedConfig });
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toEqual({
      status: 'resolved',
      config: resolvedConfig,
    });

    // handleExit nulls worker.subprocess, THEN awaits persistSession, THEN
    // deletes the runtime map entry -- hold that middle await open so the
    // test can observe the half-torn-down window where the map entry still
    // exists but the incarnation is no longer live.
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    h.deps.persistSession = (async () => {
      await persistGate;
    }) as never;

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);

    await waitFor(() => h.worker.subprocess === null);
    // Still inside persistSession's await -- the runtime map entry has not
    // been deleted yet. The getter must not return the stale cached value.
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toBeNull();

    releasePersist();
    await dp;
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)).toBeNull();
  });
});

describe('resolveEmbeddedAgentEntryPath', () => {
  it('resolves via the package-resolution branch on this dev checkout and returns an existing path', async () => {
    // This dev checkout has `bun install` wiring @agent-console/embedded-agent
    // into the server package, so the package-resolution branch (not the
    // source-tree fallback) is what should execute here -- the same
    // deployment-correct branch a real install exercises. The real-machine
    // smoke test (scripts/smoke/check-embedded-agent-elevation.ts) asserts the
    // same `.source === 'package'` invariant against a real deploy layout.
    const result = resolveEmbeddedAgentEntryPath();
    expect(result.source).toBe('package');
    expect(result.path.endsWith('packages/embedded-agent/src/main.ts')).toBe(true);
    expect(await Bun.file(result.path).exists()).toBe(true);
  });

  it('resolves via the bundle-sibling branch when embedded-agent.js sits next to baseDir', async () => {
    // Simulates a bundled production deploy: `dist/embedded-agent.js` next to
    // the running server bundle, with no workspace-package edge installed.
    //
    // Uses a manually-constructed unique path + `mkdir(..., { recursive: true })`
    // instead of `mkdtemp(tmpdir())`: when this file runs after another test
    // file that loaded `mock-fs-helper.ts` (mock.module poisons `node:fs`/
    // `node:fs/promises` process-wide -- see
    // `workers-upload-dir-real-fs.test.ts`'s header comment), `tmpdir()`'s
    // ancestors may not exist inside the active memfs volume, and `mkdtemp`
    // fails with ENOENT. `recursive: true` creates the missing `/tmp`
    // ancestor under memfs while being a no-op under the real fs, so the
    // fixture lands in the same filesystem the production `existsSync` call
    // observes in both regimes.
    const tmpDir = join(tmpdir(), `embedded-agent-bundle-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const bundlePath = join(tmpDir, 'embedded-agent.js');
      await writeFile(bundlePath, '// stub bundle\n');

      const result = resolveEmbeddedAgentEntryPath(tmpDir);
      expect(result.source).toBe('bundle');
      expect(result.path).toBe(bundlePath);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not take the bundle branch when embedded-agent.js is absent from baseDir', async () => {
    // A bare tmpdir has neither embedded-agent.js nor a resolvable
    // @agent-console/embedded-agent package edge, so resolution falls through
    // to the source-tree-relative fallback branch.
    //
    // See the `mkdtemp` -> `mkdir(..., { recursive: true })` note in the
    // preceding test for why a manual unique path is used here.
    const tmpDir = join(tmpdir(), `embedded-agent-no-bundle-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const result = resolveEmbeddedAgentEntryPath(tmpDir);
      expect(result.source).toBe('fallback');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('resolveConstructorEntryPath', () => {
  it('returns depsEntryPath verbatim and never calls resolveFn, even when configuredEntryPath is also set', () => {
    const resolveFn = mock(() => ({ path: '/resolved/from/resolver', source: 'package' as const }));

    const result = resolveConstructorEntryPath(
      '/from/deps/main.ts',
      '/from/config/embedded-agent.js',
      resolveFn,
    );

    expect(result).toBe('/from/deps/main.ts');
    expect(resolveFn).not.toHaveBeenCalled();
  });

  it('returns configuredEntryPath verbatim and never calls resolveFn when depsEntryPath is unset', () => {
    const resolveFn = mock(() => ({ path: '/resolved/from/resolver', source: 'package' as const }));

    const result = resolveConstructorEntryPath(undefined, '/from/config/embedded-agent.js', resolveFn);

    expect(result).toBe('/from/config/embedded-agent.js');
    expect(resolveFn).not.toHaveBeenCalled();
  });

  it('calls resolveFn exactly once and returns its .path when both are unset', () => {
    const resolveFn = mock(() => ({ path: '/resolved/from/resolver', source: 'package' as const }));

    const result = resolveConstructorEntryPath(undefined, undefined, resolveFn);

    expect(result).toBe('/resolved/from/resolver');
    expect(resolveFn).toHaveBeenCalledTimes(1);
  });
});

describe('EmbeddedAgentWorkerService stdout stream', () => {
  it('reassembles a line split across two chunks into exactly one append + fan-out', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();
    h.recorder.onData.mockClear();

    const line = '{"v":1,"type":"ready"}';
    h.fake.pushStdout('{"v":1,"type":');
    h.fake.pushStdout('"ready"}\n');

    await waitFor(() => h.bufferOutput.mock.calls.length === 1);

    const data = `${line}\n`;
    const expectedOffset = Buffer.byteLength(data, 'utf-8');
    expect(h.bufferOutput.mock.calls[0][2]).toBe(data);
    expect(h.recorder.onData).toHaveBeenCalledTimes(1);
    expect(h.recorder.onData).toHaveBeenCalledWith(data, expectedOffset, NEW_EPOCH);
    expect(h.worker.outputOffset).toBe(expectedOffset);
  });

  it('routes state events into activity broadcasts', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.globalActivity.mockClear();
    h.recorder.onActivityChange.mockClear();

    h.fake.pushStdout('{"v":1,"type":"state","state":"active"}\n');
    await waitFor(() => h.worker.activityState === 'active');

    expect(h.recorder.onActivityChange).toHaveBeenCalledWith('active');
    expect(h.globalActivity).toHaveBeenCalledWith(h.sessionId, h.workerId, 'active');
  });

  it('kills the subprocess after 5 consecutive malformed lines, and a valid line resets the counter', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    // 4 malformed then 1 valid resets → no kill.
    for (let i = 0; i < 4; i++) h.fake.pushStdout('garbage\n');
    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    for (let i = 0; i < 4; i++) h.fake.pushStdout('garbage\n');
    await waitFor(() => appendedLines(h.bufferOutput).includes('{"v":1,"type":"ready"}'));
    expect(h.fake.killSignals).toEqual([]);

    // Now 5 consecutive malformed → kill.
    for (let i = 0; i < 5; i++) h.fake.pushStdout('garbage\n');
    await waitFor(() => h.fake.killSignals.length > 0);
    expect(h.fake.killSignals).toContain(9);
  });

  it('appends and forwards a recognized assistant-thinking-delta event like assistant-delta', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    const line = '{"v":1,"type":"assistant-thinking-delta","turnId":"t1","text":"hmm"}';
    h.fake.pushStdout(`${line}\n`);
    await waitFor(() => appendedLines(h.bufferOutput).includes(line));

    expect(h.fake.killSignals).toEqual([]);
    expect(appendedLines(h.bufferOutput)).toContain(line);
  });

  it('skips a parseable event with an unrecognized type WITHOUT incrementing the strike counter', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    // 5 forward-compat (unrecognized-type) lines in a row must NOT kill.
    for (let i = 0; i < 5; i++) {
      h.fake.pushStdout('{"v":1,"type":"future-event","foo":"bar"}\n');
    }
    // A recognized event after them still processes (proves the reader is live
    // and the unrecognized lines did not corrupt the stream / trip the counter).
    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await waitFor(() => appendedLines(h.bufferOutput).includes('{"v":1,"type":"ready"}'));

    expect(h.fake.killSignals).toEqual([]);
    // The unrecognized lines are skipped (not appended to the transcript).
    expect(appendedLines(h.bufferOutput)).not.toContain('{"v":1,"type":"future-event","foo":"bar"}');
  });

  it('counts a KNOWN type that fails its schema shape toward the strike counter', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    // `tool-call` is a recognized type but this line is missing its required
    // fields (turnId/callId/name/args) → genuine corruption → 5 in a row kills.
    for (let i = 0; i < 5; i++) h.fake.pushStdout('{"v":1,"type":"tool-call"}\n');
    await waitFor(() => h.fake.killSignals.length > 0);
    expect(h.fake.killSignals).toContain(9);
  });

  it('kills the subprocess on an oversized single line (> 1 MiB)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout('x'.repeat(1024 * 1024 + 10));
    await waitFor(() => h.fake.killSignals.length > 0);
    expect(h.fake.killSignals).toContain(9);
  });

  /**
   * agent-surface.md Phase 3. This is the seam that was open: the event was
   * added to the shared union and emitted by both engines, but never to
   * `KNOWN_EVENT_TYPES`, so the forward-compat gate dropped every occurrence
   * before schema-parse and before persistence. Every other test for this
   * event lives on the EMITTING side, in the schema, or in the client store --
   * none of them crosses the server's ingestion gate, which is exactly why
   * four waves of work did not notice.
   */
  it('appends a model-params-applied event: the forward-compat gate recognizes it', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    // `applied: false` deliberately -- a refusal is the one thing this event
    // reports that no other surface carries, so dropping it made a refused
    // live apply indistinguishable from a successful one.
    const line = '{"v":1,"type":"model-params-applied","applied":false}';
    h.fake.pushStdout(`${line}\n`);
    await waitFor(() => appendedLines(h.bufferOutput).includes(line));

    expect(appendedLines(h.bufferOutput)).toContain(line);
    // Recognized-and-shape-valid: no strike, so nothing killed the child.
    expect(h.fake.killSignals).toEqual([]);
  });
});

/**
 * `KNOWN_EVENT_TYPES` is DERIVED from `EmbeddedAgentEventSchema`'s union
 * options, so it cannot drift from the shared contract -- there is no second
 * list to fall behind, and no equality left to assert.
 *
 * What replaces drift is VACUITY. The derivation walks three valibot fields;
 * a change to any of them (a union restructured behind a wrapper, a `type`
 * discriminant renamed, an options array that resolves empty at module load)
 * would produce an empty or wrong set, and the gate would then drop EVERY
 * event -- silently, because dropping is what the forward-compat arm is for.
 * That is what this block pins, and it is the only thing worth pinning here.
 *
 * Reach measurement, two mutations, both run (workflow.md: a check's existence
 * is not its detection power). Each report is the FIRST assertion to fail --
 * the runner stops there rather than evaluating the rest.
 *
 * Reading the wrong union (`EmbeddedAgentServerEventSchema.options` in place
 * of `EmbeddedAgentEventSchema.options`):
 *
 *   expect(received).toContain(expected)
 *   Expected to contain: "model-params-applied"
 *   Received: [ "user-message", "turn-interrupted", "exited",
 *               "restore-failure-boundary", "restore-failure-declaration" ]
 *
 * Deriving nothing (`new Set<string>()`):
 *
 *   expect(received).toBeGreaterThan(expected)
 *   Expected: > 0
 *   Received: 0
 *
 * The sibling ingestion test in the stdout-stream block fails under both, by
 * timing out on an append that never happens.
 */
describe('KNOWN_EVENT_TYPES derivation', () => {
  it('derives a non-empty set from the SUBPROCESS union, not the server-authored one', () => {
    const derived = [...KNOWN_EVENT_TYPES];

    expect(derived.length).toBeGreaterThan(0);
    // By name, both directions: a member only the subprocess union has, and a
    // member only the server-authored union has. Together they identify WHICH
    // union was read, which a length check alone cannot.
    expect(derived).toContain('model-params-applied');
    expect(derived).not.toContain('exited');
  });
});

describe('EmbeddedAgentWorkerService initial-prompt delivery (Issue #1068)', () => {
  it('delivers session.initialPrompt as the first user message once, and persists the delivered flag', async () => {
    const h = setup({
      deliverInitialPromptOnActivation: true,
      initialPrompt: 'Please summarize the repo',
    });
    await h.service.activate(h.sessionId, h.workerId);
    const writesBeforeReady = h.fake.stdinWrites.length;
    h.persistSession.mockClear();

    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await waitFor(() => h.fake.stdinWrites.length > writesBeforeReady);

    const forwarded = JSON.parse(h.fake.stdinWrites[writesBeforeReady]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.text).toBe('Please summarize the repo');

    await waitFor(() => h.session.initialPromptDelivered === true);
    expect(h.persistSession).toHaveBeenCalledWith(h.session);
  });

  it('does NOT deliver a second time once initialPromptDelivered is already true', async () => {
    const h = setup({
      deliverInitialPromptOnActivation: true,
      initialPrompt: 'Please summarize the repo',
      initialPromptDelivered: true,
    });
    await h.service.activate(h.sessionId, h.workerId);
    const writesBeforeReady = h.fake.stdinWrites.length;
    h.persistSession.mockClear();

    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    // Give the async handler a chance to run; no user-message write should follow.
    await new Promise((r) => setTimeout(r, 40));

    expect(h.fake.stdinWrites.length).toBe(writesBeforeReady);
    expect(h.persistSession).not.toHaveBeenCalled();
  });

  it('does NOT deliver when the worker is not eligible (added later via the generic add-worker route)', async () => {
    const h = setup({
      deliverInitialPromptOnActivation: false,
      initialPrompt: 'Please summarize the repo',
    });
    await h.service.activate(h.sessionId, h.workerId);
    const writesBeforeReady = h.fake.stdinWrites.length;
    h.persistSession.mockClear();

    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 40));

    expect(h.fake.stdinWrites.length).toBe(writesBeforeReady);
    expect(h.persistSession).not.toHaveBeenCalled();
  });

  it('does NOT deliver when session.initialPrompt is empty/undefined', async () => {
    const h = setup({ deliverInitialPromptOnActivation: true });
    await h.service.activate(h.sessionId, h.workerId);
    const writesBeforeReady = h.fake.stdinWrites.length;
    h.persistSession.mockClear();

    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 40));

    expect(h.fake.stdinWrites.length).toBe(writesBeforeReady);
    expect(h.persistSession).not.toHaveBeenCalled();
  });

  it('leaves initialPromptDelivered unset on send failure, so a later activation can retry', async () => {
    const h = setup({
      deliverInitialPromptOnActivation: true,
      initialPrompt: 'Please summarize the repo',
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();

    // Force the stdin write to throw (mirrors sendUserMessage's WRITE_FAILED path).
    h.worker.stdin!.write = () => {
      throw new Error('EPIPE');
    };

    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    // Bounded wait for the async delivery attempt to settle.
    await new Promise((r) => setTimeout(r, 40));

    expect(h.session.initialPromptDelivered).toBeUndefined();
    expect(h.persistSession).not.toHaveBeenCalled();
  });
});

describe('EmbeddedAgentWorkerService sdk-session-id event handling (SDK Engine Phase 1)', () => {
  it('updates worker.sdkSessionId and persists the session', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();

    expect(h.worker.sdkSessionId).toBeNull();

    h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"sdk-sess-abc"}\n');
    await waitFor(() => h.worker.sdkSessionId === 'sdk-sess-abc');

    expect(h.worker.sdkSessionId).toBe('sdk-sess-abc');
    expect(h.persistSession).toHaveBeenCalledWith(h.session);
  });

  it('last-write-wins on a second sdk-session-id event (session-replacement reseed)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"sdk-sess-first"}\n');
    await waitFor(() => h.worker.sdkSessionId === 'sdk-sess-first');

    h.persistSession.mockClear();
    h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"sdk-sess-second"}\n');
    await waitFor(() => h.worker.sdkSessionId === 'sdk-sess-second');

    expect(h.worker.sdkSessionId).toBe('sdk-sess-second');
    expect(h.persistSession).toHaveBeenCalledWith(h.session);
  });
});

// Scoped to the embedded-agent path only -- the PTY-backed agent-worker
// path computes the identical rule separately via resolveStartupIntent's
// `obligated` check in startup-intent.ts. See both functions' JSDoc for
// why the two are kept as family-scoped single writers rather than merged.
describe('hasUndeliveredInitialPrompt (Issue #1264)', () => {
  it('is true when all three conditions hold', () => {
    const worker = buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: true });
    const session = buildInternalWorktreeSession([worker], {
      initialPrompt: 'Please summarize the repo',
      initialPromptDelivered: false,
    });

    expect(hasUndeliveredInitialPrompt(worker, session)).toBe(true);
  });

  it('is false when deliverInitialPromptOnActivation is false', () => {
    const worker = buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: false });
    const session = buildInternalWorktreeSession([worker], {
      initialPrompt: 'Please summarize the repo',
      initialPromptDelivered: false,
    });

    expect(hasUndeliveredInitialPrompt(worker, session)).toBe(false);
  });

  it('is false when initialPromptDelivered is already true', () => {
    const worker = buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: true });
    const session = buildInternalWorktreeSession([worker], {
      initialPrompt: 'Please summarize the repo',
      initialPromptDelivered: true,
    });

    expect(hasUndeliveredInitialPrompt(worker, session)).toBe(false);
  });

  it('is false when initialPrompt is undefined', () => {
    const worker = buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: true });
    const session = buildInternalWorktreeSession([worker], {
      initialPromptDelivered: false,
    });

    expect(hasUndeliveredInitialPrompt(worker, session)).toBe(false);
  });

  it('is false when initialPrompt is whitespace-only', () => {
    const worker = buildInternalEmbeddedAgentWorker({ deliverInitialPromptOnActivation: true });
    const session = buildInternalWorktreeSession([worker], {
      initialPrompt: '   \n\t  ',
      initialPromptDelivered: false,
    });

    expect(hasUndeliveredInitialPrompt(worker, session)).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService and the reply of a prepare entry', () => {
  /** The real prepare state, fed by the service's own activity reports. */
  function preparing(h: ReturnType<typeof setup>) {
    const state = new ConversionPrepareState({
      isEmbeddedWorkerServing: (sessionId, workerId) => h.service.isServing(sessionId, workerId),
      findTerminalWorker: () => null,
      countWakeups: () => 0,
      countProcesses: () => 0,
      broadcastSession: async () => {},
    });
    h.globalActivity.mockImplementation((...args: unknown[]) => {
      state.onActivity(args[0] as string, args[1] as string, args[2] as AgentActivityState);
    });
    state.begin(h.sessionId, h.workerId);
    state.publish(h.sessionId);
    return state;
  }

  /** One state line of the loop on stdout, read by the service. */
  async function report(h: ReturnType<typeof setup>, fake: FakeSpawn, activity: 'active' | 'idle') {
    const before = h.globalActivity.mock.calls.length;
    fake.pushStdout(`{"v":1,"type":"state","state":"${activity}"}\n`);
    await waitFor(() => h.globalActivity.mock.calls.length > before);
  }

  it('marks the entry ready at the end of a turn of a process nobody is stopping', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const state = preparing(h);
    state.handOffListener(h.sessionId)();

    await report(h, h.fake, 'active');
    await report(h, h.fake, 'idle');

    expect(state.read(h.sessionId)?.ready).toBe(true);
  });

  it('does not count the idle reported while the process is being stopped, and drops what it had counted', async () => {
    const first = makeFakeSpawn();
    const second = makeFakeSpawn();
    let spawned = 0;
    const h = setup({ spawnAsUserFnOverride: (opts) => [first, second][spawned++]!.fn(opts) });
    await h.service.activate(h.sessionId, h.workerId);
    const state = preparing(h);
    state.handOffListener(h.sessionId)();
    await report(h, first, 'active');

    const stopping = h.service.deactivate(h.sessionId, h.workerId);
    // The turn the loop cancels as it shuts down.
    await report(h, first, 'idle');
    expect(h.worker.subprocess).not.toBeNull();
    expect(state.read(h.sessionId)?.ready).toBe(false);
    first.simulateExit(0);
    await stopping;

    // Nothing was handed to the next process.
    await h.service.activate(h.sessionId, h.workerId);
    await report(h, second, 'active');
    await report(h, second, 'idle');
    expect(state.read(h.sessionId)?.ready).toBe(false);

    state.handOffListener(h.sessionId)();
    await report(h, second, 'active');
    await report(h, second, 'idle');
    expect(state.read(h.sessionId)?.ready).toBe(true);
  });
});

describe('EmbeddedAgentWorkerService exit handling', () => {
  it('reports the idle of an exit with the subprocess already gone, so it can be told from the end of a turn', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const seen: Array<{ state: unknown; running: boolean }> = [];
    h.globalActivity.mockImplementation((...args: unknown[]) => {
      seen.push({ state: args[2], running: h.worker.subprocess !== null });
    });

    h.fake.simulateExit(1);
    await waitFor(() => seen.length === 1);

    expect(seen).toEqual([{ state: 'idle', running: false }]);
  });

  it('appends an exited event, revokes the token, clears the handle, and reports unexpected on crash', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    expect(appendedLines(h.bufferOutput)).toContain('{"v":1,"type":"exited","code":1,"reason":"unexpected"}');
    expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    expect(h.worker.subprocess).toBeNull();
    expect(h.worker.stdin).toBeNull();
    expect(h.recorder.onExit).toHaveBeenCalledWith(1, null, 'unexpected');
    expect(h.globalExit).toHaveBeenCalledWith(h.sessionId, h.workerId, 1, 'unexpected');
  });

  it('reports a managed reason when the exit follows deactivate', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    expect(h.recorder.onExit).toHaveBeenCalledWith(0, null, 'managed');
    expect(h.fake.killSignals).toEqual([]);
  });

  it('ignores a stale exit from a superseded subprocess (does not touch the current handle/token)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    // Simulate a newer activation having already replaced the live subprocess
    // handle (distinct object from the original fake's subprocess).
    const newer = makeFakeSpawn();
    const replacement = newer.fn({ username: 'x', command: 'c' });
    h.worker.subprocess = replacement.subprocess;
    h.worker.stdin = replacement.stdin;

    h.revokeByWorker.mockClear();
    h.bufferOutput.mockClear();
    h.globalExit.mockClear();

    // Fire the ORIGINAL (now superseded) subprocess's exit.
    h.fake.simulateExit(1);
    // Bounded wait: the stale exit's observer chain (exited -> streamsDone ->
    // handleExit) completes within microtasks; if the guard were absent it
    // would null worker.subprocess and revoke the token within this window.
    await new Promise((r) => setTimeout(r, 40));

    // The CURRENT (replacement) handle and the token must be untouched.
    expect(h.worker.subprocess).toBe(replacement.subprocess);
    expect(h.worker.stdin).toBe(replacement.stdin);
    expect(h.revokeByWorker).not.toHaveBeenCalled();
    expect(appendedLines(h.bufferOutput).some((l) => l.includes('"type":"exited"'))).toBe(false);
    expect(h.globalExit).not.toHaveBeenCalled();
  });
});

/** Pull the single `exited` row out of a test's appended lines, parsed. */
function findExitedRow(bufferOutput: ReturnType<typeof mock>): Record<string, unknown> {
  const line = appendedLines(bufferOutput).find((l) => l.includes('"type":"exited"'));
  if (line === undefined) throw new Error('expected an "exited" row to have been appended');
  return JSON.parse(line) as Record<string, unknown>;
}

describe('EmbeddedAgentWorkerService exit handling — stderr tail (Issue #1454)', () => {
  it('carries the stderr tail on an unexpected exit', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    h.fake.pushStderr('stderr line one\n');
    h.fake.pushStderr('stderr line two\n');
    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    const row = findExitedRow(h.bufferOutput);
    expect(row.reason).toBe('unexpected');
    expect(row.stderrTail).toBe('stderr line one\nstderr line two\n');
  });

  it('retains only the LAST STDERR_TAIL_CAP characters', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const startMarker = 'START_MARKER_XYZ';
    const endMarker = 'END_MARKER_ABC';
    const filler = 'x'.repeat(2000);
    // Total pushed length (~6000 chars) comfortably exceeds the 2048
    // UTF-16 code-unit cap, so the start marker is guaranteed to fall
    // outside the retained window regardless of exactly where the cap
    // boundary lands.
    h.fake.pushStderr(startMarker + filler);
    h.fake.pushStderr(filler);
    h.fake.pushStderr(filler + endMarker);
    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    const row = findExitedRow(h.bufferOutput);
    const tail = row.stderrTail as string;
    expect(tail.length).toBeLessThanOrEqual(2048);
    expect(tail).toContain(endMarker);
    expect(tail).not.toContain(startMarker);
  });

  it('a managed exit (deactivate) carries no stderrTail even when stderr was written', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    h.fake.pushStderr('some warning output that must not leak into a managed exit row');
    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    const row = findExitedRow(h.bufferOutput);
    expect(row.reason).toBe('managed');
    expect(Object.hasOwn(row, 'stderrTail')).toBe(false);
  });

  it('an unexpected exit with empty stderr has no stderrTail key', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    const row = findExitedRow(h.bufferOutput);
    expect(row.reason).toBe('unexpected');
    expect(Object.hasOwn(row, 'stderrTail')).toBe(false);
  });

  it('the tail is per-incarnation: a fresh incarnation starts with an empty buffer', async () => {
    const multi = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: multi.fn });

    // Incarnation 1: writes stderr, then exits unexpectedly.
    await h.service.activate(h.sessionId, h.workerId);
    multi.children[0].pushStderr('leaked from incarnation 1, must not survive into incarnation 2');
    multi.children[0].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    // Incarnation 2: a fresh activation on the same worker, no stderr written.
    await h.service.activate(h.sessionId, h.workerId);
    multi.children[1].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    const rows = appendedLines(h.bufferOutput)
      .filter((l) => l.includes('"type":"exited"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.stderrTail).toBe('leaked from incarnation 1, must not survive into incarnation 2');
    expect(Object.hasOwn(rows[1] ?? {}, 'stderrTail')).toBe(false);
  });
});

// -----------------------------------------------------------------------
// Issue #1230: feeding spawnAsUser consumers must close the stdin sink at
// teardown so the OS pipe fd is released deterministically instead of being
// left for incidental GC (same unsound pattern Issue #1196 flagged for PTY
// master fds). Two teardown sites: the exit observer (handleExit) and the
// activation-failure catch in runActivation (for a failure occurring after
// spawn but before the exit observer is registered).
// -----------------------------------------------------------------------
describe('EmbeddedAgentWorkerService stdin sink teardown (Issue #1230)', () => {
  it('closes the stdin sink exactly once when the subprocess exits (handleExit)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.simulateExit(0);
    await waitFor(() => h.worker.subprocess === null);

    expect(h.fake.endCount()).toBe(1);
  });

  it('completes exit cleanup without throwing when the stdin sink throws on end() (broken pipe)', async () => {
    const h = setup({ spawnEndThrows: true });
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    // Cleanup ran to completion (revoke, null fields, fire onExit) despite
    // the sink throwing on end() -- `endStdinSafely` swallows it internally.
    expect(h.worker.subprocess).toBeNull();
    expect(h.worker.stdin).toBeNull();
    expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    expect(h.recorder.onExit).toHaveBeenCalledWith(1, null, 'unexpected');
    expect(h.fake.endCount()).toBe(1);
  });

  it('closes the spawned stdin sink when a post-spawn step fails before the exit observer is registered', async () => {
    // The init command write (runActivation Step 6) is the only step between
    // assigning the spawned stdin handle and registering the exit observer
    // (Step 7). Forcing it to throw exercises the activation-failure catch's
    // teardown path with a live (never-observed) stdin sink.
    const h = setup();
    h.fake.setOnStdinWrite(() => {
      throw new Error('EPIPE: broken pipe during init write');
    });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('EPIPE');

    expect(h.worker.subprocess).toBeNull();
    expect(h.worker.stdin).toBeNull();
    expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    expect(h.fake.endCount()).toBe(1);
  });
});

describe('EmbeddedAgentWorkerService.sendUserMessage', () => {
  it('rejects a second concurrent message synchronously (turn in progress)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const p1 = h.service.sendUserMessage(h.sessionId, h.workerId, 'first');
    const p2 = h.service.sendUserMessage(h.sessionId, h.workerId, 'second');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2).toEqual({ ok: false, code: 'TURN_IN_PROGRESS', error: 'turn in progress' });
  });

  it('forwards the user-message command to stdin BEFORE appending the persisted event', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    // Record ordering at CALL-TIME on both sides: 'append' when bufferOutput
    // fires, 'forward' at the moment stdin.write happens (not after the async
    // call resolves — that would make the ordering assertion vacuous). Hooks
    // are installed AFTER activate so the init write is not recorded.
    const order: string[] = [];
    h.bufferOutput.mockImplementation(() => {
      order.push('append');
    });
    h.fake.setOnStdinWrite(() => {
      order.push('forward');
    });

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    expect(res.ok).toBe(true);

    // Both were recorded at call-time; forward must strictly precede append,
    // so a WRITE_FAILED (stdin throws) never leaves a persisted/broadcast
    // echo for a message the loop never actually received. Since neither
    // call is async, this ordering doesn't affect replay stability.
    expect(order).toEqual(['forward', 'append']);

    // The forwarded command shape matches the user-message.
    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.text).toBe('hello');
    if (res.ok && 'id' in res) expect(forwarded.id).toBe(res.id);

    // clientMessageId was omitted by the caller: the key must be entirely
    // absent (not present with an `undefined` value) on the appended event.
    const appended = JSON.parse(appendedLines(h.bufferOutput)[0]);
    expect('clientMessageId' in appended).toBe(false);
  });

  it('threads clientMessageId into the appended/broadcast event but NOT into the stdin command (loop protocol unchanged)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello', 'test-client-msg-id');
    expect(res.ok).toBe(true);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect(appended.clientMessageId).toBe('test-client-msg-id');

    // Loop protocol is correlation-agnostic: the stdin-forwarded command
    // must never carry clientMessageId, even when the caller supplied one.
    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded.type).toBe('user-message');
    expect('clientMessageId' in forwarded).toBe(false);
  });

  it('threads attachments into BOTH the stdin command and the appended/broadcast event (Issue #1571)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    const attachments = [{ path: '/tmp/upload/img.png', mimeType: 'image/png' }];
    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'see this', undefined, attachments);
    expect(res.ok).toBe(true);

    // Unlike clientMessageId, attachments IS part of the loop protocol -- the
    // subprocess resolves attachments into content parts (out of scope here,
    // see embedded-agent's own restore/engine tests), so it must reach stdin.
    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.attachments).toEqual(attachments);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect(appended.attachments).toEqual(attachments);
  });

  it('omits attachments entirely from BOTH the stdin command and the appended/broadcast event when none are sent (polarity pin, byte-identical to pre-#1571)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect('attachments' in forwarded).toBe(false);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect('attachments' in appended).toBe(false);
  });

  it('omits attachments when an empty array is sent, same as undefined (polarity pin)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello', undefined, []);
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect('attachments' in forwarded).toBe(false);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect('attachments' in appended).toBe(false);
  });

  it('wakes a worker with no live subprocess instead of rejecting (the delivery invariant)', async () => {
    // Idle eviction made delivery responsible for waking: the choke point
    // checks for a live subprocess, deliberately NOT for an evicted marker, so
    // "never activated" and "evicted" take the same path. A silent drop is not
    // representable here -- delivery either wakes the worker or fails loudly
    // (see embedded-agent-idle-eviction-service.test.ts for the failure half).
    const h = setup();
    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hi');

    expect(res.ok).toBe(true);
    expect(h.fake.captured.length).toBe(1);
    expect(h.fake.stdinWrites.some((w) => w.includes('"text":"hi"'))).toBe(true);
  });

  it('a plain sendUserMessage call never sets a notification marker on the appended event (Issue #1351 invariant)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    expect(res.ok).toBe(true);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect('notification' in appended).toBe(false);
  });

  it('rejects with code WRITE_FAILED when the stdin write throws, without persisting/broadcasting a phantom echo', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.worker.stdin).not.toBeNull();
    h.bufferOutput.mockClear();

    // Lowest-level mock: make the fake FileSink's write throw, mirroring a
    // real EPIPE/write failure on the underlying stdin stream.
    h.worker.stdin!.write = () => {
      throw new Error('EPIPE');
    };

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    expect(res).toEqual({ ok: false, code: 'WRITE_FAILED', error: 'failed to write to subprocess stdin' });

    // The loop never received the message, so no user-message event may be
    // persisted/broadcast for it -- a phantom echo would falsely resolve the
    // sending client's pending promise despite the WRITE_FAILED response.
    expect(h.bufferOutput).not.toHaveBeenCalled();
  });

  it('re-admits a message after the loop reports idle', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);

    const first = await h.service.sendUserMessage(h.sessionId, h.workerId, 'one');
    expect(first.ok).toBe(true);
    // A second message is rejected while the turn is active.
    expect((await h.service.sendUserMessage(h.sessionId, h.workerId, 'two')).ok).toBe(false);

    // Loop reports idle → turn clears.
    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.worker.activityState === 'idle');

    const third = await h.service.sendUserMessage(h.sessionId, h.workerId, 'three');
    expect(third.ok).toBe(true);
  });
});

describe('EmbeddedAgentWorkerService — slash-command interception (#1572)', () => {
  it('a /compact sent to an openai-api worker is intercepted: the command WRITTEN to stdin is {v:1,type:"compact"}, never user-message', async () => {
    // Required pin 1. Polarity: with the interception removed from
    // sendUserMessage (route straight to deliverUserTurn with no
    // commandOverride), this test fails -- the written command would be
    // `{v:1, type:'user-message', ...}` instead.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, '/compact');
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded).toEqual({ v: 1, type: 'compact' });
  });

  it('the persisted transcript still gets a normal user-message event with text "/compact"', async () => {
    // Required pin 2: the interception changes only the WIRE command, never
    // the PERSISTED event -- the user sees exactly what they typed.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, '/compact');
    expect(res.ok).toBe(true);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect(appended.text).toBe('/compact');
    if (res.ok && 'id' in res) expect(appended.id).toBe(res.id);
  });

  it('a /compact sent WITH an attachment on an openai-api worker: stdin still gets the bare compact command, and the persisted event carries NO attachments', async () => {
    // Architect ruling (#1584, on the interaction the #1587 merge created):
    // `commandOverride` already strips attachments from the WIRE command --
    // the engine never sees them for a console-handled command. But the
    // PERSISTED event must mirror that, not just the wire: #1587 documents a
    // persisted user-message row's `attachments` as "mirrors the originating
    // command's attachments", and restore re-resolves every row's
    // attachments from that field. Leaving `attachments` on the persisted
    // event here would seed a restored conversation with an image the live
    // turn never actually delivered.
    //
    // Polarity: reverting `hasAttachments`'s `opts.commandOverride ===
    // undefined` guard (i.e. computing it from `opts.attachments` alone,
    // unscoped) makes the persisted-event assertion below fail -- the row
    // would carry the attachment despite the wire command omitting it.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    const attachment = { path: '/tmp/fake-attachment.png', mimeType: 'image/png' };
    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, '/compact', undefined, [attachment]);
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded).toEqual({ v: 1, type: 'compact' });

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect(appended.text).toBe('/compact');
    expect(appended).not.toHaveProperty('attachments');
  });

  it('a /compact sent to a claude-sdk worker is NOT intercepted: writes user-message as before', async () => {
    // Required pin 3: the per-engine boundary. claude-sdk's own table entry
    // for `/compact` is `engine`-handled, so this worker must see the
    // ordinary forwarding path, guarding against a copy-paste bug that
    // accidentally intercepts the wrong engine.
    const h = setup({ definition: buildSdkDefinition() });
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, '/compact');
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.text).toBe('/compact');
  });

  it('a context-compacted event reported by the subprocess after a compact command was written reaches the persisted stream (round trip)', async () => {
    // Required pin 4: the outbound interception plus the INBOUND round
    // trip -- a `context-compacted` boundary the subprocess reports back is
    // not itself special-cased, but this pins that the ordinary NDJSON
    // stdout pipeline still carries it through after a `compact` command
    // (as opposed to a `user-message`) was the one written.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    const res = await h.service.sendUserMessage(h.sessionId, h.workerId, '/compact');
    expect(res.ok).toBe(true);

    h.fake.pushStdout('{"v":1,"type":"context-compacted","source":"manual"}\n');
    await waitFor(() =>
      appendedLines(h.bufferOutput).some((line) => JSON.parse(line).type === 'context-compacted'),
    );

    const compactedLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'context-compacted',
    );
    expect(JSON.parse(compactedLine!)).toMatchObject({ v: 1, type: 'context-compacted', source: 'manual' });
  });

  it('CONSOLE_SLASH_COMMAND_HANDLERS keys exactly equal the flattened set of console-handled command names in EMBEDDED_AGENT_SLASH_COMMANDS', () => {
    // Required pin 5 (mechanical containment): fails if a new `console`
    // entry is added to the shared table with no matching handler here, and
    // fails if a handler exists with no matching table entry.
    const consoleHandledNames = new Set<string>();
    for (const commands of Object.values(EMBEDDED_AGENT_SLASH_COMMANDS)) {
      for (const command of commands) {
        if (command.handledBy === 'console') consoleHandledNames.add(command.name);
      }
    }
    expect(new Set(Object.keys(CONSOLE_SLASH_COMMAND_HANDLERS))).toEqual(consoleHandledNames);
  });

  it('resolveConsoleSlashCommandOverride returns null for a claude-sdk engine even though the same text is console-handled on openai-api', () => {
    expect(resolveConsoleSlashCommandOverride('claude-sdk', '/compact')).toBeNull();
    expect(resolveConsoleSlashCommandOverride('openai-api', '/compact')).toEqual({ v: 1, type: 'compact' });
  });

  it('resolveConsoleSlashCommandOverride trims whitespace and returns null for a non-matching string', () => {
    expect(resolveConsoleSlashCommandOverride('openai-api', '  /compact  ')).toEqual({ v: 1, type: 'compact' });
    expect(resolveConsoleSlashCommandOverride('openai-api', 'please /compact this')).toBeNull();
  });

  it('resolveConsoleSlashCommandOverride matches by first token: trailing arguments are ignored (Architect ruling, #1584)', () => {
    expect(resolveConsoleSlashCommandOverride('openai-api', '/compact extra args')).toEqual({ v: 1, type: 'compact' });
  });

  it('resolveConsoleSlashCommandOverride does NOT match a different word that merely shares a prefix', () => {
    expect(resolveConsoleSlashCommandOverride('openai-api', '/compactx')).toBeNull();
  });

  it('resolveConsoleSlashCommandOverride delegates to the shared matchSlashCommand rather than reimplementing the match rule', () => {
    // Delegation pin (#1572): spies on the shared package's live binding of
    // matchSlashCommand and forces it to return null. If this function
    // reimplemented the match locally (instead of calling through the
    // shared function), the spy would have no effect and the assertion
    // below would fail on the wrong side (the real match would still fire).
    const spy = spyOn(shared, 'matchSlashCommand').mockReturnValue(null);
    try {
      expect(resolveConsoleSlashCommandOverride('openai-api', '/compact')).toBeNull();
    } finally {
      spy.mockRestore();
    }
    // Sanity: with the spy restored, the real (non-null) behavior returns.
    expect(resolveConsoleSlashCommandOverride('openai-api', '/compact')).toEqual({ v: 1, type: 'compact' });
  });
});

describe('EmbeddedAgentWorkerService.sendSystemNotification (Issue #1351)', () => {
  const NOTIFICATION_PARAMS: PtyNotificationParams = {
    kind: 'internal-message',
    tag: 'internal:message',
    fields: {
      source: 'session',
      from: 'sender-session-id',
      summary: 'Message from session sender-title',
      path: '/data/messages/m1.md',
    },
    intent: 'triage',
  };

  const TIMER_PARAMS: PtyNotificationParams = {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: {
      timerId: 't1',
      action: 'wake up and check the build',
      fireCount: '1',
      nextIntervalSeconds: '60',
      nextFireAt: '2026-01-01T00:01:00.000Z',
    },
    intent: 'inform',
  };

  it('delivers text to stdin and persists text IDENTICAL to buildPtyNotificationText(params) when no replyToSessionId is given', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const initWrites = h.fake.stdinWrites.length;
    h.bufferOutput.mockClear();

    // buildPtyNotificationText independently calls `new Date().toISOString()`
    // for the timestamp field both inside the production call and in this
    // test's own `expectedText` computation below. Without a frozen clock,
    // the two calls can straddle a millisecond boundary on a loaded CI
    // runner, producing two different timestamps and failing the
    // exact-equality assertion for a reason unrelated to whether the two
    // call paths actually agree (see pty-notification.test.ts, Issue #1321,
    // for the identical pattern this mirrors).
    setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    let res: Awaited<ReturnType<typeof h.service.sendSystemNotification>>;
    let expectedText: string;
    try {
      res = await h.service.sendSystemNotification(h.sessionId, h.workerId, NOTIFICATION_PARAMS);
      expectedText = buildPtyNotificationText(NOTIFICATION_PARAMS);
    } finally {
      setSystemTime();
    }
    expect(res.ok).toBe(true);

    const forwarded = JSON.parse(h.fake.stdinWrites[initWrites]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.text).toBe(expectedText);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    expect(userMessageLine).toBeDefined();
    const appended = JSON.parse(userMessageLine!);
    expect(appended.text).toBe(expectedText);
  });

  it('appends buildReplyInstructions(id) as a suffix when replyToSessionId is set, without changing notification.kind/summary', async () => {
    const hNoReply = setup();
    await hNoReply.service.activate(hNoReply.sessionId, hNoReply.workerId);
    hNoReply.bufferOutput.mockClear();

    const hReply = setup();
    await hReply.service.activate(hReply.sessionId, hReply.workerId);
    hReply.bufferOutput.mockClear();

    // This test compares the persisted TEXT of two independent
    // sendSystemNotification calls byte-for-byte (modulo the reply-
    // instructions suffix). Each call independently stamps a
    // `new Date().toISOString()` timestamp via buildPtyNotificationText, so
    // without a frozen clock the two calls could straddle a millisecond
    // boundary and produce two different timestamps, failing the equality
    // assertion below for a reason unrelated to what's under test (same
    // pattern as pty-notification.test.ts, Issue #1321).
    setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    let resNoReply: Awaited<ReturnType<typeof hNoReply.service.sendSystemNotification>>;
    let resReply: Awaited<ReturnType<typeof hReply.service.sendSystemNotification>>;
    try {
      resNoReply = await hNoReply.service.sendSystemNotification(
        hNoReply.sessionId,
        hNoReply.workerId,
        NOTIFICATION_PARAMS,
      );
      resReply = await hReply.service.sendSystemNotification(
        hReply.sessionId,
        hReply.workerId,
        NOTIFICATION_PARAMS,
        { replyToSessionId: 'sender-session-id' },
      );
    } finally {
      setSystemTime();
    }
    expect(resNoReply.ok).toBe(true);
    expect(resReply.ok).toBe(true);

    const lineNoReply = appendedLines(hNoReply.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    const appendedNoReply = JSON.parse(lineNoReply!);
    const lineReply = appendedLines(hReply.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    const appendedReply = JSON.parse(lineReply!);

    // Persisted text ends with the exact reply-instructions suffix.
    expect(appendedReply.text.endsWith(buildReplyInstructions('sender-session-id'))).toBe(true);
    // The base text (without the suffix) is unchanged from the no-reply case.
    expect(appendedReply.text).toBe(appendedNoReply.text + buildReplyInstructions('sender-session-id'));

    // notification.kind/summary are byte-identical between the two cases --
    // the reply-instructions suffix must never leak into the collapsed-row
    // fields (architect ruling).
    expect(appendedReply.notification).toEqual(appendedNoReply.notification);
  });

  it('sets notification.summary from fields.summary for a kind whose fields carry one (internal-message)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    await h.service.sendSystemNotification(h.sessionId, h.workerId, NOTIFICATION_PARAMS);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    const appended = JSON.parse(userMessageLine!);
    expect(appended.notification).toEqual({
      kind: 'internal-message',
      summary: 'Message from session sender-title',
    });
  });

  it('omits the summary key entirely (not merely undefined) for a kind whose fields carry no summary (internal-timer)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();

    await h.service.sendSystemNotification(h.sessionId, h.workerId, TIMER_PARAMS);

    const userMessageLine = appendedLines(h.bufferOutput).find(
      (line) => JSON.parse(line).type === 'user-message',
    );
    const appended = JSON.parse(userMessageLine!);
    expect(appended.notification).toEqual({ kind: 'internal-timer' });
    expect('summary' in appended.notification).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService — mid-turn notification queue (R3, Issue #1574)', () => {
  const TIMER_PARAMS: PtyNotificationParams = {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: {
      timerId: 't1',
      action: 'check the build',
      fireCount: '1',
      nextIntervalSeconds: '60',
      nextFireAt: '2026-01-01T00:01:00.000Z',
    },
    intent: 'inform',
  };

  function withTimerId(timerId: string): PtyNotificationParams {
    return { ...TIMER_PARAMS, fields: { ...TIMER_PARAMS.fields, timerId } };
  }

  it('q1: a system notification that arrives mid-turn is queued ({ ok: true, queued: true }), not written to stdin until state:idle, then delivered as the next turn', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);

    const first = await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    expect(first.ok).toBe(true);
    const stdinWritesBeforeQueue = h.fake.stdinWrites.length;

    const res = await h.service.sendSystemNotification(h.sessionId, h.workerId, TIMER_PARAMS);
    expect(res).toEqual({ ok: true, queued: true });
    // Not delivered yet -- still mid the first turn.
    expect(h.fake.stdinWrites.length).toBe(stdinWritesBeforeQueue);

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length > stdinWritesBeforeQueue);

    const forwarded = JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue]);
    expect(forwarded.type).toBe('user-message');
    expect(forwarded.text).toContain('[internal:timer]');

    const userMessageLine = appendedLines(h.bufferOutput)
      .map((line) => JSON.parse(line) as { type: string; notification?: { kind: string } })
      .find((event) => event.type === 'user-message' && event.notification !== undefined);
    expect(userMessageLine?.notification).toEqual({ kind: 'internal-timer' });
  });

  it('boundary compaction: with no idle between the turn and the compaction, a queued notification is written only after the closing idle, and sendUserMessage meanwhile answers TURN_IN_PROGRESS', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);
    const first = await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    expect(first.ok).toBe(true);
    const writesBefore = h.fake.stdinWrites.length;
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, TIMER_PARAMS)).toEqual({
      ok: true,
      queued: true,
    });

    // The turn's end as the loop reports it when a compaction follows.
    h.fake.pushStdout('{"v":1,"type":"state","state":"active"}\n');
    h.fake.pushStdout('{"v":1,"type":"assistant-message","turnId":"t1","text":"reply"}\n');
    h.fake.pushStdout('{"v":1,"type":"state","state":"active"}\n');
    // Lines are handled in order: once the marker is appended, everything before it was handled.
    h.fake.pushStdout('{"v":1,"type":"context-compacted","source":"auto"}\n');
    await waitFor(() => appendedLines(h.bufferOutput).some((line) => line.includes('context-compacted')));

    expect(await h.service.sendUserMessage(h.sessionId, h.workerId, 'during compaction')).toEqual({
      ok: false,
      code: 'TURN_IN_PROGRESS',
      error: 'turn in progress',
    });
    expect(h.fake.stdinWrites.length).toBe(writesBefore);

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length > writesBefore);
    expect(h.fake.stdinWrites.length).toBe(writesBefore + 1);
    expect(JSON.parse(h.fake.stdinWrites[writesBefore]).text).toContain('[internal:timer]');
  });

  it('q2: two queued notifications are delivered in order, one per state:idle event', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    const stdinWritesBeforeQueue = h.fake.stdinWrites.length;

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withTimerId('q-1'))).toEqual({ ok: true, queued: true });
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withTimerId('q-2'))).toEqual({ ok: true, queued: true });
    expect(h.fake.stdinWrites.length).toBe(stdinWritesBeforeQueue);

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length === stdinWritesBeforeQueue + 1);
    expect(JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue]).text).toContain('timerId=q-1');

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length === stdinWritesBeforeQueue + 2);
    expect(JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue + 1]).text).toContain('timerId=q-2');
  });

  it('q3: the 33rd enqueue drops the oldest entry (FIFO overflow at MAX_PENDING_NOTIFICATIONS=32), keeping the 32 most recent', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');

    // Enqueue 33 -- timerId 'o-1' (oldest) through 'o-33' (newest).
    for (let i = 1; i <= 33; i++) {
      expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withTimerId(`o-${i}`))).toEqual({
        ok: true,
        queued: true,
      });
    }

    // Flush all remaining entries: 32 idle events (each completes the
    // previously-flushed turn and starts the next queued one).
    const deliveredTimerIds: string[] = [];
    for (let i = 0; i < 32; i++) {
      const before = h.fake.stdinWrites.length;
      h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
      await waitFor(() => h.fake.stdinWrites.length > before);
      const forwarded = JSON.parse(h.fake.stdinWrites[before]) as { text: string };
      const match = forwarded.text.match(/timerId=(o-\d+)/);
      deliveredTimerIds.push(match ? match[1] : 'NO_MATCH');
    }

    // 'o-1' (the oldest, dropped on the 33rd enqueue) never appears; the 32
    // survivors are delivered oldest-remaining-first ('o-2'..'o-33').
    expect(deliveredTimerIds).toHaveLength(32);
    expect(deliveredTimerIds).not.toContain('o-1');
    expect(deliveredTimerIds[0]).toBe('o-2');
    expect(deliveredTimerIds[31]).toBe('o-33');
    // No 34th delivery -- the queue is empty after 32 flushes.
    const stdinWritesAfterAllFlushes = h.fake.stdinWrites.length;
    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.fake.stdinWrites.length).toBe(stdinWritesAfterAllFlushes);
  });

  it('q4: a queued notification does not survive the worker exiting and being reactivated (no stranded phantom turn on a later incarnation)', async () => {
    // Two real incarnations are needed here (one fake subprocess cannot be
    // exited and then reactivated -- its streams are permanently closed),
    // so this uses makeMultiChildFakeSpawn (defined below in this file,
    // hoisted) rather than the single-child `setup()` default.
    const multi = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: multi.fn });

    await h.service.activate(h.sessionId, h.workerId);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withTimerId('stranded'))).toEqual({
      ok: true,
      queued: true,
    });

    // Kill incarnation 1 WITHOUT ever letting the busy turn go idle -- the
    // queued notification was never delivered to this incarnation.
    multi.children[0].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    // Reactivate incarnation 2 (a brand-new Runtime) and drive it to idle --
    // if the queue had somehow survived onto the new runtime, this idle
    // would deliver the stranded notification as a phantom turn.
    await h.service.activate(h.sessionId, h.workerId);
    h.bufferOutput.mockClear();
    multi.children[1].pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.bufferOutput.mock.calls.length > 0);
    // Let any (incorrect) continuation of the same handleLoopLine call
    // complete before checking for its absence -- deliverUserTurn/
    // ensureDeliverable resolve via microtasks only for an already-live
    // subprocess, well within this margin.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(multi.children[1].stdinWrites.some((w) => w.includes('timerId=stranded'))).toBe(false);
  });

  it('R4: sendSystemNotification on a dormant (never-activated) worker activates it, and the resulting persisted user-message row carries the notification marker', async () => {
    // Idle eviction made delivery responsible for waking a worker with no
    // live subprocess -- see EmbeddedAgentWorkerService.sendUserMessage's
    // "wakes a worker with no live subprocess instead of rejecting" test
    // above for the sendUserMessage half; this is the sendSystemNotification
    // half (Issue #1574 R4, the seam's activation-on-delivery for a timer/
    // conditional-wakeup target that has been idle-evicted or never activated).
    const h = setup();
    expect(h.fake.captured.length).toBe(0);

    const res = await h.service.sendSystemNotification(h.sessionId, h.workerId, withTimerId('wake-me'));
    expect(res.ok).toBe(true);
    expect(h.fake.captured.length).toBe(1);

    const userMessageLine = appendedLines(h.bufferOutput)
      .map((line) => JSON.parse(line) as { type: string; notification?: { kind: string } })
      .find((event) => event.type === 'user-message' && event.notification !== undefined);
    expect(userMessageLine?.notification).toEqual({ kind: 'internal-timer' });
    expect(h.fake.stdinWrites.some((w) => w.includes('timerId=wake-me'))).toBe(true);
  });

  it('q5 (negative control): human sendUserMessage mid-turn still rejects with TURN_IN_PROGRESS -- it is never queued', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const first = await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    expect(first.ok).toBe(true);

    const second = await h.service.sendUserMessage(h.sessionId, h.workerId, 'also busy');
    expect(second).toEqual({ ok: false, code: 'TURN_IN_PROGRESS', error: 'turn in progress' });

    // Confirm idle doesn't deliver a phantom second turn -- there was
    // nothing queued.
    const stdinWritesBeforeIdle = h.fake.stdinWrites.length;
    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.worker.activityState === 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.fake.stdinWrites.length).toBe(stdinWritesBeforeIdle);
  });

  it('q6: three internal-process notifications queued mid-turn are delivered over three idles in order (kind-agnostic queue, Issue #1574 PR B)', async () => {
    // PR A's q1-q5 tests above only exercise the generic mid-turn queue
    // with internal-timer/internal-conditional-wakeup kinds. This proves the
    // same FIFO queue integrates correctly with run_process's internal-
    // process notifications too -- the queue itself has no per-kind branching.
    function withProcessId(processId: string): PtyNotificationParams {
      return {
        kind: 'internal-process',
        tag: 'internal:process',
        fields: { processId, command: 'echo hi', message: `chunk ${processId}` },
        intent: 'triage',
      };
    }

    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    const stdinWritesBeforeQueue = h.fake.stdinWrites.length;

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withProcessId('proc-1'))).toEqual({
      ok: true,
      queued: true,
    });
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withProcessId('proc-2'))).toEqual({
      ok: true,
      queued: true,
    });
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, withProcessId('proc-3'))).toEqual({
      ok: true,
      queued: true,
    });
    expect(h.fake.stdinWrites.length).toBe(stdinWritesBeforeQueue);

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length === stdinWritesBeforeQueue + 1);
    expect(JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue]).text).toContain("message='chunk proc-1'");

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length === stdinWritesBeforeQueue + 2);
    expect(JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue + 1]).text).toContain("message='chunk proc-2'");

    h.fake.pushStdout('{"v":1,"type":"state","state":"idle"}\n');
    await waitFor(() => h.fake.stdinWrites.length === stdinWritesBeforeQueue + 3);
    expect(JSON.parse(h.fake.stdinWrites[stdinWritesBeforeQueue + 2]).text).toContain("message='chunk proc-3'");
  });
});

describe('EmbeddedAgentWorkerService — the init command\'s compaction config', () => {
  it('carries the WORKER\'s toggle plus the definition\'s window and threshold', async () => {
    const h = setup({
      definition: buildDefinition({
        contextWindowTokens: 128000,
        compaction: { threshold: 0.7 },
      }),
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.compaction).toEqual({
      auto: true,
      contextWindowTokens: 128000,
      threshold: 0.7,
    });
  });

  it('omits contextWindowTokens and threshold when the definition configures neither', async () => {
    // Absent, not null or 0: the loop reads an absent window as "auto
    // compaction can never fire", which is a different state from any number
    // we could have substituted.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.compaction).toEqual({ auto: true });
  });

  it('includes contextWindowTokens: 0 (a declared, not merely falsy, value) -- resolveEffectiveContextWindow checks `!== undefined`, not truthiness (#1556)', async () => {
    const h = setup({ definition: buildDefinition({ contextWindowTokens: 0 }) });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.compaction).toEqual({ auto: true, contextWindowTokens: 0 });
  });

  it('reflects a worker whose toggle is OFF', async () => {
    const h = setup();
    h.worker.autoCompaction = false;
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.compaction.auto).toBe(false);
  });
});

function buildSdkDefinition(): EmbeddedAgentDefinition {
  return {
    id: 'def-sdk',
    name: 'Claude',
    engine: 'claude-sdk',
    provider: { model: 'claude-sonnet-5' },
    isBuiltIn: true,
    createdBy: 'system',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('EmbeddedAgentWorkerService — model/reasoningEffort override composition (agent-surface.md Ruling 3, #1554)', () => {
  it('threads a worker-level model override into the openai-api init command, beating the definition default', async () => {
    const h = setup();
    h.worker.model = 'gpt-4o-mini';
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.model).toBe('gpt-4o-mini');
  });

  it('threads a worker-level reasoningEffort override into the openai-api init command as `reasoningEffort`', async () => {
    const h = setup();
    h.worker.reasoningEffort = 'medium';
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.reasoningEffort).toBe('medium');
  });

  it('omits `reasoningEffort` entirely on the openai-api arm when no worker override is set', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('reasoningEffort' in first.provider).toBe(false);
  });

  it('threads a worker-level model override into the claude-sdk init command, beating the definition default', async () => {
    const h = setup({ definition: buildSdkDefinition() });
    h.worker.model = 'claude-opus-5';
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.model).toBe('claude-opus-5');
  });

  it('threads a worker-level reasoningEffort override into the claude-sdk init command as `effort` (different wire key than the openai-api arm)', async () => {
    const h = setup({ definition: buildSdkDefinition() });
    h.worker.reasoningEffort = 'high';
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.effort).toBe('high');
    expect('reasoningEffort' in first.provider).toBe(false);
  });

  it('omits `effort` entirely on the claude-sdk arm when the override value is outside the accepted domain -- a defensive narrow, not a second validation layer (the LOUD reject happens upstream at creation time, #1554 Wave 2b)', async () => {
    const h = setup({ definition: buildSdkDefinition() });
    h.worker.reasoningEffort = 'not-a-real-level';
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('effort' in first.provider).toBe(false);
  });

  it('passes through definition.provider.supportsImages: true into the openai-api init command (Issue #1571, no per-worker override concept)', async () => {
    const h = setup({
      definition: buildDefinition({
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b', apiKeyRef: 'openai', supportsImages: true },
      }),
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.supportsImages).toBe(true);
  });

  it('passes through an unset definition.provider.supportsImages as undefined on the openai-api init command', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.supportsImages).toBeUndefined();
  });

  it('live-reads the definition default when no worker override is set -- a definition edit AFTER worker creation is reflected at activation (no copy-at-creation, unlike the context-window override)', async () => {
    const definition = buildDefinition();
    const h = setup({ definition });
    // No worker-level override -- `worker.model` stays `null` (setup's default).
    // Mutate the DEFINITION after the worker was created, before activation.
    if (definition.engine === 'openai-api') {
      definition.provider.model = 'qwen3:72b';
    }
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.provider.model).toBe('qwen3:72b');
  });
});

describe('EmbeddedAgentWorkerService.forwardAutoCompaction', () => {
  it('forwards a set-auto-compaction command to a running subprocess', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    expect(h.service.forwardAutoCompaction(h.workerId, false)).toBe(true);

    expect(JSON.parse(h.fake.stdinWrites[before])).toEqual({
      v: 1,
      type: 'set-auto-compaction',
      enabled: false,
    });
  });

  it('forwards even while a turn is in flight', async () => {
    // Deliberately not gated on turnActive: the loop reads the flag at the
    // turn boundary, so recording it mid-turn is safe -- and gating would
    // silently drop the change for the length of a long turn, which is
    // exactly when a user reaches for the toggle.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'a long turn');
    const before = h.fake.stdinWrites.length;

    expect(h.service.forwardAutoCompaction(h.workerId, true)).toBe(true);

    expect(JSON.parse(h.fake.stdinWrites[before])).toEqual({
      v: 1,
      type: 'set-auto-compaction',
      enabled: true,
    });
  });

  it('returns false, without throwing, when there is no running subprocess', async () => {
    // The ordinary pre-activation / post-restart case. The caller has already
    // persisted the durable value and must not surface this as an error.
    const h = setup();
    expect(h.service.forwardAutoCompaction(h.workerId, false)).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService.applyModelParams', () => {
  it('forwards a set-model-params command carrying the whole triple to a running subprocess', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    expect(
      h.service.applyModelParams(h.workerId, {
        model: 'qwen3:72b',
        reasoningEffort: 'high',
        contextWindowTokens: 32_000,
      }),
    ).toBe(true);

    expect(JSON.parse(h.fake.stdinWrites[before])).toEqual({
      v: 1,
      type: 'set-model-params',
      model: 'qwen3:72b',
      reasoningEffort: 'high',
      contextWindowTokens: 32_000,
    });
  });

  it('carries nulls as nulls, never omitting a key (full state, never a delta)', async () => {
    // An absent key would be indistinguishable from "leave it alone" on the
    // subprocess side, which is exactly the delta semantics this command
    // exists to avoid.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    h.service.applyModelParams(h.workerId, {
      model: 'qwen3:32b',
      reasoningEffort: null,
      contextWindowTokens: null,
    });

    const command = JSON.parse(h.fake.stdinWrites[before]);
    expect('reasoningEffort' in command).toBe(true);
    expect('contextWindowTokens' in command).toBe(true);
    expect(command.reasoningEffort).toBeNull();
    expect(command.contextWindowTokens).toBeNull();
  });

  it('forwards even while a turn is in flight (not gated on turnActive)', async () => {
    // Same reasoning as forwardAutoCompaction above: this is a durable
    // configuration write that has already been persisted, and gating it
    // would silently drop the change for the length of a long turn.
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'a long turn');
    const before = h.fake.stdinWrites.length;

    expect(
      h.service.applyModelParams(h.workerId, {
        model: 'qwen3:72b',
        reasoningEffort: null,
        contextWindowTokens: null,
      }),
    ).toBe(true);
    expect(JSON.parse(h.fake.stdinWrites[before]).type).toBe('set-model-params');
  });

  it('returns false, without throwing, when there is no running subprocess', async () => {
    // The ordinary pre-activation / post-restart case. The caller has already
    // persisted the durable values and must not surface this as an error.
    const h = setup();
    expect(
      h.service.applyModelParams(h.workerId, {
        model: 'qwen3:32b',
        reasoningEffort: null,
        contextWindowTokens: null,
      }),
    ).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService.applyMcpServerPermissions (epic #1636 Phase 5 PR-2, Architect ruling B)', () => {
  it('forwards a set-mcp-servers command carrying (name, hash) pairs only to a running subprocess', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    expect(
      h.service.applyMcpServerPermissions(h.workerId, [{ name: 'chrome-devtools', hash: 'hash-1' }]),
    ).toEqual({ ok: true, live: true });

    expect(JSON.parse(h.fake.stdinWrites[before])).toEqual({
      v: 1,
      type: 'set-mcp-servers',
      allowedProjectMcpServers: [{ name: 'chrome-devtools', hash: 'hash-1' }],
    });
  });

  it('forwards an empty allowedProjectMcpServers array (revoking everything), never omitting the field', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    h.service.applyMcpServerPermissions(h.workerId, []);

    const command = JSON.parse(h.fake.stdinWrites[before]);
    expect('allowedProjectMcpServers' in command).toBe(true);
    expect(command.allowedProjectMcpServers).toEqual([]);
  });

  it('forwards even while a turn is in flight (not gated on turnActive)', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'a long turn');
    const before = h.fake.stdinWrites.length;

    expect(
      h.service.applyMcpServerPermissions(h.workerId, [{ name: 'chrome-devtools', hash: 'hash-1' }]),
    ).toEqual({ ok: true, live: true });
    expect(JSON.parse(h.fake.stdinWrites[before]).type).toBe('set-mcp-servers');
  });

  it('returns { ok: true, live: false }, without throwing, when there is no running subprocess (the dormant-worker case)', async () => {
    // The durable permission row is already written by the caller; a
    // dormant worker picks up the new value at its next activation.
    const h = setup({ definition: SDK_DEFINITION });
    expect(
      h.service.applyMcpServerPermissions(h.workerId, [{ name: 'chrome-devtools', hash: 'hash-1' }]),
    ).toEqual({ ok: true, live: false });
    // CodeRabbit finding, PR #1794: the dormant-worker case must NOT append
    // (or broadcast) a synthetic mcp-servers-applied event -- only a REAL
    // discovered event at the worker's next activation should ever produce
    // one for this case.
    expect(h.recorder.onData).not.toHaveBeenCalled();
  });

  it('CodeRabbit finding, PR #1794: when a live subprocess exists but the stdin write throws, appends+broadcasts a synthetic applied:false,reason:delivery-failed event -- distinguishing this from the dormant-worker no-op', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onData.mockClear();
    h.worker.stdin!.write = () => {
      throw new Error('EPIPE');
    };

    const result = h.service.applyMcpServerPermissions(h.workerId, [
      { name: 'chrome-devtools', hash: 'hash-1' },
    ]);

    expect(result).toEqual({ ok: false, error: 'EPIPE' });
    // The event reaches the SAME fan-out path a genuine engine-authored
    // mcp-servers-applied report takes (handleLoopLine -> appendLine ->
    // every attached connection's onData) -- not a separate/new broadcast
    // mechanism.
    const dataCalls = h.recorder.onData.mock.calls as Array<[string, number, number]>;
    const appliedLines = dataCalls
      .map(([data]) => data.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === 'mcp-servers-applied');
    expect(appliedLines).toEqual([{ v: 1, type: 'mcp-servers-applied', applied: false, reason: 'delivery-failed' }]);
  });

  // Polarity (workflow.md "A check's existence is not its detection
  // power"): reverting the append-on-throw line (simulating the ORIGINAL
  // bug -- the catch block only logs and returns, never surfaces the
  // failure into the stream) makes the assertion above fail. Verified by
  // temporarily commenting out the
  // `this.appendEvent(runtime.ctx, { ... reason: 'delivery-failed' })` line
  // in `applyMcpServerPermissions`'s catch block and re-running this test:
  // `appliedLines` was `[]` instead of the expected single-element array,
  // and the assertion failed as expected. Restored before commit.
});

describe('EmbeddedAgentWorkerService.cancel', () => {
  it('forwards a cancel command', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const before = h.fake.stdinWrites.length;

    const forwarded = h.service.cancel(h.sessionId, h.workerId);
    expect(forwarded).toBe(true);
    const cmd = JSON.parse(h.fake.stdinWrites[before]);
    expect(cmd).toEqual({ v: 1, type: 'cancel' });
  });

  it('returns false when not activated', () => {
    const h = setup();
    expect(h.service.cancel(h.sessionId, h.workerId)).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService.deactivate escalation', () => {
  it('sends no kill signals when the loop exits within the grace period', async () => {
    const h = setup({ shutdownGraceMs: 50, sigtermTimeoutMs: 50 });
    await h.service.activate(h.sessionId, h.workerId);
    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;
    expect(h.fake.killSignals).toEqual([]);
  });

  it('escalates to SIGTERM when the loop ignores shutdown', async () => {
    const h = setup({ shutdownGraceMs: 10, sigtermTimeoutMs: 200 });
    await h.service.activate(h.sessionId, h.workerId);
    // Exit only once SIGTERM (15) is delivered.
    h.fake.setOnKill((signal) => {
      if (signal === 15) h.fake.simulateExit(143);
    });
    await h.service.deactivate(h.sessionId, h.workerId);
    expect(h.fake.killSignals).toEqual([15]);
  });

  it('escalates to SIGKILL when the loop ignores SIGTERM', async () => {
    const h = setup({ shutdownGraceMs: 10, sigtermTimeoutMs: 10 });
    await h.service.activate(h.sessionId, h.workerId);
    // Exit only on SIGKILL (9).
    h.fake.setOnKill((signal) => {
      if (signal === 9) h.fake.simulateExit(137);
    });
    await h.service.deactivate(h.sessionId, h.workerId);
    expect(h.fake.killSignals).toEqual([15, 9]);
  });

  it('resolves only after exit cleanup ran (token revoked)', async () => {
    const h = setup({ shutdownGraceMs: 50, sigtermTimeoutMs: 50 });
    await h.service.activate(h.sessionId, h.workerId);
    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;
    // After deactivate resolves, the exit observer's cleanup has run.
    expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
    expect(h.worker.subprocess).toBeNull();
  });
});

describe('EmbeddedMessageDeliveryError (Issue #1260 PR-2)', () => {
  it('sets name, message, and code passthrough', () => {
    const err = new EmbeddedMessageDeliveryError('turn in progress', 'TURN_IN_PROGRESS');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('EmbeddedMessageDeliveryError');
    expect(err.message).toBe('turn in progress');
    expect(err.code).toBe('TURN_IN_PROGRESS');
  });

  it('carries each SendUserMessageResult failure code', () => {
    expect(new EmbeddedMessageDeliveryError('not activated', 'NOT_ACTIVATED').code).toBe('NOT_ACTIVATED');
    expect(new EmbeddedMessageDeliveryError('failed to write to subprocess stdin', 'WRITE_FAILED').code).toBe(
      'WRITE_FAILED',
    );
  });
});

// ---------------------------------------------------------------------------
// Transcript Restore, R1 (#1410)
// ---------------------------------------------------------------------------

const SDK_DEFINITION: EmbeddedAgentDefinition = {
  id: 'def-sdk',
  name: 'Claude',
  engine: 'claude-sdk',
  provider: { model: 'claude-sonnet-5' },
  isBuiltIn: true,
  createdBy: 'system',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** A persisted stream describing one completed turn -- nothing interrupted. */
const COMPLETED_TURN_STREAM = [
  JSON.stringify({ v: 1, type: 'user-message', id: 'm1', text: 'hi there' }),
  JSON.stringify({ v: 1, type: 'assistant-message', turnId: 'm1', text: 'hello back' }),
  JSON.stringify({ v: 1, type: 'state', state: 'idle' }),
].join('\n');

/**
 * A persisted stream describing one completed turn followed by a second,
 * unanswered turn (`m2`) that the previous incarnation died mid-flight on,
 * with NO `exited` row ever observed for it -- module-scoped (not local to
 * the "turn-interrupted marker" describe block below) so the interrupted-
 * turn parent notification tests (Site 2) can reuse it unmodified,
 * and so its `exited`-appended sibling variant can be derived from it.
 */
const INTERRUPTED_STREAM = [
  JSON.stringify({ v: 1, type: 'user-message', id: 'm1', text: 'hi there' }),
  JSON.stringify({ v: 1, type: 'assistant-message', turnId: 'm1', text: 'hello back' }),
  JSON.stringify({ v: 1, type: 'state', state: 'idle' }),
  JSON.stringify({ v: 1, type: 'user-message', id: 'm2', text: 'and this one died' }),
  JSON.stringify({ v: 1, type: 'state', state: 'active' }),
].join('\n');

describe('EmbeddedAgentWorkerService — sending `resume` in the init command (R1)', () => {
  it('sends the persisted sdkSessionId on a re-activation of a claude-sdk worker', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.resume).toEqual({ sdkSessionId: 'sess-prev' });
  });

  it('sends no resume on a first-ever activation, even if an id is somehow present', async () => {
    // `everActivated: false` is the structural gate. Reading a stale id on a
    // first-ever activation would be a bug wearing a recovery's clothes.
    const h = setup({ definition: SDK_DEFINITION, everActivated: false, sdkSessionId: 'sess-stale' });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('resume' in init).toBe(false);
  });

  it('sends no resume when the worker has no persisted sdkSessionId', async () => {
    // A LEGITIMATE state, not a fault: `sdk-session-id` does not arrive until
    // the first turn, so a worker activated but never spoken to has none.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('resume' in init).toBe(false);
  });

  it('never sends a resume on an openai-api worker, even with an id persisted', async () => {
    // R2 owns that engine's restore path; this one must not touch it.
    const h = setup({
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.engine).toBe('openai-api');
    expect('resume' in init).toBe(false);
  });
});

/**
 * Issue #1419: the seed the server extracts from the persisted log and sends
 * on the `init` command, so the subprocess's restore-boundary compaction
 * check is decided by a MEASUREMENT rather than by re-estimating the
 * reconstructed text.
 *
 * MEASURED REACH (mutation, run -- not predicted):
 *
 *   m12  drop `restoredUsage = outcome.usageSeed;` in the restore branch
 *        -> 2 fail: the two cases that expect a seed on the wire. All three
 *           absence cases correctly survive -- never assigning is exactly
 *           what they assert -- including the claude-sdk one, whose
 *           containment is measured by m13 instead.
 *   m13  move `...(restoredUsage !== undefined ? { restoredUsage } : {})`
 *        from the openai-api arm up into `initCommandShared`
 *        -> 1 fails: 'never sends a seed on a claude-sdk worker'. That is
 *           the only test that sees the arm containment, and without it the
 *           field would silently reach an engine that has no use for it.
 */
describe('EmbeddedAgentWorkerService — sending `restoredUsage` in the init command (#1419)', () => {
  const streamWith = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n');
  const COMPLETED_TURN = [
    { v: 1, type: 'user-message', id: 'm1', text: 'hi there' },
    { v: 1, type: 'assistant-message', turnId: 't1', text: 'hello back' },
    { v: 1, type: 'state', state: 'idle' },
  ];

  it('sends the last real context-usage from the log', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: {
        data: streamWith(...COMPLETED_TURN, { v: 1, type: 'context-usage', promptTokens: 6722, estimated: false }),
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.restoredUsage).toEqual({ promptTokens: 6722, estimated: false });
  });

  it('never sends a reading from before the last compaction boundary', async () => {
    // The pre-boundary 90000 measures a conversation that compaction then
    // discarded. Sending it would tell the subprocess the restored
    // conversation is 33x its real size and fire a compaction on nothing.
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: {
        data: streamWith(
          ...COMPLETED_TURN,
          { v: 1, type: 'context-usage', promptTokens: 90000, estimated: false },
          { v: 1, type: 'context-compacted', source: 'auto', summary: 'earlier work', postTokens: 2700 },
        ),
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.restoredUsage).toEqual({ promptTokens: 2700, estimated: true });
  });

  it('sends no seed when the log holds no reading at all', async () => {
    // A worker killed before completing any turn. The subprocess falls back
    // to the estimator, and this is the boundary the AC requires to keep
    // working.
    const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: streamWith(...COMPLETED_TURN) } });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('restoredUsage' in init).toBe(false);
  });

  it('sends no seed on a first-ever activation, which has nothing to restore', async () => {
    const h = setup({ everActivated: false });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('restoredUsage' in init).toBe(false);
  });

  it('never sends a seed on a claude-sdk worker, even with a reading in the log', async () => {
    // That engine carries its own context state through the SDK resume and
    // computes no ratio of its own, so the field is not representable on its
    // arm -- and a server that sent one anyway would be rejected by the
    // subprocess's own schema at init, killing the worker.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: {
        data: streamWith(...COMPLETED_TURN, { v: 1, type: 'context-usage', promptTokens: 6722, estimated: false }),
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.engine).toBe('claude-sdk');
    expect('restoredUsage' in init).toBe(false);
  });
});

/**
 * Phase B (#1343 R4): the scoped-rule names the server-side restore
 * reconstruction collects from a restored window's `tool-result` events'
 * own `activatedRules` field, forwarded on the `init` command so main.ts
 * seeds `RuleActivator` without ever parsing `restoredConversation`'s text.
 * Same arm-containment shape as `restoredUsage` (#1419) above -- the
 * openai-api-only representability is asserted the same way, on a
 * claude-sdk worker whose restored log has the exact same activation event.
 */
describe('EmbeddedAgentWorkerService — sending `activatedRuleNames` in the init command (#1343 R4)', () => {
  const streamWith = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n');
  const COMPLETED_TURN = [
    { v: 1, type: 'user-message', id: 'm1', text: 'hi there' },
    { v: 1, type: 'assistant-message', turnId: 't1', text: 'hello back' },
    { v: 1, type: 'state', state: 'idle' },
  ];
  const COMPLETED_TURN_WITH_ACTIVATION = [
    { v: 1, type: 'user-message', id: 'm1', text: 'read the file' },
    { v: 1, type: 'assistant-message', turnId: 't1', text: '' },
    { v: 1, type: 'tool-call', turnId: 't1', callId: 'c1', name: 'Read', args: { path: 'src/x.ts' } },
    {
      v: 1,
      type: 'tool-result',
      turnId: 't1',
      callId: 'c1',
      ok: true,
      result: 'file contents',
      activatedRules: ['scoped.md'],
    },
    { v: 1, type: 'state', state: 'idle' },
  ];

  it('sends the scoped-rule names collected from restored tool-result events', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: streamWith(...COMPLETED_TURN_WITH_ACTIVATION) },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.activatedRuleNames).toEqual(['scoped.md']);
  });

  it('sends nothing when no restored tool-result event carried activatedRules', async () => {
    const h = setup({ everActivated: true, readHistoryWithOffsetResult: { data: streamWith(...COMPLETED_TURN) } });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('activatedRuleNames' in init).toBe(false);
  });

  it('sends nothing on a first-ever activation, which has nothing to restore', async () => {
    const h = setup({ everActivated: false });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect('activatedRuleNames' in init).toBe(false);
  });

  it('never sends activatedRuleNames on a claude-sdk worker, even with the same restored activation event', async () => {
    // Same arm-containment reasoning as restoredUsage (#1419): claude-sdk
    // resumes its own session state rather than being handed a
    // reconstruction, so the field is not representable on its arm -- a
    // server that sent one anyway would be rejected by the subprocess's own
    // schema at init, killing the worker.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: streamWith(...COMPLETED_TURN_WITH_ACTIVATION) },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const init = JSON.parse(h.fake.stdinWrites[0]);
    expect(init.engine).toBe('claude-sdk');
    expect('activatedRuleNames' in init).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService — restore-info.sdkResumed (R1)', () => {
  it('reports sdkResumed true for a claude-sdk re-activation that asked to resume', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(true);
  });

  it('reports sdkResumed false for a claude-sdk re-activation with no id to resume', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(false);
  });

  it('OMITS sdkResumed entirely for an openai-api worker', async () => {
    // The three-valued contract's whole point: absent means "this engine has
    // no such concept", and `false` would read as a failure that never
    // happened -- putting a permanent divergence notice on every worker of
    // the other engine.
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const info = h.service.getRestoreInfo(h.workerId);
    expect(info).not.toBeNull();
    expect('sdkResumed' in (info as object)).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService — restore-info FAILURE form sdkResumed (#1449)', () => {
  it('reports sdkResumed true (optimistic) on a claude-sdk restore failure with a persisted session id', async () => {
    // MUTATION MEASURED: dropping the
    // `...(definition.engine === 'claude-sdk' ? { sdkResumed: resumeId !== null } : {})`
    // spread from the catch-block failure assignment makes this assertion
    // fail with `undefined` !== `true`.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    // R4: default (marker append succeeds) is the PRIMARY path -- R6's
    // persistent declaration is a FALLBACK-only write (see the dedicated
    // R6 describe block below), so it does not fire here even though
    // sdkSessionId survives.
    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: MARKER_EPOCH,
      failed: true,
      sdkResumed: true,
      preservation: 'in-band',
    });
  });

  it('reports sdkResumed false on a claude-sdk restore failure with no id to resume', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: MARKER_EPOCH,
      failed: true,
      sdkResumed: false,
      preservation: 'in-band',
    });
  });
});

describe('EmbeddedAgentWorkerService — R4/R6 preservation state and persistent divergence declaration (#1447 stage 4)', () => {
  it('R4: reports preservation "sidecar" on the FALLBACK path when the sidecar rename succeeds', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: NEW_EPOCH,
      failed: true,
      preservation: 'sidecar',
    });
  });

  it('R4: reports preservation "lost" on the FALLBACK path when the sidecar rename ALSO fails', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
      sidecarRenameSucceeds: false,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: NEW_EPOCH,
      failed: true,
      preservation: 'lost',
    });
  });

  it('R6: writes the persistent restore-failure-declaration line for a claude-sdk worker whose sdkSessionId survives the fallback reset', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
    });
    await h.service.activate(h.sessionId, h.workerId);

    const declarationLine = JSON.stringify({ v: 1, type: 'restore-failure-declaration' });
    const [, , , resetOpts] = h.resetWorkerOutput.mock.calls[0] as [
      string,
      string,
      unknown,
      { persistentMarkerLine?: string },
    ];
    expect(resetOpts.persistentMarkerLine).toBe(declarationLine);
    // The fresh live file's sole content is the declaration line, so the
    // worker's post-reset offset must reflect its byte length, not 0 --
    // otherwise the next `output`/`history` message would misreport the
    // stream's true length.
    expect(h.worker.outputOffset).toBe(Buffer.byteLength(`${declarationLine}\n`, 'utf-8'));
  });

  it('R6: writes NO persistent declaration when the claude-sdk worker has no persisted sdkSessionId (nothing survives to declare)', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
    });
    await h.service.activate(h.sessionId, h.workerId);

    const [, , , resetOpts] = h.resetWorkerOutput.mock.calls[0] as [
      string,
      string,
      unknown,
      { persistentMarkerLine?: string },
    ];
    expect(resetOpts.persistentMarkerLine).toBeUndefined();
    expect(h.worker.outputOffset).toBe(0);
  });

  it('R6: writes NO persistent declaration for an openai-api worker even with a leftover sdkSessionId field (engine-gated, not field-gated)', async () => {
    // openai-api never legitimately carries a persisted sdkSessionId, but
    // the gate is written as an explicit engine check (not merely "field is
    // non-null") precisely so this can never accidentally fire for the
    // wrong engine.
    const h = setup({
      everActivated: true,
      sdkSessionId: 'stray-value',
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
      appendRestoreFailureMarkerThrows: true,
    });
    await h.service.activate(h.sessionId, h.workerId);

    const [, , , resetOpts] = h.resetWorkerOutput.mock.calls[0] as [
      string,
      string,
      unknown,
      { persistentMarkerLine?: string },
    ];
    expect(resetOpts.persistentMarkerLine).toBeUndefined();
    expect(h.worker.outputOffset).toBe(0);
  });
});

describe('EmbeddedAgentWorkerService — sdk-resume-failed handling (R1)', () => {
  function sdkResumeFailed(reason: SdkResumeFailureReason, id = 'sess-prev'): string {
    return `${JSON.stringify({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: id, reason })}\n`;
  }

  it('clears the persisted sdkSessionId on `refused`, so a REFUSED id is never retried', async () => {
    // The surviving half of an invariant that used to read "there is never a
    // second resume attempt, on any path". Its justification was always a
    // property of refusal specifically -- offering the id again repeats the
    // damage, because a refused resume costs the turn in flight and kills the
    // query. That reasoning never covered `not-found`, so the invariant
    // narrowed, and this is the case where it still binds.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.setOnKill(() => h.fake.simulateExit(137));

    h.fake.pushStdout(sdkResumeFailed('refused'));
    await waitFor(() => h.worker.sdkSessionId === null);

    expect(h.worker.sdkSessionId).toBeNull();
  });

  it('KEEPS the persisted sdkSessionId on `not-found`, so a transient absence is recoverable', async () => {
    // The production-reachable half of this change, and the one that fixes
    // the reported symptom. Every filesystem fault measured against the real
    // SDK -- EACCES on the session file, on its project directory, or on
    // `~/.claude`; EISDIR; ENOTDIR; malformed JSON; a missing or unset HOME
    // -- arrives HERE as `not-found`, because the SDK's store swallows read
    // errors and reports "no session". Clearing on that turned a transient
    // filesystem state into a permanently discarded conversation.
    //
    // Polarity measured by mutation: restoring the unconditional clear fails
    // this with `null !== 'sess-prev'`.
    //
    // The `waitFor` is keyed on `sdkResumed`, which `handleResumeFailed`
    // flips BEFORE it would reach the clear -- so the id is read only after
    // the handler has demonstrably run past that point. A fixed sleep would
    // let a slow handler pass without ever getting there.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    expect(h.worker.sdkSessionId).toBe('sess-prev');
    // Nothing durable changed, so nothing is written back.
    expect(h.persistSession).not.toHaveBeenCalled();
  });

  it('corrects restore-info to sdkResumed false', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(true);

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(false);
  });

  it('does NOT clobber a fresh session id that already replaced the failed one', async () => {
    // Retargeted from `not-found` to `refused` when the clear narrowed: this
    // guard only has a subject on the branch that actually clears, and after
    // the narrowing that is `refused` alone. Left on `not-found` it would
    // have kept passing while pinning nothing, since nothing clears there any
    // more -- an assertion true for a reason unrelated to its own name.
    //
    // Belt for a future SDK rather than a path production reaches today: a
    // refused resume produces no `system:init`, so no `sdk-session-id`
    // arrives before the refusal. If one ever did, clearing unconditionally
    // would throw away a live session and guarantee the NEXT activation is
    // fresh too.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.setOnKill(() => h.fake.simulateExit(137));

    h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"sess-fresh"}\n');
    await waitFor(() => h.worker.sdkSessionId === 'sess-fresh');
    h.fake.pushStdout(sdkResumeFailed('refused'));
    await new Promise((r) => setTimeout(r, 60));

    expect(h.worker.sdkSessionId).toBe('sess-fresh');
  });

  it('lets the fresh session SUPERSEDE a kept id at its first sdk-session-id', async () => {
    // What clears a kept id now that no branch does it eagerly, and the
    // accepted residual stated as an executable fact: if the user speaks
    // before the worker recovers, the fresh session reports its own id, that
    // id wins last-write-wins, and the original session is gone for good.
    //
    // Pinned rather than merely tolerated, because keeping the id is only
    // safe if this still happens -- without supersession a worker would
    // re-offer a stale id forever while a live session it never recorded
    // accumulated the real conversation.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);
    expect(h.worker.sdkSessionId).toBe('sess-prev');

    h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"sess-fresh"}\n');
    await waitFor(() => h.worker.sdkSessionId === 'sess-fresh');

    expect(h.worker.sdkSessionId).toBe('sess-fresh');
    expect(h.persistSession).toHaveBeenCalled();
  });

  it('does NOT replace the incarnation on `not-found` (nothing is broken)', async () => {
    // The pre-flight caught it before a resume was attempted, so the
    // subprocess is healthy and mid-activation. Replacing it would throw away
    // a working incarnation.
    //
    // The kill handler and the short escalation windows are load-bearing, and
    // were added after MEASURING that this test had no reach without them.
    // As originally written -- default windows, no `setOnKill`, a 40 ms wait
    // -- deleting `handleResumeFailed`'s entire `not-found` early return left
    // the whole suite green: a replacement WAS started, but `deactivate`
    // stalls on a fake child that never exits, so the re-spawn lands well
    // after the assertion. The assertion was satisfied by the stall, not by
    // the branch it names.
    //
    // The `refused` test below is the positive control for the window: with
    // these identical seams it observes its replacement spawn.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.setOnKill(() => h.fake.simulateExit(137));
    const spawnsBefore = h.fake.captured.length;

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);
    await new Promise((r) => setTimeout(r, 300));

    expect(h.fake.captured.length).toBe(spawnsBefore);
  });

  it('replaces the incarnation on `refused`, because the SDK query is dead but the harness is not', async () => {
    // This is #1414's exact shape: a dead query inside a live harness
    // produces no exit the server can observe, so the worker would be
    // permanently wedged. The replacement goes through `deactivate`, a path
    // the exit observer covers.
    // Short grace/SIGTERM windows: the fake child never exits on its own, so
    // `deactivate` walks its full escalation before the re-activation runs.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    // The fake child only exits when told to; deactivate escalates to a
    // signal, so that is where it exits.
    h.fake.setOnKill(() => h.fake.simulateExit(137));
    const spawnsBefore = h.fake.captured.length;

    h.fake.pushStdout(sdkResumeFailed('refused'));
    await waitFor(() => h.fake.captured.length > spawnsBefore, 3000);

    expect(h.fake.captured.length).toBe(spawnsBefore + 1);
    // The replacement must not carry the id that just failed.
    const reinit = JSON.parse(h.fake.stdinWrites[h.fake.stdinWrites.length - 1]);
    expect('resume' in reinit).toBe(false);
  });

  it('runs the recovery once even when the refusal is reported twice', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.setOnKill(() => h.fake.simulateExit(137));
    const spawnsBefore = h.fake.captured.length;

    h.fake.pushStdout(sdkResumeFailed('refused'));
    h.fake.pushStdout(sdkResumeFailed('refused'));
    await waitFor(() => h.fake.captured.length > spawnsBefore, 3000);
    await new Promise((r) => setTimeout(r, 60));

    // A second recovery would deactivate the replacement this one just made.
    expect(h.fake.captured.length).toBe(spawnsBefore + 1);
  });

  it('KEEPS the persisted sdkSessionId on `lookup-failed`, because nothing was learned about the session', async () => {
    // The same branch as `not-found`, pinned separately because the reason
    // is what the server is handed and a future change could split them
    // again. Measured note for the next reader: this reason is currently
    // UNREACHABLE in production -- SDK 0.3.238 reports every store-level
    // fault as `undefined`, never a throw (see PS7's table in
    // docs/design/embedded-agent-sdk-engine.md). It is pinned as the shape
    // for a version that does propagate the error, not as live traffic.
    //
    // Polarity measured by mutation: narrowing `handleResumeFailed`'s guard
    // from `reason !== 'refused'` back to `reason === 'refused'`-only-clears
    // -- i.e. restoring the unconditional clear -- fails this with
    // `null !== 'sess-prev'`. Verified by running the mutation, not by
    // reading the code.
    //
    // The assertion is NOT satisfiable by a mechanism other than the branch:
    // `waitFor` below is keyed on `sdkResumed` flipping to false, which the
    // shared prologue of `handleResumeFailed` does BEFORE the branch runs.
    // So by the time the id is read, the handler has demonstrably executed
    // past the point where the old code would have nulled it. Sequencing the
    // wait on a timeout instead would let a slow handler pass this test
    // without ever reaching the branch.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();

    h.fake.pushStdout(sdkResumeFailed('lookup-failed'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    expect(h.worker.sdkSessionId).toBe('sess-prev');
    // No durable state changed, so nothing is written back. A persist here
    // would be harmless but would record, in the store's own history, a
    // decision this route deliberately does not make.
    expect(h.persistSession).not.toHaveBeenCalled();
  });

  it('still reports sdkResumed false on `lookup-failed` -- this incarnation did not resume', async () => {
    // §4.3's widened definition: `false` means "this incarnation's SDK
    // session did not resume", not "a resume was attempted and refused".
    // Keeping the id does not make the transcript agree with the model NOW,
    // so the notice is correct here and suppressing it would be the lie.
    //
    // Polarity measured by mutation: moving the keep-the-id early return
    // ABOVE `markResumeNotResumed` fails this test. It also fails the other
    // three `lookup-failed` tests, which all key their `waitFor` on the same
    // flag -- so the ordering is pinned by the group, not by this test alone.
    // Recorded because the first draft of this comment claimed exclusivity
    // and the measurement said otherwise; the reach a pin actually has is
    // what the next reader inherits.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(true);

    h.fake.pushStdout(sdkResumeFailed('lookup-failed'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(false);
  });

  it('does NOT replace the incarnation on `lookup-failed` (nothing died)', async () => {
    // Same reasoning as `not-found`: the subprocess decided before attempting
    // a resume, so the harness and its query are both healthy. Only `refused`
    // leaves a dead query inside a live harness.
    //
    // The kill handler and the short escalation windows are what give this
    // pin its reach, and they were added AFTER measuring that it had none.
    // First draft: default windows, no `setOnKill`, a 40 ms wait -- and it
    // passed with the keep-the-id branch deleted, because a replacement
    // WOULD have been started but `deactivate` stalls on a fake child that
    // never exits, so no re-spawn lands inside 40 ms. The assertion was true
    // for a reason unrelated to the branch it names.
    //
    // With this setup the same mutation fails it. The positive control that
    // the window is long enough lives in this same describe: the `refused`
    // test uses the identical seams and observes its replacement spawn.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.setOnKill(() => h.fake.simulateExit(137));
    const spawnsBefore = h.fake.captured.length;

    h.fake.pushStdout(sdkResumeFailed('lookup-failed'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);
    await new Promise((r) => setTimeout(r, 300));

    expect(h.fake.captured.length).toBe(spawnsBefore);
  });

  it('recovers: after `not-found` the NEXT activation re-offers the same id and asks for a resume', async () => {
    // The recovery path itself, end to end at this layer -- not merely "the
    // id was not cleared", which is also true of a worker that never had one.
    // This drives the whole loop: a real activation carrying the id, a
    // `not-found`, a teardown, and a second real activation whose init is
    // read for what it actually asks the subprocess to do.
    //
    // The half this layer cannot own is the pre-flight's verdict on the
    // retry -- that runs in the subprocess, and `main.test.ts`'s "forwards
    // the resume id to the engine when the pre-flight finds the session"
    // pins it. Together they are the transient-failure recovery: the store
    // becomes readable again, the same id is offered again, and it resumes.
    //
    // Polarity measured by mutation: restoring the unconditional clear makes
    // the second init carry no `resume` key at all, failing both assertions
    // below. `lookup-failed` takes the identical branch and is pinned for
    // id-retention separately; it is not re-driven here, because the branch
    // being exercised is the same one.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    const firstInit = JSON.parse(h.fake.stdinWrites[0]);
    expect(firstInit.resume).toEqual({ sdkSessionId: 'sess-prev' });

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    h.fake.setOnKill(() => h.fake.simulateExit(137));
    await h.service.deactivate(h.sessionId, h.workerId);
    const writesBefore = h.fake.stdinWrites.length;
    await h.service.activate(h.sessionId, h.workerId);
    await waitFor(() => h.fake.stdinWrites.length > writesBefore);

    const reinit = JSON.parse(h.fake.stdinWrites[writesBefore]);
    expect(reinit.type).toBe('init');
    expect(reinit.resume).toEqual({ sdkSessionId: 'sess-prev' });
    // The server's own claim about the retry, which is what drives the UI:
    // it is asking for a resume again, so the notice is not pre-emptively
    // shown. It would be corrected downward again if this attempt also fails.
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(true);
  });

  it('#1449: corrects a FAILED restore-info to sdkResumed false (D2 -> Loss correction reaches the failure form too)', async () => {
    // Reuses `markResumeNotResumed`'s SAME existing recovery path -- no new
    // logic was added for the failure case. `resume` is still sent on init
    // (gated on `resumeId !== null`, independent of restore success/failure),
    // so a real `sdk-resume-failed` can arrive on top of a failed restore.
    //
    // MUTATION MEASURED: adding a `runtime.restoreInfo.failed === true`
    // early-return to `markResumeNotResumed` (simulating "the correction was
    // accidentally special-cased to success only") makes the `waitFor` below
    // time out -- confirming this test actually exercises the correction
    // reaching a FAILED restore-info, not just a success one.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    // R4: default (marker append succeeds) is the PRIMARY path.
    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: MARKER_EPOCH,
      failed: true,
      sdkResumed: true,
      preservation: 'in-band',
    });

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);

    const correctionPush = h.recorder.onRestoreInfo.mock.calls.at(-1)?.[0];
    expect(correctionPush).toEqual({ failed: true, sdkResumed: false, preservation: 'in-band' });
    expect(h.service.getRestoreInfo(h.workerId)).toEqual({
      epoch: MARKER_EPOCH,
      failed: true,
      sdkResumed: false,
      preservation: 'in-band',
    });
  });

  it('#1449 monotonicity: sdkResumed on a FAILED restore-info never moves back from false, across a second AND third correction attempt', async () => {
    // Architect ruling (post-brief addendum): a `claude-sdk` restore failure
    // where the SDK resume ALSO fails collapses to Loss, not D2. This is
    // what makes that collapse durable client-side -- once the server has
    // corrected `sdkResumed` to `false`, nothing may write it back to `true`
    // (or to any other value) within the same incarnation. Structural
    // confirmation (read, not assumed): the only two `sdkResumed` writers in
    // `embedded-agent-worker-service.ts` are (a) construction, `sdkResumed:
    // resumeId !== null`, in BOTH the success and failure branches of
    // `runActivation`'s restore attempt, and (b) `markResumeNotResumed`'s
    // `{ ...runtime.restoreInfo, sdkResumed: false }` spread, itself guarded
    // by `runtime.restoreInfo.sdkResumed === false` short-circuiting to a
    // no-op. No third site assigns the field.
    //
    // MUTATION MEASURED: temporarily adding a hypothetical reverse-write
    // path -- `runtime.restoreInfo = { ...runtime.restoreInfo, sdkResumed:
    // true }` immediately after the `markResumeNotResumed` correction inside
    // this same test file, simulating a stray future write -- makes the
    // second/third-call assertions below fail (`sdkResumed` observed `true`
    // instead of the required `false`). Reverting the stray write restores
    // green. This confirms the assertions below actually exercise the
    // monotonicity property rather than a coincidentally-stable value.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: RESTORE_FAILING_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(true);

    h.fake.pushStdout(sdkResumeFailed('not-found'));
    await waitFor(() => h.service.getRestoreInfo(h.workerId)?.sdkResumed === false);
    const pushesAfterFirstCorrection = h.recorder.onRestoreInfo.mock.calls.length;

    // A second `sdk-resume-failed` (any reason) is a no-op at the
    // `resumeRecoveryStarted` guard in `handleResumeFailed` -- it never even
    // reaches `markResumeNotResumed` a second time. What matters for THIS
    // pin is the observable outcome, not which specific guard produced it:
    // no further push, and the value stays exactly `false`, never reverting
    // toward the construction-time optimistic value.
    h.fake.pushStdout(sdkResumeFailed('not-found', 'sess-prev'));
    await new Promise((r) => setTimeout(r, 60));
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(false);
    expect(h.recorder.onRestoreInfo.mock.calls.length).toBe(pushesAfterFirstCorrection);

    // A third, distinct reason -- still no reverting write, still false.
    h.fake.pushStdout(sdkResumeFailed('lookup-failed', 'sess-prev'));
    await new Promise((r) => setTimeout(r, 60));
    expect(h.service.getRestoreInfo(h.workerId)?.sdkResumed).toBe(false);
    expect(h.recorder.onRestoreInfo.mock.calls.length).toBe(pushesAfterFirstCorrection);
  });
});

describe('EmbeddedAgentWorkerService — turn-interrupted marker (R1, local half of #1273)', () => {
  it('appends a turn-interrupted row for the turn the previous incarnation never answered', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: INTERRUPTED_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    const marker = appended.find((line) => line.includes('"turn-interrupted"'));
    expect(marker).toBeDefined();
    expect(JSON.parse(marker as string)).toEqual({ v: 1, type: 'turn-interrupted', turnId: 'm2' });
  });

  it('appends nothing when the last turn completed', async () => {
    const h = setup({
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    expect(appended.some((line) => line.includes('"turn-interrupted"'))).toBe(false);
  });

  it('appends nothing on a first-ever activation', async () => {
    // Vacuous by construction: there is no prior stream to have been
    // interrupted, and the restore branch that detects it never runs.
    const h = setup({ everActivated: false });
    await h.service.activate(h.sessionId, h.workerId);

    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    expect(appended.some((line) => line.includes('"turn-interrupted"'))).toBe(false);
  });

  it('fires for both engines', async () => {
    // Detection reads the persisted stream, so it is engine-independent by
    // construction -- asserted rather than assumed, since the rest of R1 is
    // claude-sdk-only and a reader could reasonably expect this to be too.
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: INTERRUPTED_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    expect(appended.some((line) => line.includes('"turn-interrupted"'))).toBe(true);
  });
});

/**
 * A persisted stream identical to `INTERRUPTED_STREAM` above, but with the
 * server-authored `exited` row actually appended after the unanswered turn
 * -- the shape the server itself produces via Site 1 (`handleExit`) when it
 * observed the previous incarnation's death directly. Used by the Site 2
 * (activation restore) tests below to exercise the `exitObserved: true`
 * branch, which must NOT re-notify (Site 1 already did).
 */
const INTERRUPTED_STREAM_WITH_EXITED = [
  INTERRUPTED_STREAM,
  JSON.stringify({ v: 1, type: 'exited', code: 137, reason: 'unexpected' }),
].join('\n');

describe('EmbeddedAgentWorkerService — interrupted-turn parent notification', () => {
  it('Site 1: a mid-turn unexpected exit notifies the delegating parent with cause=exit, after the exited row is appended', async () => {
    // Reach: removing the Site 1 notification call in handleExit (or
    // dropping the `wasMidTurn` / `interruptedTurnIdOnExit !== null` guard)
    // makes `deliverWorkerNotification` never called here.
    const h = setup({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w' });
    await h.service.activate(h.sessionId, h.workerId);

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok || !('id' in sent)) throw new Error('expected sendUserMessage to succeed with an id');
    const turnId = sent.id;

    let exitedAlreadyAppendedAtNotifyTime = false;
    h.deliverWorkerNotification.mockImplementationOnce(async () => {
      exitedAlreadyAppendedAtNotifyTime = appendedLines(h.bufferOutput).some((l) => l.includes('"type":"exited"'));
      return { ok: true };
    });

    h.fake.simulateExit(1);
    await waitFor(() => h.deliverWorkerNotification.mock.calls.length > 0);

    expect(h.deliverWorkerNotification).toHaveBeenCalledTimes(1);
    expect(h.deliverWorkerNotification).toHaveBeenCalledWith(
      'parent-s',
      'parent-w',
      expect.objectContaining({
        kind: 'internal-worker-interrupted',
        tag: 'internal:worker-interrupted',
        fields: expect.objectContaining({
          sessionId: h.sessionId,
          workerId: h.workerId,
          turnId,
          cause: 'exit',
          exitReason: 'unexpected',
          exitCode: '1',
        }),
        intent: 'triage',
      }),
    );
    expect(exitedAlreadyAppendedAtNotifyTime).toBe(true);

    // polarity: commenting out the Site 1 notification call in handleExit
    // (`if (wasMidTurn && interruptedTurnIdOnExit !== null && ...)`) made
    // this assertion fail (deliverWorkerNotification never called); restored
    // after confirming the failure. Confirmed 2026-10-08.
    //
    // Re-measured after detaching Site 1 (`await` -> `void`): commenting out
    // the (now-detached) call still makes this test fail identically
    // (deliverWorkerNotification never called). Re-confirmed 2026-10-08.
  });

  it('does not notify when the exit is not mid-turn (the worker was idle)', async () => {
    const h = setup({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w' });
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.simulateExit(0);
    await waitFor(() => h.worker.subprocess === null);

    expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
  });

  it('Site 1: a mid-turn managed exit (deactivate) also notifies, with exitReason=managed', async () => {
    const h = setup({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w' });
    await h.service.activate(h.sessionId, h.workerId);

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok || !('id' in sent)) throw new Error('expected sendUserMessage to succeed with an id');

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    expect(h.deliverWorkerNotification).toHaveBeenCalledTimes(1);
    expect(h.deliverWorkerNotification).toHaveBeenCalledWith(
      'parent-s',
      'parent-w',
      expect.objectContaining({
        fields: expect.objectContaining({ turnId: sent.id, cause: 'exit', exitReason: 'managed', exitCode: '0' }),
      }),
    );
  });

  it('does not notify when the session has no parentSessionId at all', async () => {
    const h = setup(); // no parentSessionId / parentWorkerId
    await h.service.activate(h.sessionId, h.workerId);

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok) throw new Error('expected sendUserMessage to succeed');

    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
  });

  it('logs and does not notify when the session has a parentSessionId but no parentWorkerId', async () => {
    const h = setup({ parentSessionId: 'parent-s' }); // no parentWorkerId
    await h.service.activate(h.sessionId, h.workerId);

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok) throw new Error('expected sendUserMessage to succeed');

    const infoSpy = spyOn(rootLogger, 'info');
    try {
      h.fake.simulateExit(1);
      await waitFor(() => h.worker.subprocess === null);

      expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
      expect(
        infoSpy.mock.calls.some(
          (call) =>
            typeof call[1] === 'string' &&
            call[1].includes('no parentWorkerId') &&
            (call[0] as Record<string, unknown>).sessionId === h.sessionId,
        ),
      ).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('a failed delivery (ok: false) does not alter exit cleanup, and logs a warning', async () => {
    const h = setup({
      parentSessionId: 'parent-s',
      parentWorkerId: 'parent-w',
      deliverWorkerNotificationResult: { ok: false, error: 'boom' },
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok) throw new Error('expected sendUserMessage to succeed');

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.fake.simulateExit(1);
      await waitFor(() => h.worker.subprocess === null);

      // Exit cleanup completed identically to the plain unexpected-exit test
      // in the "EmbeddedAgentWorkerService exit handling" describe block
      // above.
      expect(appendedLines(h.bufferOutput)).toContain('{"v":1,"type":"exited","code":1,"reason":"unexpected"}');
      expect(h.revokeByWorker).toHaveBeenCalledWith(h.workerId);
      expect(h.worker.subprocess).toBeNull();
      expect(h.worker.stdin).toBeNull();
      expect(h.recorder.onExit).toHaveBeenCalledWith(1, null, 'unexpected');

      // Site 1's notification call is detached (`void`, not `await`ed) from
      // `handleExit`, so `worker.subprocess === null` becoming true (set
      // earlier in `handleExit`, synchronously) does not guarantee the
      // notification's own internal `await deliverWorkerNotification(...)`
      // has resolved yet. Poll the warn log directly instead of assuming it
      // already fired by the time the subprocess-null condition settled.
      await waitFor(() =>
        warnSpy.mock.calls.some(
          (call) =>
            typeof call[1] === 'string' && call[1].includes('Failed to deliver interrupted-turn notification'),
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('deactivate on a mid-turn child resolves even if the notification delivery never resolves (Site 1 is detached)', async () => {
    // polarity: temporarily changing Site 1's `void this.notifyParentOfInterruptedTurn(...)`
    // back to `await this.notifyParentOfInterruptedTurn(...)` made this test
    // fail -- `dp` never settled within the 2s race, because `handleExit`
    // (and therefore `runtime.exitSettled`, which `deactivate()` awaits) was
    // blocked on the never-resolving delivery promise. Restored after
    // confirming the failure. Confirmed 2026-10-08.
    const h = setup({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w' });
    h.deliverWorkerNotification.mockImplementation(() => new Promise(() => {})); // never resolves
    await h.service.activate(h.sessionId, h.workerId);

    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'hello');
    if (!sent.ok) throw new Error('expected sendUserMessage to succeed');

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);

    await Promise.race([
      dp,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('deactivate did not resolve within 2s -- notification delivery is blocking exitSettled')),
          2000,
        ),
      ),
    ]);

    expect(h.deliverWorkerNotification).toHaveBeenCalledTimes(1);
  });

  it('Site 2: activation restore with no exited row observed (exitObserved: false) notifies with cause=unobserved', async () => {
    const h = setup({
      parentSessionId: 'parent-s',
      parentWorkerId: 'parent-w',
      everActivated: true,
      readHistoryWithOffsetResult: { data: INTERRUPTED_STREAM },
    });

    await h.service.activate(h.sessionId, h.workerId);

    // The turn-interrupted marker still fires unconditionally (unchanged).
    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    expect(appended.some((line) => line.includes('"turn-interrupted"'))).toBe(true);

    expect(h.deliverWorkerNotification).toHaveBeenCalledTimes(1);
    expect(h.deliverWorkerNotification).toHaveBeenCalledWith(
      'parent-s',
      'parent-w',
      expect.objectContaining({
        fields: expect.objectContaining({
          turnId: 'm2',
          cause: 'unobserved',
          exitReason: 'server-restart',
          exitCode: 'unknown',
        }),
      }),
    );

    // polarity: commenting out the Site 2 notification call in the
    // activation restore branch (`if (interrupted !== null &&
    // !interrupted.exitObserved) { void this.notifyParentOfInterruptedTurn(...) }`)
    // made this assertion fail (deliverWorkerNotification never called);
    // restored after confirming the failure. Confirmed 2026-10-08.
  });

  it('Site 2: activation restore where the server already observed the exit (exitObserved: true) does NOT re-notify', async () => {
    const h = setup({
      parentSessionId: 'parent-s',
      parentWorkerId: 'parent-w',
      everActivated: true,
      readHistoryWithOffsetResult: { data: INTERRUPTED_STREAM_WITH_EXITED },
    });

    await h.service.activate(h.sessionId, h.workerId);

    // The turn-interrupted marker still fires unconditionally (unchanged).
    const appended = h.bufferOutput.mock.calls.map((c) => String(c[2]));
    expect(appended.some((line) => line.includes('"turn-interrupted"'))).toBe(true);

    // polarity: temporarily changing Site 2's guard from
    // `!interrupted.exitObserved` to always-true made this assertion fail
    // (deliverWorkerNotification called once); restored after confirming
    // the failure. Confirmed 2026-10-08.
    expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
  });

  it('does not notify on a first-ever activation (nothing to restore)', async () => {
    const h = setup({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w', everActivated: false });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
  });

  it('does not notify on a restore whose last turn already completed', async () => {
    const h = setup({
      parentSessionId: 'parent-s',
      parentWorkerId: 'parent-w',
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
  });
});

/**
 * #1414: an engine `fatal` that leaves the harness process alive.
 *
 * The shared `makeFakeSpawn` above hands out ONE child for every spawn, which
 * is enough for the refused-resume tests (they only count spawns) but not for
 * these: the crash-loop bound is about the REPLACEMENT incarnation fataling
 * too, so each spawn needs its own stdout to push a second `fatal` into. This
 * local fake is that, and nothing else -- same shapes, one child per spawn.
 */
interface FakeChild {
  stdinWrites: string[];
  killSignals: number[];
  pushStdout: (s: string) => void;
  pushStderr: (s: string) => void;
  simulateExit: (code: number) => void;
  setOnKill: (fn: (signal: number) => void) => void;
  setOnStdinWrite: (fn: (chunk: string) => void) => void;
}

interface MultiChildFakeSpawn {
  fn: SpawnAsUserFn;
  children: FakeChild[];
}

function makeMultiChildFakeSpawn(): MultiChildFakeSpawn {
  const children: FakeChild[] = [];
  const fn: SpawnAsUserFn = () => {
    const stdout = makeControllableStream();
    const stderr = makeControllableStream();
    const stdinWrites: string[] = [];
    const killSignals: number[] = [];
    let onKill: ((signal: number) => void) | undefined;
    let onStdinWrite: ((chunk: string) => void) | undefined;
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    const stdin: FakeFileSink = {
      write: (chunk) => {
        // Real FileSink.write also accepts SharedArrayBuffer; this fixture is only
        // ever driven with string/Uint8Array chunks in practice, so narrow the cast.
        const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array);
        stdinWrites.push(text);
        onStdinWrite?.(text);
        return 0;
      },
      end: () => 0,
      flush: () => 0,
    };
    const subprocess: FakeSubprocess = {
      pid: 5000 + children.length,
      exited,
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      kill: (signal) => {
        // Real Subprocess['kill'] signal param also accepts `Signals` (name strings);
        // every caller in this codebase passes a numeric signal, so coerce defensively
        // and keep the existing `?? 15` default for an omitted signal.
        const sig = typeof signal === 'number' ? signal : 15;
        killSignals.push(sig);
        onKill?.(sig);
      },
    };
    children.push({
      stdinWrites,
      killSignals,
      pushStdout: stdout.push,
      pushStderr: stderr.push,
      simulateExit: (code: number) => {
        resolveExited(code);
        stdout.close();
        stderr.close();
      },
      setOnKill: (f) => {
        onKill = f;
      },
      setOnStdinWrite: (f) => {
        onStdinWrite = f;
      },
    });
    const result: Pick<SpawnAsUserResult, 'elevated'> & { subprocess: FakeSubprocess; stdin: FakeFileSink } = {
      subprocess,
      stdin,
      elevated: false,
    };
    return result as SpawnAsUserResult;
  };
  return { fn, children };
}

const FATAL_LINE = `${JSON.stringify({
  v: 1,
  type: 'fatal',
  message: 'SDK transport error: Claude Code process terminated by signal SIGKILL',
})}\n`;

const IDLE_LINE = `${JSON.stringify({ v: 1, type: 'state', state: 'idle' })}\n`;

describe('EmbeddedAgentWorkerService — fatalLeavesHarnessAlive (#1414)', () => {
  it('routes claude-sdk, because its engine dies inside a harness that keeps running', () => {
    expect(fatalLeavesHarnessAlive('claude-sdk')).toBe(true);
  });

  it('does NOT route openai-api, whose every fatal takes the harness down with it', () => {
    expect(fatalLeavesHarnessAlive('openai-api')).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService — isEvictableEngine (#1502)', () => {
  it('is evictable for claude-sdk', () => {
    expect(isEvictableEngine('claude-sdk')).toBe(true);
  });

  it('is evictable for openai-api', () => {
    expect(isEvictableEngine('openai-api')).toBe(true);
  });
});

describe('EmbeddedAgentWorkerService — fatal incarnation replacement (#1414)', () => {
  /**
   * The whole fix in one arrangement: a live claude-sdk worker whose child
   * only exits when signalled, so `deactivate` has to walk its escalation --
   * which is also what would deadlock if the replacement were awaited from
   * inside the stdout reader.
   */
  function setupFatal(opts?: { sdkSessionId?: string }) {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
      ...(opts?.sdkSessionId !== undefined ? { sdkSessionId: opts.sdkSessionId } : {}),
    });
    return { h, fake };
  }

  it('replaces the incarnation, so a worker whose engine died alone comes back', async () => {
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);

    expect(fake.children.length).toBe(2);
    expect(h.worker.subprocess).not.toBeNull();
  });

  it('clears turnActive THROUGH the exit observer, so the next message is admitted', async () => {
    // The Issue's symptom, stated as a test: with a turn admitted and the
    // engine dead, every later message was refused with TURN_IN_PROGRESS
    // forever. Nothing here clears `turnActive` directly -- the replacement
    // reaches the observer, which is the existing writer.
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    const admitted = await h.service.sendUserMessage(h.sessionId, h.workerId, 'first message after the SDK died');
    expect(admitted.ok).toBe(true);

    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);

    const afterRecovery = await h.service.sendUserMessage(h.sessionId, h.workerId, 'second message after the SDK died');
    expect(afterRecovery.ok).toBe(true);
  });

  it('revokes the MCP token, the other obligation the unobserved exit stranded', async () => {
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));
    expect(h.revokeByWorker).not.toHaveBeenCalled();

    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);

    expect(h.revokeByWorker).toHaveBeenCalled();
  });

  it('appends the server-authored exited row the unobserved death never produced', async () => {
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);

    const appended = appendedLines(h.bufferOutput);
    expect(appended.some((line) => line.includes('"exited"'))).toBe(true);
  });

  it('does NOT synthesize a turn-error, which would close the turn turn-interrupted describes', async () => {
    // findInterruptedTurnId's terminal set includes `turn-error`, so a
    // server-authored one here would make the marker structurally unreachable
    // for the very turn it is about. R1 made the same call for the same reason.
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);

    const appended = appendedLines(h.bufferOutput);
    expect(appended.some((line) => line.includes('"turn-error"'))).toBe(false);
  });

  it('runs one replacement even when the engine reports the death twice', async () => {
    // The engine reports it from the transport throw, and again from every
    // later `runTurn`. A second replacement would deactivate the incarnation
    // the first one just started.
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    fake.children[0].pushStdout(FATAL_LINE);
    fake.children[0].pushStdout(FATAL_LINE);
    await waitFor(() => fake.children.length === 2, 3000);
    await new Promise((r) => setTimeout(r, 80));

    expect(fake.children.length).toBe(2);
  });
});

describe('EmbeddedAgentWorkerService — fatal crash-loop bound (#1414)', () => {
  function setupFatal() {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    return { h, fake };
  }

  /** Drive a fatal on the newest child and wait for the chain to settle. */
  async function fatalOn(fake: MultiChildFakeSpawn, index: number, expectSpawns: number | null): Promise<void> {
    fake.children[index].setOnKill(() => fake.children[index].simulateExit(137));
    fake.children[index].pushStdout(FATAL_LINE);
    if (expectSpawns !== null) {
      await waitFor(() => fake.children.length === expectSpawns, 3000);
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  it('stops after ONE replacement when the cause is persistent', async () => {
    // An infinite respawn is worse than the brick. The second fatal in a
    // chain gets the teardown but not the replacement.
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);

    await fatalOn(fake, 0, 2);
    expect(fake.children.length).toBe(2);

    await fatalOn(fake, 1, null);

    expect(fake.children.length).toBe(2);
  });

  it('leaves the worker VISIBLY exited once the bound is reached', async () => {
    // "Stop replacing" must not mean "stop collecting". Skipping the teardown
    // at the bound would leave the worker in this Issue's own
    // dead-but-unobserved state, permanently.
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);

    await fatalOn(fake, 0, 2);
    await fatalOn(fake, 1, null);

    expect(h.worker.subprocess).toBeNull();
    expect(h.worker.activityState).toBe('idle');
    expect(h.globalExit).toHaveBeenCalled();
  });

  it('does not end the chain on an idle reported before ready', async () => {
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);
    await fatalOn(fake, 0, 2);

    fake.children[1].pushStdout(IDLE_LINE);
    fake.children[1].pushStdout('{"v":1,"type":"context-compacted","source":"manual"}\n');
    await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes('"manual"')));
    await fatalOn(fake, 1, null);

    expect(fake.children.length).toBe(2);
  });

  it('resets the chain on a completed turn, so a later unrelated fatal is replaced again', async () => {
    const { h, fake } = setupFatal();
    await h.service.activate(h.sessionId, h.workerId);

    await fatalOn(fake, 0, 2);
    expect(fake.children.length).toBe(2);

    // The replacement round-trips a turn: the chain is over.
    fake.children[1].pushStdout(READY_LINE);
    fake.children[1].pushStdout(IDLE_LINE);
    await new Promise((r) => setTimeout(r, 40));

    await fatalOn(fake, 1, 3);

    expect(fake.children.length).toBe(3);
  });
});

describe('EmbeddedAgentWorkerService — fatal routing leaves openai-api alone (#1414)', () => {
  it('does not replace an openai-api incarnation on fatal', async () => {
    // Every openai-api fatal is a construction failure that exits(1) on its
    // own, and "activation failed, stay exited" is the behaviour that engine
    // must keep. The routing is never entered for it -- not merely idempotent.
    const fake = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: fake.fn, shutdownGraceMs: 10, sigtermTimeoutMs: 10 });
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    fake.children[0].pushStdout(FATAL_LINE);
    await new Promise((r) => setTimeout(r, 80));

    expect(fake.children.length).toBe(1);
    expect(fake.children[0].killSignals.length).toBe(0);
  });

  it('still lets the exit observer collect the openai-api fatal alone', async () => {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: fake.fn, shutdownGraceMs: 10, sigtermTimeoutMs: 10 });
    await h.service.activate(h.sessionId, h.workerId);

    fake.children[0].pushStdout(FATAL_LINE);
    fake.children[0].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null, 3000);

    expect(h.revokeByWorker).toHaveBeenCalledTimes(1);
    expect(h.globalExit).toHaveBeenCalledTimes(1);
    expect(fake.children.length).toBe(1);
  });
});

describe('EmbeddedAgentWorkerService — fatal racing a natural exit (#1414 Hazard 2)', () => {
  it('collects exactly once when a claude-sdk construction fatal takes the harness down too', async () => {
    // The one remaining case where the harness exits on its own AND the
    // routing fires: `main.ts`'s SDK-engine construction failure emits `fatal`
    // and then returns null, so the process exits underneath the replacement's
    // `deactivate`. The observer must still run once -- no double revoke, no
    // double exit callback -- and the bound still allows the single retry.
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);

    // fatal and the natural exit arrive together, as construction failure does.
    fake.children[0].pushStdout(FATAL_LINE);
    fake.children[0].simulateExit(1);
    await waitFor(() => fake.children.length === 2, 3000);
    await new Promise((r) => setTimeout(r, 80));

    expect(fake.children.length).toBe(2);
    // One collection for the dead incarnation; the replacement is still live.
    expect(h.revokeByWorker).toHaveBeenCalledTimes(1);
    expect(h.globalExit).toHaveBeenCalledTimes(1);
    expect(fake.children[0].killSignals.length).toBe(0);
  });
});

describe('EmbeddedAgentWorkerService — fatal during a requested shutdown (#1414)', () => {
  it('does NOT revive a worker somebody deliberately deactivated', async () => {
    // `deactivate`'s escalation can kill the SDK's child before the harness
    // itself goes, and the transport throw beats the exit. Replacing on that
    // fatal would bring back a worker the user (or an eviction policy) just
    // took down. `shutdownRequested` is set synchronously by `deactivate`,
    // so the fatal always lands after it rather than racing it.
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    // The child emits a fatal on its way out, then exits -- the shape a
    // signalled teardown of a live SDK session produces.
    fake.children[0].setOnKill(() => {
      fake.children[0].pushStdout(FATAL_LINE);
      setTimeout(() => fake.children[0].simulateExit(143), 5);
    });

    await h.service.deactivate(h.sessionId, h.workerId);
    await new Promise((r) => setTimeout(r, 120));

    expect(fake.children.length).toBe(1);
    expect(h.worker.subprocess).toBeNull();
  });
});

describe('EmbeddedAgentWorkerService — a refused resume and a fatal from the same transport error', () => {
  it('replaces the incarnation ONCE when both events arrive together', async () => {
    // `sdk-engine`'s transport-error path calls `reportRefusedResume()` and
    // then `handleFatal()` in sequence, so one dead transport emits BOTH a
    // `sdk-resume-failed` row and a `fatal` row. The two recoveries have
    // independent guards (`resumeRecoveryStarted`, `fatalReplacementStarted`)
    // that know nothing about each other, so what actually prevents a second
    // teardown is `deactivate`'s synchronous prefix setting
    // `shutdownRequested` before the reader reaches the `fatal` line.
    //
    // That protection is a property of statement ordering, and this test is
    // its pin. Its reach was MEASURED rather than assumed, because the first
    // two assertions that looked like they pinned it did not:
    //
    // - Spawn count alone is masked. Remove the guard and the fatal path does
    //   start a second teardown, but `activate`'s in-flight map collapses the
    //   two re-activations back into one spawn, so the count stays 2.
    // - A single `await Promise.resolve()` inserted before the `deactivate`
    //   call does NOT break the contract. Its continuation is queued before
    //   the reader's own, so the guard is still set by the time the `fatal`
    //   line is handled. The ordering tolerates one microtask.
    // - A deferral that outlasts the reader's next line (a timer, or any real
    //   I/O await) DOES break it, and this test fails on it.
    //
    // So the observable that is not masked is the teardown itself: each
    // `deactivate` writes one `shutdown` command, and a second one means the
    // fatal was not absorbed.
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));

    // Both rows, in the order the engine emits them.
    fake.children[0].pushStdout(
      `${JSON.stringify({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: 'sess-prev', reason: 'refused' })}\n`,
    );
    fake.children[0].pushStdout(FATAL_LINE);

    await waitFor(() => fake.children.length >= 2, 3000);
    await new Promise((r) => setTimeout(r, 150));

    expect(fake.children.length).toBe(2);
    expect(h.worker.subprocess).not.toBeNull();
    // The spawn count alone does NOT pin the ordering property: with the
    // guard removed the fatal path still starts a second teardown, and
    // `activate`'s in-flight map quietly collapses the two re-activations
    // back into one spawn. The teardown itself is the observable that does
    // not get masked -- each `deactivate` writes one `shutdown` command, so
    // a second one means the fatal was not absorbed.
    const shutdowns = fake.children[0].stdinWrites.filter((w) => w.includes('"shutdown"')).length;
    expect(shutdowns).toBe(1);
  });
});

// Reach measured (whole describe block): skipping the `ensureMemoryDirFn`
// call entirely in `runActivation` (leaving `memoryDir` always `undefined`,
// as if the try/catch block around it were removed) fails 4 of the 6 pins
// below -- the two seam-polarity tests are unaffected by construction,
// since they already force `undefined` via their own override.
describe('EmbeddedAgentWorkerService — memory layer (epic #1636 Phase 2)', () => {
  // Reach measured: reverting `ensureMemoryDirFn` to a no-op (never called)
  // fails this pin's `expect(sawExpectedDir).toBe(true)` -- measured while
  // authoring this test by temporarily stubbing `this.ensureMemoryDirFn` to
  // `async () => undefined` at the call site and confirming the assertion
  // below fails.
  it('worktree session: composes init.context.memoryDir from the resolver and creates the dir (mode 0700) before spawn', async () => {
    const expectedDir = new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()).getMemoryDir('def-1', {
      kind: 'repository',
    });
    let sawExpectedDir = false;
    const fakeForMemoryLayer = makeFakeSpawn();
    const wrappedSpawn: SpawnAsUserFn = (opts) => {
      const st = lstatSync(expectedDir);
      sawExpectedDir = st.isDirectory() && (st.mode & 0o7777) === 0o700;
      return fakeForMemoryLayer.fn(opts);
    };
    const h = setup({ spawnAsUserFnOverride: wrappedSpawn });

    await h.service.activate(h.sessionId, h.workerId);

    expect(sawExpectedDir).toBe(true);
    const first = JSON.parse(fakeForMemoryLayer.stdinWrites[0]);
    expect(first.context.memoryDir).toBe(expectedDir);
  });

  it('quick session: composes init.context.memoryDir with the quick-session cwd-slug (fallback slug for a nonexistent cwd)', async () => {
    const h = setup({ quickSession: true });
    await h.service.activate(h.sessionId, h.workerId);

    const resolver = new SessionDataPathResolver(TEST_BASE_DIR, tmpdir());
    const expectedSlug = computeQuickCwdSlug('/test/quick');
    const expectedDir = resolver.getMemoryDir('def-1', { kind: 'quick', cwdSlug: expectedSlug });

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.context.memoryDir).toBe(expectedDir);
  });

  // Reach measured: this test's own assertions fail (activation succeeds,
  // spawn is called) if `ensureMemoryDir`'s symlink check is removed --
  // confirmed by the same mutation `memory-dir.test.ts` measures directly
  // against `ensureMemoryDir` in isolation.
  it('a pre-created symlink at the memory path fails activation loudly and rolls back (no spawn, token revoked)', async () => {
    const expectedDir = new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()).getMemoryDir('def-1', {
      kind: 'repository',
    });
    await mkdir(join(expectedDir, '..'), { recursive: true });
    // Earlier tests in this file may have already created `expectedDir` as
    // an ordinary directory (every default-definition test shares 'def-1').
    // Remove it first so `symlink` below does not hit EEXIST.
    await rm(expectedDir, { recursive: true, force: true }).catch(() => {});
    const bogusTarget = join(expectedDir, '..', 'not-the-memory-dir');
    await mkdir(bogusTarget, { recursive: true });
    await symlink(bogusTarget, expectedDir);

    const h = setup();
    let caught: unknown;
    try {
      await h.service.activate(h.sessionId, h.workerId);
    } catch (err) {
      caught = err;
    }

    try {
      expect(caught).toBeInstanceOf(EmbeddedAgentActivationError);
      expect((caught as Error).message).toContain('memory directory verification failed');
      expect(h.fake.captured.length).toBe(0);
      expect(h.revokeByWorker).toHaveBeenCalledTimes(1);
    } finally {
      // Runs even when an assertion above fails: the symlink sits at
      // `memory/def-1`, which every default-definition test in this file
      // shares, so leaving it behind would turn one failure into a cascade
      // of unrelated verification failures that hides its own cause.
      await unlink(expectedDir).catch(() => {});
      await rm(bogusTarget, { recursive: true, force: true }).catch(() => {});
    }
  });

  // Reach measured: reverting to a real `ensureMemoryDirFn` (dropping this
  // override) makes `'memoryDir' in first.context` true -- confirmed while
  // authoring this test.
  it('seam polarity: an ensureMemoryDirFn override returning undefined omits memoryDir from init.context entirely', async () => {
    const h = setup({ ensureMemoryDirFnOverride: async () => undefined });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('memoryDir' in first.context).toBe(false);
  });

  describe('third loader call site (restore branch, openai-api)', () => {
    // Pins site-3 WIRING only -- that the restore branch's `loadInstructions`
    // receives `memoryDir` -- via the header the loader always renders when
    // the path is present. The index CONTENT is deliberately not asserted
    // here: in the full server suite `fs/promises` is process-globally
    // swapped for memfs (mock-fs-helper.ts) while the loader reads the index
    // through `Bun.file` (real fs), so a file this test wrote would be
    // invisible to the loader in one run and visible in the other -- an
    // assertion whose meaning depends on the run. The index content is the
    // loader's own pin (system-prompt.test.ts); what the model actually sees
    // after a restart is main.test.ts's restart pin (Architect ruling on
    // #1691: main.ts replaces this head with site 1's reassembly).
    // Reach: skipping the `ensureMemoryDirFn` call in `runActivation` fails
    // the PRESENT half; dropping `memoryDir` from the restore branch's
    // `loadInstructions` call alone fails it too (the header comes only from
    // that call) -- both measured.
    const RESTORABLE_STREAM = [
      JSON.stringify({ v: 1, type: 'user-message', id: 'm1', text: 'hi there' }),
      JSON.stringify({ v: 1, type: 'assistant-message', turnId: 'm1', text: 'hello back' }),
      JSON.stringify({ v: 1, type: 'state', state: 'idle' }),
    ].join('\n');

    it('PRESENT: the restored conversation head carries the memory header for the resolver\'s memoryDir', async () => {
      const expectedDir = new SessionDataPathResolver(TEST_BASE_DIR, tmpdir()).getMemoryDir('def-1', {
        kind: 'repository',
      });
      const h = setup({
        everActivated: true,
        readHistoryWithOffsetResult: { data: RESTORABLE_STREAM },
      });
      await h.service.activate(h.sessionId, h.workerId);

      const first = JSON.parse(h.fake.stdinWrites[0]);
      const head = first.restoredConversation[0].content as string;
      expect(head).toContain(`--- Memory: ${expectedDir} ---`);
    });

    it('ABSENT (seam polarity): with ensureMemoryDirFn returning undefined, the restored head has no memory header', async () => {
      const h = setup({
        everActivated: true,
        readHistoryWithOffsetResult: { data: RESTORABLE_STREAM },
        ensureMemoryDirFnOverride: async () => undefined,
      });
      await h.service.activate(h.sessionId, h.workerId);

      const first = JSON.parse(h.fake.stdinWrites[0]);
      const head = first.restoredConversation[0].content as string;
      expect(head).not.toContain('--- Memory:');
    });
  });
});

// ---------------------------------------------------------------------------
// epic #1636 Phase 5 PR-2: MCP server permission wiring
// (docs/design/embedded-agent-sdk-engine.md §4.5's "the approval record")
// ---------------------------------------------------------------------------

describe('EmbeddedAgentWorkerService — allowedProjectMcpServers composition', () => {
  it('composes allowedProjectMcpServers from allow-decision rows for a claude-sdk worktree session', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      mcpServerPermissionRows: [
        {
          scope: { kind: 'repository', repositoryId: 'repo-1' },
          serverName: 'chrome-devtools',
          configHash: 'hash-1',
          decision: 'allow',
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          scope: { kind: 'repository', repositoryId: 'repo-1' },
          serverName: 'other-server',
          configHash: 'hash-2',
          decision: 'deny',
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.allowedProjectMcpServers).toEqual([{ name: 'chrome-devtools', hash: 'hash-1' }]);
    expect(h.listByScope).toHaveBeenCalledWith({ kind: 'repository', repositoryId: 'repo-1' });
  });

  it('sends an empty allowedProjectMcpServers when the repository has no allow rows', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.allowedProjectMcpServers).toEqual([]);
  });

  it('composes allowedProjectMcpServers for a quick session from its realpath-resolved path scope (Issue #1786)', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      quickSession: true,
      mcpServerPermissionRows: [
        {
          scope: { kind: 'path', locationPath: '/test/quick' },
          serverName: 'chrome-devtools',
          configHash: 'hash-1',
          decision: 'allow',
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.allowedProjectMcpServers).toEqual([{ name: 'chrome-devtools', hash: 'hash-1' }]);
    // `/test/quick` (buildInternalQuickSession's default locationPath) does
    // not exist on real disk in this test process, so `resolveMcpPermissionScope`
    // falls back to `path.resolve` -- the fallback path.resolve of an
    // already-absolute path is a no-op, giving back the same string.
    expect(h.listByScope).toHaveBeenCalledWith({ kind: 'path', locationPath: '/test/quick' });
  });

  it('never sends allowedProjectMcpServers on an openai-api init command', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect('allowedProjectMcpServers' in first).toBe(false);
    expect(h.listByScope).not.toHaveBeenCalled();
  });
});

describe('EmbeddedAgentWorkerService — disableClaudeAiConnectors composition (the per-user claude.ai connectors toggle)', () => {
  it('composes disableClaudeAiConnectors: true when the dep resolves true, for a claude-sdk worker', async () => {
    const h = setup({ definition: SDK_DEFINITION, disableClaudeAiConnectors: true });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.disableClaudeAiConnectors).toBe(true);
  });

  it('composes disableClaudeAiConnectors: false when the dep resolves false, for a claude-sdk worker', async () => {
    const h = setup({ definition: SDK_DEFINITION, disableClaudeAiConnectors: false });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.disableClaudeAiConnectors).toBe(false);
  });

  it('never sends disableClaudeAiConnectors on an openai-api init command, and never calls the resolver', async () => {
    const resolveDisableClaudeAiConnectorsFn = mock(async () => true);
    const h = setup({ resolveDisableClaudeAiConnectorsFn });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('openai-api');
    expect('disableClaudeAiConnectors' in first).toBe(false);
    expect(resolveDisableClaudeAiConnectorsFn).not.toHaveBeenCalled();
  });

  it('resolves with the same userId (session.createdBy) used to mint the MCP caller identity', async () => {
    const resolveDisableClaudeAiConnectorsFn = mock(async () => false);
    const h = setup({
      definition: SDK_DEFINITION,
      createdBy: 'user-connectors-test',
      resolveDisableClaudeAiConnectorsFn,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(resolveDisableClaudeAiConnectorsFn).toHaveBeenCalledWith('user-connectors-test');
  });

  it('propagates a throwing resolveDisableClaudeAiConnectors uncaught -- activation fails loudly, never silently defaults', async () => {
    const resolveDisableClaudeAiConnectorsFn = mock(async () => {
      throw new Error('simulated preferences read failure');
    });
    const h = setup({ definition: SDK_DEFINITION, resolveDisableClaudeAiConnectorsFn });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow(
      'simulated preferences read failure',
    );
  });
});

describe('EmbeddedAgentWorkerService — sandboxConfig wire composition (Layer 2 PR D2, #2359)', () => {
  it('unresolved resolution -> sandboxConfig: null on the claude-sdk init command', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      resolveSandboxConfigFnOverride: async () => {
        throw new Error('simulated resolution failure');
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('claude-sdk');
    expect(first.sandboxConfig).toBeNull();
    expect(h.service.getEmbeddedAgentSandboxResolution(h.workerId)?.status).toBe('unresolved');
  });

  // Layer 2 PR F3a (#2371): widened from the original D2/E rule -- a
  // resolved-but-disabled config now carries the FULL config object
  // (enabled: false preserved), never collapsed to null. Re-adding the old
  // `&& sandboxConfig.config.enabled` gate to `wireSandboxConfig` makes
  // this test fail (polarity confirmed).
  it('resolved but disabled -> sandboxConfig carries the FULL config object (enabled: false preserved) on the claude-sdk init command', async () => {
    const resolvedConfig = {
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: ['rm *'], allow: [], ask: [] },
    };
    const h = setup({ definition: SDK_DEFINITION, resolveSandboxConfigFnOverride: async () => resolvedConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.sandboxConfig).toEqual(resolvedConfig);
    expect(first.sandboxConfig.enabled).toBe(false);
  });

  it('resolved and enabled -> sandboxConfig carries the exact config object on the claude-sdk init command', async () => {
    const resolvedConfig = {
      enabled: true,
      filesystem: { denyRead: ['/secret'], allowRead: [], allowWrite: [], denyWrite: ['/deny'] },
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      bashRules: { deny: ['rm *'], allow: [], ask: [] },
    };
    const h = setup({ definition: SDK_DEFINITION, resolveSandboxConfigFnOverride: async () => resolvedConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.sandboxConfig).toEqual(resolvedConfig);
  });

  // Layer 2 PR E (#2365): the same reduction, now extended to the
  // openai-api arm -- REQUIRED, never omitted, same three-row table.
  it('unresolved resolution -> sandboxConfig: null on the openai-api init command', async () => {
    const h = setup({
      resolveSandboxConfigFnOverride: async () => {
        throw new Error('simulated resolution failure');
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('openai-api');
    expect(first.sandboxConfig).toBeNull();
  });

  // Layer 2 PR F3a (#2371): same widening as the claude-sdk arm above --
  // a resolved-but-disabled config now carries the FULL config object,
  // never collapsed to null, so this engine's `Bash` tool can still read
  // `bashRules` off it regardless of `enabled`.
  it('resolved but disabled -> sandboxConfig carries the FULL config object (enabled: false preserved) on the openai-api init command', async () => {
    const resolvedConfig = {
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: ['rm *'], allow: [], ask: [] },
    };
    const h = setup({ resolveSandboxConfigFnOverride: async () => resolvedConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('openai-api');
    expect(first.sandboxConfig).toEqual(resolvedConfig);
    expect(first.sandboxConfig.enabled).toBe(false);
  });

  it('resolved and enabled -> sandboxConfig carries the exact config object on the openai-api init command', async () => {
    const resolvedConfig = {
      enabled: true,
      filesystem: { denyRead: ['/secret'], allowRead: [], allowWrite: [], denyWrite: ['/deny'] },
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      bashRules: { deny: ['rm *'], allow: [], ask: [] },
    };
    const h = setup({ resolveSandboxConfigFnOverride: async () => resolvedConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.engine).toBe('openai-api');
    expect(first.sandboxConfig).toEqual(resolvedConfig);
  });
});

describe('EmbeddedAgentWorkerService — ASRT CLI path spawn-env composition (Layer 2 PR E, #2365)', () => {
  const enabledConfig = {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
  const disabledConfig = { ...enabledConfig, enabled: false };

  it('openai-api + resolved+enabled -> env carries ASRT_CLI_PATH/ASRT_BUN_PATH with the resolver/config values, and initCommand.sandboxConfig carries the config', async () => {
    const resolveAsrtCliPathFnOverride = mock(() => ({ path: '/opt/asrt/dist/cli.js', source: 'env' as const }));
    const h = setup({
      resolveSandboxConfigFnOverride: async () => enabledConfig,
      resolveAsrtCliPathFnOverride,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(resolveAsrtCliPathFnOverride).toHaveBeenCalledTimes(1);
    const opts = h.fake.captured[0];
    expect(opts.env?.ASRT_CLI_PATH).toBe('/opt/asrt/dist/cli.js');
    expect(opts.env?.ASRT_BUN_PATH).toBe(serverConfig.ASRT_BUN_PATH);

    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.sandboxConfig).toEqual(enabledConfig);
  });

  it('a throwing resolveAsrtCliPathFn: env carries neither key, a warning is logged, and activation still succeeds (never blocked)', async () => {
    const resolveAsrtCliPathFnOverride = mock(() => {
      throw new Error('simulated ASRT CLI path resolution failure');
    });
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const h = setup({
        resolveSandboxConfigFnOverride: async () => enabledConfig,
        resolveAsrtCliPathFnOverride,
      });
      await h.service.activate(h.sessionId, h.workerId);

      const opts = h.fake.captured[0];
      expect('ASRT_CLI_PATH' in (opts.env ?? {})).toBe(false);
      expect('ASRT_BUN_PATH' in (opts.env ?? {})).toBe(false);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[1] ?? '').includes('Failed to resolve the ASRT CLI path'),
        ),
      ).toBe(true);
      // Activation reached the point of writing the init command -- it was
      // not blocked by the resolver's failure.
      expect(h.fake.stdinWrites.length).toBeGreaterThan(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('claude-sdk engine: env never carries either key, regardless of sandboxConfig', async () => {
    const resolveAsrtCliPathFnOverride = mock(() => ({ path: '/opt/asrt/dist/cli.js', source: 'env' as const }));
    const h = setup({
      definition: SDK_DEFINITION,
      resolveSandboxConfigFnOverride: async () => enabledConfig,
      resolveAsrtCliPathFnOverride,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(resolveAsrtCliPathFnOverride).not.toHaveBeenCalled();
    const opts = h.fake.captured[0];
    expect('ASRT_CLI_PATH' in (opts.env ?? {})).toBe(false);
    expect('ASRT_BUN_PATH' in (opts.env ?? {})).toBe(false);
  });

  // Layer 2 PR F3a (#2371): the ASRT env composition still gates on
  // `enabled` (unchanged -- the srt wrap itself is not engaged when
  // disabled), but the wire `sandboxConfig` field now carries the FULL
  // config object rather than null, so this engine's `Bash` tool can still
  // read `bashRules` off it.
  it('sandboxConfig disabled -> env never carries either key, and openai-api initCommand.sandboxConfig carries the FULL config object', async () => {
    const resolveAsrtCliPathFnOverride = mock(() => ({ path: '/opt/asrt/dist/cli.js', source: 'env' as const }));
    const h = setup({
      resolveSandboxConfigFnOverride: async () => disabledConfig,
      resolveAsrtCliPathFnOverride,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(resolveAsrtCliPathFnOverride).not.toHaveBeenCalled();
    const opts = h.fake.captured[0];
    expect('ASRT_CLI_PATH' in (opts.env ?? {})).toBe(false);
    expect('ASRT_BUN_PATH' in (opts.env ?? {})).toBe(false);
    const first = JSON.parse(h.fake.stdinWrites[0]);
    expect(first.sandboxConfig).toEqual(disabledConfig);
  });

  it('sandboxConfig unresolved -> env never carries either key', async () => {
    const resolveAsrtCliPathFnOverride = mock(() => ({ path: '/opt/asrt/dist/cli.js', source: 'env' as const }));
    const h = setup({
      resolveSandboxConfigFnOverride: async () => {
        throw new Error('simulated resolution failure');
      },
      resolveAsrtCliPathFnOverride,
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(resolveAsrtCliPathFnOverride).not.toHaveBeenCalled();
    const opts = h.fake.captured[0];
    expect('ASRT_CLI_PATH' in (opts.env ?? {})).toBe(false);
    expect('ASRT_BUN_PATH' in (opts.env ?? {})).toBe(false);
  });
});

describe('EmbeddedAgentWorkerService — gateway scratch-dir spawn-env composition (Major 2, Issue #2365/#2366)', () => {
  const enabledConfig = {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
  const disabledConfig = { ...enabledConfig, enabled: false };

  it('openai-api + sandbox resolved+enabled -> env carries SANDBOX_GATEWAY_SCRATCH_DIR with resolveSandboxConfigScratchDir()\'s value', async () => {
    const h = setup({ resolveSandboxConfigFnOverride: async () => enabledConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const opts = h.fake.captured[0];
    expect(opts.env?.SANDBOX_GATEWAY_SCRATCH_DIR).toBe(resolveSandboxConfigScratchDir());
  });

  it('openai-api + sandbox DISABLED -> env STILL carries the var (unconditional, unlike ASRT_CLI_PATH/ASRT_BUN_PATH)', async () => {
    const h = setup({ resolveSandboxConfigFnOverride: async () => disabledConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const opts = h.fake.captured[0];
    expect(opts.env?.SANDBOX_GATEWAY_SCRATCH_DIR).toBe(resolveSandboxConfigScratchDir());
  });

  it('openai-api + sandbox UNRESOLVED -> env STILL carries the var', async () => {
    const h = setup({
      resolveSandboxConfigFnOverride: async () => {
        throw new Error('simulated resolution failure');
      },
    });
    await h.service.activate(h.sessionId, h.workerId);

    const opts = h.fake.captured[0];
    expect(opts.env?.SANDBOX_GATEWAY_SCRATCH_DIR).toBe(resolveSandboxConfigScratchDir());
  });

  it('claude-sdk engine -> env ALSO carries the var (both engines, unlike the ASRT pair which is openai-api-only)', async () => {
    const h = setup({ definition: SDK_DEFINITION, resolveSandboxConfigFnOverride: async () => enabledConfig });
    await h.service.activate(h.sessionId, h.workerId);

    const opts = h.fake.captured[0];
    expect(opts.env?.SANDBOX_GATEWAY_SCRATCH_DIR).toBe(resolveSandboxConfigScratchDir());
  });
});

describe('EmbeddedAgentWorkerService — mcp-servers-discovered event handling', () => {
  it('populates worker.mcpServers from the discovered event, merges in a deny-row override, and persists', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      mcpServerPermissionRows: [
        {
          scope: { kind: 'repository', repositoryId: 'repo-1' },
          serverName: 'other-server',
          configHash: 'hash-2',
          decision: 'deny',
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();

    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [
          { name: 'agent-console', scope: 'reserved' },
          // Matches the recorded deny row's (name, hash) key -- the
          // subprocess itself reported it 'allowed', but a deny row
          // overrides it to 'denied'.
          { name: 'other-server', scope: 'project', hash: 'hash-2', decision: 'allowed' },
          // No matching permission row -- keeps the subprocess's own
          // 'pending' reading unchanged.
          { name: 'yet-another', scope: 'project', hash: 'hash-3', decision: 'pending' },
        ],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    expect(h.worker.mcpServers).toEqual([
      { name: 'agent-console', scope: 'reserved' },
      { name: 'other-server', scope: 'project', hash: 'hash-2', decision: 'denied' },
      { name: 'yet-another', scope: 'project', hash: 'hash-3', decision: 'pending' },
    ]);
    expect(h.persistSession).toHaveBeenCalled();
  });

  it('a later discovered event MERGES rather than erasing a still-pending project row (previously last-write-wins wiped the pending pair)', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'agent-console', scope: 'reserved' }],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.name === 'agent-console'));

    // chrome-devtools's discovered pair MUST survive: the second event never
    // carries hash/decision for ANY entry (system:init/mcpServerStatus()
    // never do, per emitMcpServersDiscovered's own doc comment), so a plain
    // last-write-wins replacement would silently wipe it -- exactly the
    // defect this PR fixes. Non-project (here reserved) rows
    // still fully replace on each arrival, unchanged.
    expect(h.worker.mcpServers).toEqual([
      { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' },
      { name: 'agent-console', scope: 'reserved' },
    ]);
  });

  it("form (a) is the sole authority for a pending pair's hash/decision -- a later form (b)/(c) event (reserved + one now-connected server, neither carrying hash/decision) never erases it", async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    // Form (a): activation-time discovery. A stays pending; B is already
    // allowed (a durable approval from before this activation).
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [
          { name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' },
          { name: 'B', scope: 'project', hash: 'hash-b', decision: 'allowed' },
        ],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    // Form (b): a `system:init` occurrence reports ONLY the reserved server
    // plus B (now live and connected) -- A is not yet part of the SDK's own
    // session (still pending, never started), so it is absent from this
    // report entirely, exactly as `emitMcpServersDiscovered` documents.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [
          { name: 'agent-console', scope: 'reserved', status: 'connected' },
          { name: 'B', scope: 'project', status: 'connected' },
        ],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.name === 'B' && entry.status === 'connected'));

    const byName = new Map((h.worker.mcpServers ?? []).map((entry) => [entry.name, entry]));
    expect(byName.get('A')).toEqual({ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' });
    expect(byName.get('B')).toEqual({
      name: 'B',
      scope: 'project',
      hash: 'hash-b',
      decision: 'allowed',
      status: 'connected',
    });
    expect(byName.get('agent-console')).toEqual({ name: 'agent-console', scope: 'reserved', status: 'connected' });
  });

  it('a project row already ALLOWED from an earlier durable approval keeps its hash/decision (service-computed, deny-merged) through a later status-only report', async () => {
    const h = setup({
      definition: SDK_DEFINITION,
      mcpServerPermissionRows: [
        {
          scope: { kind: 'repository', repositoryId: 'repo-1' },
          serverName: 'A',
          configHash: 'hash-a',
          decision: 'allow',
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    await h.service.activate(h.sessionId, h.workerId);

    // Form (a): A was already durably approved before this activation.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    // Form (c): a fresh mcpServerStatus() read after A actually connected --
    // status only, no hash/decision.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', status: 'connected' }],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.status === 'connected'));

    expect(h.worker.mcpServers).toEqual([
      { name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed', status: 'connected' },
    ]);
  });

  it('a live allow recorded AFTER form (a) is not reverted to pending by a later status-only report (CHANGES-REQUESTED: the merge previously read only `deny` rows)', async () => {
    // `SessionManager.setMcpServerPermissions` patches `worker.mcpServers`
    // directly the instant a live allow lands, but never tells THIS
    // handler's own `runtime.projectDiscovery` snapshot about it. Passing a
    // mutable array (never replaced, only pushed to) lets this test append
    // the durable row BETWEEN the two discovered events, exactly mirroring
    // that a permission decision can be recorded after form (a)'s snapshot
    // was taken but before a later `mcp-servers-discovered` arrival.
    const permissionRows: Array<{
      scope: McpPermissionScope;
      serverName: string;
      configHash: string;
      decision: 'allow' | 'deny';
      decidedBy: string;
      createdAt: string;
      decidedAt: string;
    }> = [];
    const h = setup({ definition: SDK_DEFINITION, mcpServerPermissionRows: permissionRows });
    await h.service.activate(h.sessionId, h.workerId);

    // Form (a): A is pending -- no durable row exists yet.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);
    expect(h.worker.mcpServers).toEqual([{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }]);

    // The live-apply path's durable write lands (what
    // `SessionManager.setMcpServerPermissions` does on a real allow) --
    // `runtime.projectDiscovery` is NOT told about this.
    permissionRows.push({
      scope: { kind: 'repository', repositoryId: 'repo-1' },
      serverName: 'A',
      configHash: 'hash-a',
      decision: 'allow',
      decidedBy: 'user-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      decidedAt: '2026-01-01T00:00:00.000Z',
    });

    // Form (c): the live `setMcpServers` call the allow itself triggered
    // reports A connected -- status only, no hash/decision.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', status: 'connected' }],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.status === 'connected'));

    // Must read `allowed` (from the repository row), never the stale
    // `pending` reading `runtime.projectDiscovery` still carries.
    //
    // Polarity confirmed: temporarily reverting the merge's `finalDecision`
    // computation to deny-only (`decisionByKey.get(key) === 'denied' ?
    // 'denied' : decision`, dropping the `allow` case) made this assertion
    // fail with an actual `decision` of `'pending'` (the row's `status`
    // still correctly read `'connected'`, producing exactly the
    // self-contradictory pending+connected row this Issue's review
    // described). Reverted after confirming the failure.
    expect(h.worker.mcpServers).toEqual([
      { name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed', status: 'connected' },
    ]);
  });

  it('a transient permission-repository read failure is skipped for THIS event only -- WARN logged, worker.mcpServers unchanged, next event processed normally once the repository recovers (CodeRabbit MAJOR / Architect ruling)', async () => {
    const WARN_MESSAGE =
      'Failed to load MCP server permission records; skipping this discovered event (worker.mcpServers unchanged, next event retries)';
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    // First discovered event (form a): repository healthy (the default,
    // non-throwing mock) -- establishes a real, non-trivial prior state so
    // "unchanged from before the failing event" below is a genuine claim,
    // not merely "stayed undefined".
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);
    const beforeFailure = h.worker.mcpServers;
    expect(beforeFailure).toEqual([{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }]);

    // The NEXT listByScope call rejects once; every call after that
    // reverts to the mock's default (non-throwing) implementation.
    h.listByScope.mockImplementationOnce(async () => {
      throw new Error('transient db read boom');
    });

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      // Second discovered event (form c-shaped: status only): triggers the
      // (e2) handler's own listByScope call, which rejects.
      h.fake.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'A', scope: 'project', status: 'connected' }],
        })}\n`,
      );
      await waitFor(() => warnSpy.mock.calls.some((call) => call[1] === WARN_MESSAGE));

      const warnCall = warnSpy.mock.calls.find((call) => call[1] === WARN_MESSAGE)!;
      const fields = warnCall[0] as Record<string, unknown>;
      expect(fields.sessionId).toBe(h.sessionId);
      expect(fields.workerId).toBe(h.workerId);
      expect(fields.err).toBeInstanceOf(Error);

      // Unchanged -- not merely equal in content, but the SAME reference:
      // the failed event never reached the assignment at all.
      expect(h.worker.mcpServers).toBe(beforeFailure);

      // Third discovered event, repository healthy again -- processed
      // normally. Without the local catch, the second event's uncaught
      // rejection propagates out of handleLoopLine into readStdout's own
      // try/catch, which ends the reader loop entirely -- so no line after
      // the failing one is ever read again, this third event included.
      //
      // Polarity confirmed: temporarily reverting the local try/catch back
      // to a bare `await this.deps.mcpServerPermissionRepository
      // .listByScope(scope)` made the EARLIER waitFor (line
      // ~5127, waiting for the WARN itself) time out -- the reader loop
      // died on the second event's uncaught rejection before ever logging
      // the WARN, which is a stronger failure than merely "the third event
      // is unreachable": nothing after the failing event runs at all,
      // including the very log line this fix exists to produce. Restored
      // after confirming the failure.
      h.fake.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'A', scope: 'project', status: 'connected' }],
        })}\n`,
      );
      await waitFor(() => h.worker.mcpServers !== beforeFailure);
      expect(h.worker.mcpServers).toEqual([
        { name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending', status: 'connected' },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/**
 * epic #1636 Phase 5 PR-3a: the `makeFakeSpawn` helper above is
 * a SINGLE fixed subprocess/stdout for the harness's whole life, shared
 * unmodified by many hundred pre-existing tests in this file -- broadening it
 * to support a second, independent incarnation risks destabilizing all of
 * them. This is a small, deliberately local duplicate of its SHAPE
 * (`workflow.md`'s Duplication check), needed only by the describe block
 * below: it returns a FRESH subprocess/stdin/stdout PER `spawnAsUserFn` call
 * instead of one fixed set, so a deactivate-then-reactivate cycle gets a
 * genuinely independent second incarnation to push events onto.
 */
interface FakeIncarnation {
  stdinWrites: string[];
  push: (s: string) => void;
  simulateExit: (code: number) => void;
}

function makeFakeMultiActivationSpawn(): { fn: SpawnAsUserFn; incarnations: FakeIncarnation[] } {
  const incarnations: FakeIncarnation[] = [];
  const fn: SpawnAsUserFn = () => {
    const stdinWrites: string[] = [];
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stderrStream = new ReadableStream<Uint8Array>({
      start(c) {
        stderrCtrl = c;
      },
    });
    const enc = new TextEncoder();
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    const stdin: FakeFileSink = {
      write: (chunk) => {
        // Real FileSink.write also accepts SharedArrayBuffer; this fixture is only
        // ever driven with string/Uint8Array chunks in practice, so narrow the cast.
        stdinWrites.push(
          typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array)
        );
        return 0;
      },
      end: () => 0,
      flush: () => 0,
    };
    const subprocess: FakeSubprocess = {
      pid: 9000 + incarnations.length,
      exited,
      stdin,
      stdout: stream,
      stderr: stderrStream,
      kill: () => {},
    };
    const incarnation: FakeIncarnation = {
      stdinWrites,
      push: (s: string) => ctrl.enqueue(enc.encode(s)),
      simulateExit: (code: number) => {
        resolveExited(code);
        ctrl.close();
        stderrCtrl.close();
      },
    };
    incarnations.push(incarnation);
    return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  };
  return { fn, incarnations };
}

describe('EmbeddedAgentWorkerService — mcp-servers-discovered form (a) is per-incarnation', () => {
  it("a second activation's form (a) fully replaces the previous incarnation's discovery snapshot -- no stale hash/decision leaks through", async () => {
    const multi = makeFakeMultiActivationSpawn();
    const h = setup({ definition: SDK_DEFINITION, spawnAsUserFnOverride: multi.fn });

    await h.service.activate(h.sessionId, h.workerId);
    multi.incarnations[0].push(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-v1', decision: 'pending' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);
    expect(h.worker.mcpServers).toEqual([{ name: 'A', scope: 'project', hash: 'hash-v1', decision: 'pending' }]);

    // A later status-only report on the SAME incarnation must not lose
    // hash-v1/pending -- this is what gives this test real polarity against
    // the merge fix: a plain last-write-wins replacement (the pre-fix
    // behavior) would drop hash/decision here, since this event carries
    // neither.
    multi.incarnations[0].push(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', status: 'connected' }],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.status === 'connected'));
    expect(h.worker.mcpServers).toEqual([
      { name: 'A', scope: 'project', hash: 'hash-v1', decision: 'pending', status: 'connected' },
    ]);

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    multi.incarnations[0].simulateExit(0);
    await dp;

    // A brand-new incarnation's OWN form (a) -- a different hash/decision,
    // no status yet. Neither the old hash-v1/pending pair NOR the previous
    // incarnation's 'connected' status may survive into it.
    await h.service.activate(h.sessionId, h.workerId);
    multi.incarnations[1].push(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-v2', decision: 'allowed' }],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.hash === 'hash-v2'));

    // Exactly one row, at the NEW hash, no leftover status -- the old
    // incarnation's reading must not survive alongside or instead of it.
    expect(h.worker.mcpServers).toEqual([{ name: 'A', scope: 'project', hash: 'hash-v2', decision: 'allowed' }]);
  });
});

describe('EmbeddedAgentWorkerService — handleExit clears stale status but keeps the decision record (CHANGES-REQUESTED Item 2)', () => {
  it('a clean exit strips `status` from every mcpServers row while keeping name/scope/hash/decision', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    // Form (a): every entry is scope:'project' -- real production discovery
    // never mixes in a reserved entry here (main.ts's own emission is
    // project-only); a mixed shape would be misdetected as NOT form (a) by
    // `isFormA`'s own check and exercise the fallback branch instead.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    // A later form (c)-shaped event -- A actually connected, status only.
    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [
          { name: 'A', scope: 'project', status: 'connected' },
          { name: 'agent-console', scope: 'reserved', status: 'connected' },
        ],
      })}\n`,
    );
    await waitFor(() => (h.worker.mcpServers ?? []).some((entry) => entry.status === 'connected'));
    const beforeExit = h.worker.mcpServers;
    expect(beforeExit).toEqual([
      { name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed', status: 'connected' },
      { name: 'agent-console', scope: 'reserved', status: 'connected' },
    ]);

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    // `status` is gone -- the dead incarnation can no longer claim to be
    // 'connected' -- but the durable decision record survives intact.
    //
    // Polarity confirmed: temporarily removing `handleExit`'s
    // `worker.mcpServers = worker.mcpServers.map(({ status: _status,
    // ...rest }) => rest);` line made this assertion fail with the stale
    // `status: 'connected'` fields still present on both rows. Restored
    // after confirming the failure.
    expect(h.worker.mcpServers).toEqual([
      { name: 'A', scope: 'project', hash: 'hash-a', decision: 'allowed' },
      { name: 'agent-console', scope: 'reserved' },
    ]);
    // A fresh array reference, not an in-place mutation of the pre-exit one
    // -- load-bearing for any reader (e.g. the project-mcp-permission
    // smoke's `activate()` helper) that detects a change via reference
    // inequality rather than re-reading content.
    expect(h.worker.mcpServers).not.toBe(beforeExit);
  });
});

describe('EmbeddedAgentWorkerService — activation-failure rollback clears mcpServers (Q14)', () => {
  it('clears a discovered mcpServers reading when a LATER activation step fails', async () => {
    // A discovered event landing on an EARLIER incarnation (or a stale
    // in-memory reading from before this activation attempt) must not
    // survive a failed re-activation. Force the final persist call inside
    // runActivation's happy path to fail -- the same shape a concurrently-
    // handled `mcp-servers-discovered` event landing just before that
    // rejection would produce.
    const h = setup({ definition: SDK_DEFINITION });
    h.worker.mcpServers = [{ name: 'stale', scope: 'project', hash: 'stale-hash', decision: 'pending' }];
    h.persistSession.mockImplementationOnce(async () => {
      throw new Error('persist boom');
    });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('persist boom');

    expect(h.worker.mcpServers).toBeUndefined();
  });

  it("also clears the runtime's own discovery snapshot: a straggler discovered event on the failed incarnation cannot resurrect stale project rows", async () => {
    // `Runtime.projectDiscovery` has no public surface (see its own doc
    // comment: "kept OFF the worker object") -- the only way to pin this
    // specific defensive line is to reach into the service's private
    // `runtimes` map, exactly at the point `persistSession` throws (the
    // same synchronous point the catch block runs from), mirroring this
    // describe block's existing pattern of injecting stale state directly
    // (the sibling test above sets `h.worker.mcpServers` before `activate()`
    // for the SAME reason -- `Runtime` doesn't exist yet before `activate()`
    // is called, so the injection has to happen from inside the mocked
    // `persistSession` instead).
    const h = setup({ definition: SDK_DEFINITION });
    let capturedRuntime: { projectDiscovery: unknown } | undefined;
    h.persistSession.mockImplementationOnce(async () => {
      const runtimes = getRuntimesForTest(h.service);
      capturedRuntime = runtimes.get(h.workerId);
      // Simulate a `mcp-servers-discovered` event having landed on THIS
      // incarnation just before the failure -- the exact race this
      // describe block's own comment (and the (e2) handler's doc comment)
      // describes.
      if (capturedRuntime) {
        capturedRuntime.projectDiscovery = new Map([['stale', { hash: 'stale-hash', decision: 'pending' as const }]]);
      }
      throw new Error('persist boom');
    });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('persist boom');

    expect(capturedRuntime).toBeDefined();
    expect(capturedRuntime?.projectDiscovery).toBeNull();
  });
});

/**
 * Issue #1798: `readStdout`'s per-line try/catch around
 * `await this.handleLoopLine(...)` must contain a rejecting handler to that
 * ONE line -- the reader itself (and therefore the incarnation) must survive
 * it -- and the stream-end log level must distinguish "the process already
 * exited" from "the reader died while the incarnation still looks alive".
 */
describe('readStdout per-line containment (#1798)', () => {
  const HANDLER_FAILED_WARN = 'Embedded-agent event handler failed; line skipped, reader continues';

  function warnCallsFor(warnSpy: Mock<typeof rootLogger.warn>, message: string): Record<string, unknown>[] {
    return warnSpy.mock.calls
      .filter((call) => call[1] === message)
      .map((call) => call[0] as Record<string, unknown>);
  }

  it('AC 1/2/5 (core pin, site a, L2360 sdk-session-id): a rejecting handler on line N does not end the reader -- line N+1 is still processed, exactly one WARN is logged naming the failed event type, and neither the parse-failure strike counter nor a kill signal is touched', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.persistSession.mockImplementationOnce(async () => {
        throw new Error('persist boom');
      });

      // Line N: the handler's own `persistSession` call rejects. Pushed
      // ALONE first -- line N+1 must not be pushed yet, because
      // `handleLoopLine`'s `sdk-session-id` handler resets
      // `runtime.consecutiveParseFailures = 0` on every SUCCESSFULLY parsed
      // line (production code, unrelated to this fix). If N+1 had already
      // been processed by the time the strike-counter assertion below runs,
      // that reset would make the assertion pass regardless of whether the
      // per-line catch mistakenly routed N's failure through
      // `handleParseFailure` first -- see the M4 note below.
      h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"S1"}\n');

      // Wait for the WARN itself, not for N+1's effect -- this is the
      // earliest point at which N's per-line catch has definitely run and
      // N+1 has definitely NOT.
      await waitFor(() => warnCallsFor(warnSpy, HANDLER_FAILED_WARN).length > 0);

      // Item 2, asserted AT THIS POINT (before N+1 is even pushed): this is
      // a runtime fault in one event's side effect, not protocol corruption
      // -- the strike counter and the kill path both belong to
      // `handleParseFailure`, which this catch must never call.
      //
      // M4 measured (Architect review, workflow.md "A check's existence is
      // not its detection power"): temporarily adding
      // `this.handleParseFailure(runtime, subprocess);` inside the per-line
      // catch's `catch (err) { ... }` block (production code, reverted
      // after confirming) reproduces the exact bug this assertion exists to
      // catch. Asserted at the OLD position (after N+1's `waitFor`), the
      // assertion passed anyway -- N+1's own successful parse resets the
      // counter to 0 before the read, hiding M4 entirely (0/1 mutations
      // caught at that position). Asserted HERE, at the position below,
      // the same M4 mutation makes this assertion fail as expected
      // (`consecutiveParseFailures` is `1`, not `0`) -- confirmed by
      // running the mutation, not inferred.
      const runtimes = getRuntimesForTest(h.service);
      expect(runtimes.get(h.workerId)?.consecutiveParseFailures).toBe(0);
      expect(h.fake.killSignals).toEqual([]);

      // Line N+1: pushed only now -- proves the reader itself never stalled
      // on N's rejection.
      h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"S2"}\n');

      await waitFor(() => h.worker.sdkSessionId === 'S2');
      expect(h.worker.sdkSessionId).toBe('S2');

      const matching = warnCallsFor(warnSpy, HANDLER_FAILED_WARN);
      expect(matching).toHaveLength(1);
      expect(matching[0].type).toBe('sdk-session-id');
      expect(matching[0].sessionId).toBe(h.sessionId);
      expect(matching[0].workerId).toBe(h.workerId);
      expect(matching[0].err).toBeInstanceOf(Error);

      // Polarity measured (workflow.md "Every pin's reach is measured, not
      // predicted"): commenting out just the per-line try/catch in
      // `readStdout` (leaving `await this.handleLoopLine(...)` bare, inside
      // the existing OUTER try) makes this test's first `waitFor` (the WARN
      // itself) time out. The rejection propagates out of the `for` loop
      // and the `while` loop's own try, is caught by the OUTER
      // (stream-level) catch, and the reader returns -- no
      // `HANDLER_FAILED_WARN` is ever logged, and line N+1 (`S2`) is never
      // read at all. Reverted after confirming the failure.
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC 6(b), site b, L2512 (mcp-servers-discovered persist): a rejecting persistSession call inside the mcp-servers-discovered handler does not end the reader', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.persistSession.mockImplementationOnce(async () => {
        throw new Error('persist boom');
      });

      h.fake.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }],
        })}\n`,
      );
      h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"S2"}\n');

      await waitFor(() => h.worker.sdkSessionId === 'S2');
      expect(h.worker.sdkSessionId).toBe('S2');
      // The discovered event's own effect on `worker.mcpServers` still
      // landed -- the rejection is on the trailing `persistSession` call,
      // after the assignment, not on the handler as a whole.
      expect(h.worker.mcpServers).toEqual([{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }]);

      const matching = warnCallsFor(warnSpy, HANDLER_FAILED_WARN);
      expect(matching).toHaveLength(1);
      expect(matching[0].type).toBe('mcp-servers-discovered');

      // Polarity measured: with the SAME per-line try/catch removed as in
      // the core pin above, this test's first `waitFor` also times out --
      // this site is reached by the same mechanism, not merely assumed by
      // similarity to the core pin.
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC 6(e), site e, L2293->2042 (maybeDeliverInitialPrompt persist): a rejecting persistSession call after a delivered initial prompt does not end the reader', async () => {
    const h = setup({
      deliverInitialPromptOnActivation: true,
      initialPrompt: 'do the thing',
    });
    await h.service.activate(h.sessionId, h.workerId);

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.persistSession.mockImplementationOnce(async () => {
        throw new Error('persist boom');
      });

      h.fake.pushStdout('{"v":1,"type":"ready"}\n');
      // Confirm `maybeDeliverInitialPrompt` actually ran (the prompt was
      // forwarded to stdin) before asserting on the rejection it then hits.
      await waitFor(() => h.fake.stdinWrites.some((w) => JSON.parse(w).text === 'do the thing'));

      h.fake.pushStdout('{"v":1,"type":"sdk-session-id","sdkSessionId":"S2"}\n');
      await waitFor(() => h.worker.sdkSessionId === 'S2');
      expect(h.worker.sdkSessionId).toBe('S2');

      const matching = warnCallsFor(warnSpy, HANDLER_FAILED_WARN);
      expect(matching).toHaveLength(1);
      expect(matching[0].type).toBe('ready');

      // Polarity measured: with the SAME per-line try/catch removed as in
      // the core pin above, this test's second `waitFor` (the `S2` line)
      // also times out -- confirmed by running the mutation, not inferred.
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC 4/6(c), site c, L2758 (handleResumeFailed persist, refused): a rejecting persistSession call still lets the incarnation-replacement recovery run, because that recovery is gated on ordering, not on persistence', async () => {
    const WARN_MESSAGE = 'Failed to persist cleared SDK session id; proceeding with incarnation replacement';
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      sdkSessionId: 'sess-prev',
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    // The fake child only exits when told to; deactivate escalates to a
    // signal, so that is where it exits (mirrors the sibling `refused` test
    // in the `sdk-resume-failed handling` describe block above).
    h.fake.setOnKill(() => h.fake.simulateExit(137));
    const spawnsBefore = h.fake.captured.length;

    h.persistSession.mockImplementationOnce(async () => {
      throw new Error('persist boom');
    });

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.fake.pushStdout(
        '{"v":1,"type":"sdk-resume-failed","requestedSdkSessionId":"sess-prev","reason":"refused"}\n',
      );

      // The recovery (deactivate -> activate) still runs, observable as a
      // new spawn -- this is the property item 1's per-line catch ALONE
      // would not guarantee: it keeps the reader alive, but a reject inside
      // `handleResumeFailed` with no local catch would still unwind past the
      // detached `replaceIncarnationAfterRefusedResume(...)` call below the
      // `await persistSession(...)` line, and no recovery would ever start.
      await waitFor(() => h.fake.captured.length > spawnsBefore, 3000);
      expect(h.fake.captured.length).toBe(spawnsBefore + 1);
      // Cleared synchronously, strictly BEFORE the failed persist call --
      // the persist rejecting does not undo it.
      expect(h.worker.sdkSessionId).toBeNull();
      // The replacement must not carry the id that just failed.
      const reinit = JSON.parse(h.fake.stdinWrites[h.fake.stdinWrites.length - 1]);
      expect('resume' in reinit).toBe(false);

      const matching = warnCallsFor(warnSpy, WARN_MESSAGE);
      expect(matching).toHaveLength(1);
      expect(matching[0].sessionId).toBe(h.sessionId);
      expect(matching[0].workerId).toBe(h.workerId);
      expect(matching[0].requestedSdkSessionId).toBe('sess-prev');
      expect(matching[0].err).toBeInstanceOf(Error);

      // Polarity measured: temporarily removing ONLY the local try/catch
      // around `handleResumeFailed`'s `persistSession` call (restoring the
      // bare `await this.deps.persistSession(session)`, item 1's per-line
      // catch left untouched) makes the `waitFor` above time out --
      // `h.fake.captured.length` never exceeds `spawnsBefore` within the
      // window, because the rejection unwinds past
      // `replaceIncarnationAfterRefusedResume(...)` before it is ever
      // called. Item 1 alone keeps the READER alive (no other line's
      // processing is affected) but does not run this recovery -- exactly
      // the "same brick, one more log line" this local catch exists to
      // prevent. Reverted after confirming the failure.
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC 3/7(i): the stdout stream erroring while the incarnation is still alive (exitObserved never set) logs WARN with the alive-specific message, not DEBUG', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    const warnSpy = spyOn(rootLogger, 'warn');
    const debugSpy = spyOn(rootLogger, 'debug');
    try {
      h.fake.errorStdout(new Error('stream boom while alive'));

      await waitFor(() =>
        warnSpy.mock.calls.some(
          (call) => call[1] === 'Embedded-agent stdout stream ended while the incarnation is still alive',
        ),
      );
      expect(debugSpy.mock.calls.some((call) => call[1] === 'Embedded-agent stdout stream ended')).toBe(false);

      // AC item 7(i): the error happens strictly BEFORE `simulateExit` is
      // ever called -- `runtime.exitObserved` is still `false`. Calling
      // `simulateExit` afterward only settles `exited`/stderr for test
      // hygiene; `errorStdout`'s own `closed` guard makes the resulting
      // `ctrl.close()` on the already-errored stdout stream a safe no-op.
      h.fake.simulateExit(0);

      // Polarity measured: temporarily removing the `runtime.exitObserved`
      // check in `readStdout`'s outer catch (restoring the single
      // unconditional `logger.debug(...)`) makes this test fail -- the WARN
      // assertion above never becomes true and the `waitFor` times out.
      // Reverted after confirming the failure.
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });

  it('AC 3/7(ii): the stdout stream erroring AFTER the exit observer already ran (exitObserved set) logs only the ordinary DEBUG close message, never the alive-specific WARN', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    const runtimes = getRuntimesForTest(h.service);

    const warnSpy = spyOn(rootLogger, 'warn');
    const debugSpy = spyOn(rootLogger, 'debug');
    try {
      // Resolves `exited` WITHOUT closing either stream, so the exit
      // observer's `.then` callback can flip `exitObserved` while
      // `readStdout`'s reader is still parked in an in-flight `read()`.
      h.fake.resolveExitCode(0);
      await waitFor(() => runtimes.get(h.workerId)?.exitObserved === true);

      // Only NOW does the stdout stream actually error.
      h.fake.errorStdout(new Error('stream boom after exit'));

      await waitFor(() => debugSpy.mock.calls.some((call) => call[1] === 'Embedded-agent stdout stream ended'));
      expect(
        warnSpy.mock.calls.some(
          (call) => call[1] === 'Embedded-agent stdout stream ended while the incarnation is still alive',
        ),
      ).toBe(false);

      // Polarity measured: with the SAME `runtime.exitObserved` check
      // removed as above, this test still passes (a single unconditional
      // DEBUG is exactly what it asserts) -- it is the sibling (i) test
      // above that carries this fix's polarity; this test instead pins
      // that the fix does not turn an ordinary post-exit stream error into
      // a spurious WARN.
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });
});

/**
 * The service mutates several public worker fields (mcp server discovery
 * status, `activated`/subprocess presence) and persists them to disk, but
 * never told any connected app client -- there was no dep for it to call.
 * `onSessionUpdated` closes that gap at the three sites that already
 * persist a public-field change (discovered-event rebuild, worker exit,
 * activation success) plus the activation-failure rollback catch, which
 * corrects a durable `pid` a discovered event may have already written
 * before a later step failed.
 */
describe('onSessionUpdated broadcast (worker-service session-updated broadcast gap)', () => {
  it('(a) a form (a) discovered event rebuild persists, then broadcasts exactly once with the rebuilt mcpServers', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();
    h.onSessionUpdated.mockClear();

    const order: string[] = [];
    h.persistSession.mockImplementation(async () => {
      order.push('persist');
    });
    h.onSessionUpdated.mockImplementation(() => {
      order.push('onSessionUpdated');
    });

    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }],
      })}\n`,
    );
    await waitFor(() => h.onSessionUpdated.mock.calls.length > 0);

    expect(h.onSessionUpdated).toHaveBeenCalledTimes(1);
    const [broadcastSession] = h.onSessionUpdated.mock.calls[0] as [InternalSession];
    expect(broadcastSession).toBe(h.session);
    expect(h.worker.mcpServers).toEqual([{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }]);
    // persist-before-broadcast, not merely both-called.
    expect(order).toEqual(['persist', 'onSessionUpdated']);

    // Mutation measured: commenting out the discovered-event handler's
    // `this.deps.onSessionUpdated(session);` call (immediately after its
    // `persistSession` await) makes `toHaveBeenCalledTimes(1)` above fail
    // with 0 observed calls. Confirmed by running the mutation and
    // reverting it afterward.
  });

  it('(b) a worker exit persists, then broadcasts exactly once with subprocess cleared and no `status` left on any mcpServers row', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(
      `${JSON.stringify({
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending', status: 'connected' }],
      })}\n`,
    );
    await waitFor(() => h.worker.mcpServers !== undefined);

    h.persistSession.mockClear();
    h.onSessionUpdated.mockClear();
    const order: string[] = [];
    h.persistSession.mockImplementation(async () => {
      order.push('persist');
    });
    h.onSessionUpdated.mockImplementation(() => {
      order.push('onSessionUpdated');
    });

    h.fake.simulateExit(1);
    await waitFor(() => h.onSessionUpdated.mock.calls.length > 0);

    expect(h.onSessionUpdated).toHaveBeenCalledTimes(1);
    const [broadcastSession] = h.onSessionUpdated.mock.calls[0] as [InternalSession];
    expect(broadcastSession).toBe(h.session);
    expect(h.worker.subprocess).toBeNull();
    expect((h.worker.mcpServers ?? []).every((row) => !('status' in row))).toBe(true);
    expect(order).toEqual(['persist', 'onSessionUpdated']);

    // Mutation measured: commenting out `handleExit`'s
    // `this.deps.onSessionUpdated(session);` call (immediately after its
    // `persistSession` await) makes `toHaveBeenCalledTimes(1)` above fail
    // with 0 observed calls. Confirmed by running the mutation and
    // reverting it afterward.
  });

  it('(c) a successful activate() persists, then broadcasts exactly once with the subprocess already set', async () => {
    const h = setup({ definition: SDK_DEFINITION });

    const order: string[] = [];
    h.persistSession.mockImplementation(async () => {
      order.push('persist');
    });
    h.onSessionUpdated.mockImplementation(() => {
      order.push('onSessionUpdated');
    });

    await h.service.activate(h.sessionId, h.workerId);

    expect(h.onSessionUpdated).toHaveBeenCalledTimes(1);
    const [broadcastSession] = h.onSessionUpdated.mock.calls[0] as [InternalSession];
    expect(broadcastSession).toBe(h.session);
    expect(h.worker.subprocess).not.toBeNull();
    expect(order).toEqual(['persist', 'onSessionUpdated']);

    // Mutation measured: commenting out `activate()`'s happy-path
    // `this.deps.onSessionUpdated(session);` call (immediately after its
    // `persistSession` await, before the "activated" info log) makes
    // `toHaveBeenCalledTimes(1)` above fail with 0 observed calls.
    // Confirmed by running the mutation and reverting it afterward.
  });

  it('(d) a transient permission-repository read failure never persists or broadcasts for the skipped discovered event', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();
    h.onSessionUpdated.mockClear();

    h.listByScope.mockImplementationOnce(async () => {
      throw new Error('transient db read boom');
    });

    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      h.fake.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'A', scope: 'project', hash: 'hash-a', decision: 'pending' }],
        })}\n`,
      );
      await waitFor(() =>
        warnSpy.mock.calls.some(
          (call) =>
            call[1] ===
            'Failed to load MCP server permission records; skipping this discovered event (worker.mcpServers unchanged, next event retries)',
        ),
      );
      // The skipped event's own handler returns before reaching either
      // `persistSession` or `onSessionUpdated` -- give a wrongly-reached
      // broadcast a chance to land before asserting its absence.
      await new Promise((r) => setTimeout(r, 20));

      expect(h.persistSession).not.toHaveBeenCalled();
      expect(h.onSessionUpdated).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('(e) a session deleted during the exit gap (handleExit re-resolves getSession, which can now return undefined): no persist, no broadcast', async () => {
    const h = setup({ definition: SDK_DEFINITION });
    await h.service.activate(h.sessionId, h.workerId);
    h.persistSession.mockClear();
    h.onSessionUpdated.mockClear();

    h.deps.getSession = () => undefined;

    h.fake.simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);
    // handleExit's own persist/broadcast is gated on getSession's result --
    // give a wrongly-reached call a chance to land before asserting absence.
    await new Promise((r) => setTimeout(r, 20));

    expect(h.persistSession).not.toHaveBeenCalled();
    expect(h.onSessionUpdated).not.toHaveBeenCalled();
  });
});

describe('activation-failure rollback persists and broadcasts the reverted worker state', () => {
  it('(f-i) a later activation step failing after the subprocess is set re-persists with the subprocess cleared, then broadcasts exactly once', async () => {
    const h = setup({ definition: SDK_DEFINITION });

    const order: string[] = [];
    let persistCalls = 0;
    h.persistSession.mockImplementation(async () => {
      persistCalls += 1;
      order.push(`persist-${persistCalls}`);
      if (persistCalls === 1) {
        throw new Error('persist boom');
      }
    });
    h.onSessionUpdated.mockImplementation(() => {
      order.push('onSessionUpdated');
    });

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toThrow('persist boom');

    // (i) the original activation error propagated -- asserted above.

    // (ii) persistSession is called twice: the happy-path call that
    // rejects, then the rollback's re-persist, by which point
    // worker.subprocess has already been reset to null.
    expect(persistCalls).toBe(2);
    expect(h.worker.subprocess).toBeNull();

    // (iii) onSessionUpdated is called exactly once, strictly after the
    // rollback re-persist.
    expect(h.onSessionUpdated).toHaveBeenCalledTimes(1);
    expect(h.onSessionUpdated).toHaveBeenCalledWith(h.session);
    expect(order).toEqual(['persist-1', 'persist-2', 'onSessionUpdated']);

    // (iv) the pre-existing rollback clear is unaffected by this change.
    expect(h.worker.mcpServers).toBeUndefined();

    // Mutation measured: commenting out the rollback catch block's
    // `this.deps.onSessionUpdated(sessionForRollback);` call makes the
    // `toHaveBeenCalledTimes(1)` assertion above fail with 0 observed
    // calls. Confirmed by running the mutation and reverting it afterward.
  });

  it('(f-ii) the rollback re-persist itself failing still propagates the ORIGINAL activation error (not the rollback persist error), logs a WARN, and still broadcasts', async () => {
    const h = setup({ definition: SDK_DEFINITION });

    let persistCalls = 0;
    h.persistSession.mockImplementation(async () => {
      persistCalls += 1;
      throw new Error(persistCalls === 1 ? 'persist boom' : 'rollback persist boom');
    });

    const warnSpy = spyOn(rootLogger, 'warn');
    let caught: unknown;
    try {
      await h.service.activate(h.sessionId, h.workerId);
    } catch (err) {
      caught = err;
    }

    try {
      // Exact-message check, not substring: 'rollback persist boom' also
      // contains the substring 'persist boom', so a substring-based
      // assertion here would not distinguish the two failure modes.
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('persist boom');
      expect(persistCalls).toBe(2);
      expect(
        warnSpy.mock.calls.some(
          (call) =>
            call[1] ===
            'Failed to persist embedded-agent activation rollback; broadcasting the in-memory state anyway',
        ),
      ).toBe(true);
      expect(h.onSessionUpdated).toHaveBeenCalledTimes(1);
      expect(h.onSessionUpdated).toHaveBeenCalledWith(h.session);
    } finally {
      warnSpy.mockRestore();
    }

    // Mutation measured: removing the rollback block's local try/catch
    // around `await this.deps.persistSession(sessionForRollback)` (letting
    // the rollback persist's own rejection propagate directly instead of
    // being caught and WARN-logged) makes the message assertion above fail
    // -- the caught error becomes 'rollback persist boom' instead of the
    // original 'persist boom'. Confirmed by running the mutation and
    // reverting it afterward.
  });
});

describe('EmbeddedAgentWorkerService.deactivate output durability', () => {
  it('flushes the output buffer after the exit observer has appended its exited row (mocked manager: ordering)', async () => {
    const h = setup({ shutdownGraceMs: 50, sigtermTimeoutMs: 50 });
    await h.service.activate(h.sessionId, h.workerId);
    h.forceFlush.mockClear();

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    expect(h.forceFlush).toHaveBeenCalledTimes(1);
    expect(h.forceFlush).toHaveBeenCalledWith(h.sessionId, h.workerId);
    const exitedAt = h.bufferOutput.mock.calls.findIndex((c) => (c[2] as string).includes('"type":"exited"'));
    expect(exitedAt).toBeGreaterThanOrEqual(0);
    // bun:test records invocation order per mock; the flush must come after the exited append.
    expect(h.forceFlush.mock.invocationCallOrder[0]).toBeGreaterThan(h.bufferOutput.mock.invocationCallOrder[exitedAt]);
  });

  // Real WorkerOutputFileManager on disk with a flush interval that never fires
  // inside the test, so everything the first life wrote is still pending at the
  // restart. Reach measured by mutation: reverting the `forceFlush` in
  // `deactivate` fails the ordering case and the on-disk case (2 failures);
  // reverting the pending check in `hasEverBeenActivated` fails only its own
  // pin in worker-output-file.test.ts (the flush keeps the rows on disk, so
  // the epoch case here still holds); reverting both also fails the epoch case.
  const realManager = () => new WorkerOutputFileManager({ flushInterval: 600_000 });
  const liveFile = (h: ReturnType<typeof setup>) =>
    h.deps.getPathResolver(h.session).getOutputFilePath(h.sessionId, h.workerId);

  it('REAL MANAGER: the exited row is on disk (not merely buffered) when deactivate returns', async () => {
    const wofm = realManager();
    const h = setup({ realWorkerOutputFileManager: wofm, shutdownGraceMs: 50, sigtermTimeoutMs: 50 });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await waitFor(() => (wofm as unknown as { pendingFlushes: Map<string, { buffer: string }> }).pendingFlushes.size > 0);

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;

    const onDisk = await readFile(liveFile(h), 'utf-8');
    expect(onDisk).toContain('"type":"exited"');
  });

  it('REAL MANAGER: an activate right after a short first life keeps the epoch and the exited row readable', async () => {
    const wofm = realManager();
    const h = setup({ realWorkerOutputFileManager: wofm, shutdownGraceMs: 50, sigtermTimeoutMs: 50 });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout('{"v":1,"type":"ready"}\n');
    await waitFor(() => (wofm as unknown as { pendingFlushes: Map<string, { buffer: string }> }).pendingFlushes.size > 0);
    const epochBefore = h.worker.epoch;

    const dp = h.service.deactivate(h.sessionId, h.workerId);
    h.fake.simulateExit(0);
    await dp;
    await h.service.activate(h.sessionId, h.workerId);

    expect(h.worker.epoch).toBe(epochBefore);
    const hist = await wofm.readHistoryWithOffset(h.sessionId, h.workerId, h.deps.getPathResolver(h.session));
    expect(hist.data).toContain('"type":"exited"');
  });
});

describe('EmbeddedAgentWorkerService window-declaration drift feed', () => {
  const COMPACTED_WITH_LIMIT =
    '{"v":1,"type":"context-compacted","source":"auto","providerStatedWindowTokens":131072}';
  const COMPACTED_WITHOUT_LIMIT = '{"v":1,"type":"context-compacted","source":"auto"}';
  const USAGE_CLAMPED =
    '{"v":1,"type":"context-usage","promptTokens":200000,"estimated":false,"appearsClamped":true}';
  const USAGE_PLAIN = '{"v":1,"type":"context-usage","promptTokens":1000,"estimated":false}';
  const READY = '{"v":1,"type":"ready"}';

  /** Push a trailing marker line and wait for it, so earlier lines are known to have been handled. */
  async function flushThroughReady(h: ReturnType<typeof setup>): Promise<void> {
    h.fake.pushStdout(`${READY}\n`);
    await waitFor(() => appendedLines(h.bufferOutput).includes(READY));
  }

  it('feeds a provider-stated limit from context-compacted, keyed by the worker\'s definition id', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(`${COMPACTED_WITH_LIMIT}\n`);
    await flushThroughReady(h);

    expect(h.recordWindowObservation).toHaveBeenCalledTimes(1);
    expect(h.recordWindowObservation).toHaveBeenCalledWith(h.worker.embeddedAgentId, {
      kind: 'providerStated',
      tokens: 131072,
    });
  });

  it('feeds an apparent clamp from context-usage', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(`${USAGE_CLAMPED}\n`);
    await flushThroughReady(h);

    expect(h.recordWindowObservation).toHaveBeenCalledTimes(1);
    expect(h.recordWindowObservation).toHaveBeenCalledWith(h.worker.embeddedAgentId, { kind: 'apparentClamp' });
  });

  it('feeds nothing for readings that carry no drift evidence (no stated limit, no clamp flag)', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(`${COMPACTED_WITHOUT_LIMIT}\n`);
    h.fake.pushStdout(`${USAGE_PLAIN}\n`);
    await flushThroughReady(h);

    expect(h.recordWindowObservation).not.toHaveBeenCalled();
  });

  it('negative control: a worker with a model override does NOT feed the definition\'s register', async () => {
    const h = setup();
    h.worker.model = 'override-model';
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(`${COMPACTED_WITH_LIMIT}\n`);
    h.fake.pushStdout(`${USAGE_CLAMPED}\n`);
    await flushThroughReady(h);

    expect(h.recordWindowObservation).not.toHaveBeenCalled();
  });
});

describe('Claude Code version log line', () => {
  const MESSAGE = 'Embedded-agent Claude Code version';
  const LINE = 'Claude Code version: declared=2.1.238 found=2.1.358';

  let infoSpy: Mock<typeof rootLogger.info>;
  let debugSpy: Mock<typeof rootLogger.debug>;
  beforeEach(() => {
    infoSpy = spyOn(rootLogger, 'info');
    debugSpy = spyOn(rootLogger, 'debug');
  });
  afterEach(() => {
    infoSpy.mockRestore();
    debugSpy.mockRestore();
  });

  const logged = () => infoSpy.mock.calls.filter((call) => call[1] === MESSAGE).map((call) => call[0]);
  const forwarded = () =>
    debugSpy.mock.calls
      .filter((call) => (call[1] as unknown) === 'Embedded-agent stderr')
      .map((call) => {
        const fields: unknown = call[0];
        if (typeof fields !== 'object' || fields === null || !('stderr' in fields) || typeof fields.stderr !== 'string') {
          throw new Error('stderr debug log without a string stderr field');
        }
        return fields.stderr;
      });

  /** Pushes each chunk as its own read and returns once all have been forwarded. */
  async function feed(h: ReturnType<typeof setup>, ...chunks: string[]): Promise<void> {
    const before = forwarded().length;
    for (const chunk of chunks) h.fake.pushStderr(chunk);
    await waitFor(() => forwarded().length === before + chunks.length);
  }

  async function activated(): Promise<ReturnType<typeof setup>> {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    return h;
  }

  it('reports the two versions at info, without the raw line, and still forwards the chunk at debug', async () => {
    const h = await activated();

    await feed(h, `${LINE}\n`);

    expect(logged()).toStrictEqual([
      { sessionId: h.sessionId, workerId: h.workerId, declared: '2.1.238', found: '2.1.358' },
    ]);
    expect(forwarded()).toEqual([`${LINE}\n`]);
  });

  it('finds the line among other lines of one chunk', async () => {
    const h = await activated();

    await feed(h, `warming up\n${LINE}\nready\n`);

    expect(logged()).toHaveLength(1);
  });

  it('finds a line split across two chunks', async () => {
    const h = await activated();

    await feed(h, LINE.slice(0, 20), `${LINE.slice(20)}\n`);

    expect(logged()).toHaveLength(1);
  });

  it.each([
    ['in one chunk', [`${LINE}\n${LINE}\n`]],
    ['in two chunks', [`${LINE}\n`, `${LINE}\n`]],
  ])('reports it once when written twice %s', async (_case, chunks) => {
    const h = await activated();

    await feed(h, ...chunks);

    expect(logged()).toHaveLength(1);
  });

  it.each([
    ['text before it', [`note: ${LINE}\n`]],
    ['a longer line containing it', [`${LINE} and more\n`]],
    ['a version with letters', ['Claude Code version: declared=2.1.238 found=2.1.x\n']],
    ['no newline yet', [LINE]],
    ['the end of an over-long line', ['x'.repeat(200), `${LINE}\n`]],
  ])('leaves %s at debug only', async (_case, chunks) => {
    const h = await activated();

    await feed(h, ...chunks);

    expect(logged()).toEqual([]);
    expect(forwarded()).toEqual(chunks);
  });

  it('reports it again for the next activation', async () => {
    const multi = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: multi.fn });

    await h.service.activate(h.sessionId, h.workerId);
    multi.children[0].pushStderr(`${LINE}\n`);
    multi.children[0].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    await h.service.activate(h.sessionId, h.workerId);
    multi.children[1].pushStderr(`${LINE}\n`);
    multi.children[1].simulateExit(1);
    await waitFor(() => h.worker.subprocess === null);

    expect(logged()).toHaveLength(2);
  });
});

describe('credential-source log line', () => {
  const MESSAGE = 'Embedded-agent credential source';
  const REPORTED = {
    v: 1,
    type: 'credential-source',
    apiKeySource: 'ANTHROPIC_API_KEY',
    claudeCodeVersion: '2.1.238',
    accountInfo: 'ok',
    apiProvider: 'firstParty',
    organization: 'Example Org',
    subscriptionType: 'team',
    tokenSource: 'none',
  };
  const LINE = `${JSON.stringify(REPORTED)}\n`;
  const ACTIVE = '{"v":1,"type":"state","state":"active"}\n';

  let spies: Array<Mock<typeof rootLogger.info>> = [];
  let infoSpy: Mock<typeof rootLogger.info>;
  let warnSpy: Mock<typeof rootLogger.warn>;
  beforeEach(() => {
    infoSpy = spyOn(rootLogger, 'info');
    warnSpy = spyOn(rootLogger, 'warn');
    spies = [infoSpy, warnSpy, spyOn(rootLogger, 'error'), spyOn(rootLogger, 'debug')];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  function fieldsOf(spy: Mock<typeof rootLogger.info>, message: string): unknown[] {
    return spy.mock.calls.filter((call) => call[1] === message).map((call) => call[0]);
  }

  // Mutation measured: appending the line before handling it fails this test
  // ('logs the reported fields once ...') and the boundary test in
  // packages/integration. Removing the server-only route fails this test, the
  // 'ignores a second report ...' and 'counts a report that fails the strict
  // schema ...' tests below, and the boundary test.
  it('logs the reported fields once, and neither persists nor broadcasts the event', async () => {
    const h = setup({ definition: buildSdkDefinition() });
    await h.service.activate(h.sessionId, h.workerId);
    // claude-sdk knows nothing at activation.
    expect(fieldsOf(infoSpy, MESSAGE)).toHaveLength(0);

    h.fake.pushStdout(LINE);
    // A later line marks the point past which the first one has been handled.
    h.fake.pushStdout(ACTIVE);
    await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes('"state":"active"')));

    expect(fieldsOf(infoSpy, MESSAGE)).toStrictEqual([
      {
        sessionId: h.sessionId,
        workerId: h.workerId,
        engine: 'claude-sdk',
        osUser: USERNAME,
        sessionOwner: 'user-1',
        apiKeySource: 'ANTHROPIC_API_KEY',
        claudeCodeVersion: '2.1.238',
        accountInfo: 'ok',
        apiProvider: 'firstParty',
        organization: 'Example Org',
        subscriptionType: 'team',
        tokenSource: 'none',
      },
    ]);
    expect(appendedLines(h.bufferOutput).some((l) => l.includes('credential-source'))).toBe(false);
    expect(h.recorder.onData.mock.calls.some((c) => String(c[0]).includes('credential-source'))).toBe(false);
  });

  // Mutation measured: removing the server's once-flag fails 'ignores a second
  // report from the same subprocess with one warn, and logs again after a
  // restart'.
  it('ignores a second report from the same subprocess with one warn, and logs again after a restart', async () => {
    const spawn = makeFakeMultiActivationSpawn();
    const h = setup({ definition: buildSdkDefinition(), spawnAsUserFnOverride: spawn.fn });
    await h.service.activate(h.sessionId, h.workerId);

    spawn.incarnations[0]!.push(LINE);
    spawn.incarnations[0]!.push(LINE);
    spawn.incarnations[0]!.push(ACTIVE);
    await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes('"state":"active"')));

    expect(fieldsOf(infoSpy, MESSAGE)).toHaveLength(1);
    expect(fieldsOf(warnSpy, 'Embedded-agent reported its credential source twice; ignoring')).toHaveLength(1);

    const deactivation = h.service.deactivate(h.sessionId, h.workerId);
    spawn.incarnations[0]!.simulateExit(0);
    await deactivation;
    await h.service.activate(h.sessionId, h.workerId);
    spawn.incarnations[1]!.push(LINE);
    await waitFor(() => fieldsOf(infoSpy, MESSAGE).length === 2);
    expect(fieldsOf(warnSpy, 'Embedded-agent reported its credential source twice; ignoring')).toHaveLength(1);
  });

  it('counts a report that fails the strict schema as a malformed line and logs no credential line', async () => {
    const h = setup({ definition: buildSdkDefinition() });
    await h.service.activate(h.sessionId, h.workerId);

    h.fake.pushStdout(`${JSON.stringify({ ...REPORTED, email: 'email-marker' })}\n`);
    await waitFor(() =>
      warnSpy.mock.calls.some((c) => c[1] === 'Malformed NDJSON line from embedded-agent loop; skipping'),
    );

    expect(fieldsOf(infoSpy, MESSAGE)).toHaveLength(0);
    expect(JSON.stringify(spies.map((s) => s.mock.calls)).includes('email-marker')).toBe(false);
    expect(appendedLines(h.bufferOutput).some((l) => l.includes('credential-source'))).toBe(false);
  });

  // Mutation measured: logging the resolved key in place of the name fails
  // 'logs the apiKeyRef name at openai-api activation, never the resolved key';
  // dropping the `?? null` fails 'logs apiKeyRef as null when the definition
  // has none'.
  it('logs the apiKeyRef name at openai-api activation, never the resolved key', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);

    expect(fieldsOf(infoSpy, MESSAGE)).toStrictEqual([
      {
        sessionId: h.sessionId,
        workerId: h.workerId,
        engine: 'openai-api',
        osUser: USERNAME,
        sessionOwner: 'user-1',
        apiKeyRef: 'openai',
      },
    ]);
    // The key did reach the subprocess, so its absence from the logs is meaningful.
    expect(h.fake.stdinWrites[0]!.includes(API_KEY)).toBe(true);
    expect(JSON.stringify(spies.map((s) => s.mock.calls)).includes(API_KEY)).toBe(false);
  });

  it('logs apiKeyRef as null when the definition has none', async () => {
    const h = setup({
      definition: buildDefinition({ provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' } }),
    });
    await h.service.activate(h.sessionId, h.workerId);

    expect(fieldsOf(infoSpy, MESSAGE)).toHaveLength(1);
    expect(fieldsOf(infoSpy, MESSAGE)[0]).toMatchObject({ engine: 'openai-api', apiKeyRef: null });
  });
});

// All three tests here failed on unmodified main (9c309d2b): the exit handling
// stopped at the rejected save, and both replacements logged nothing at info.
describe('EmbeddedAgentWorkerService — saves refused because the session is pausing', () => {
  function refuseSaves(h: ReturnType<typeof setup>) {
    h.persistSession.mockImplementation(async () => {
      throw new SessionPausingError(h.sessionId);
    });
  }

  it('finishes the exit handling when the exit cannot be saved', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();
    refuseSaves(h);
    const errorSpy = spyOn(rootLogger, 'error');
    try {
      h.fake.simulateExit(1);
      await waitFor(() => h.recorder.onExit.mock.calls.length === 1);

      expect(h.recorder.onExit).toHaveBeenCalledWith(1, null, 'unexpected');
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  for (const [name, trigger, message] of [
    ['an engine fatal', FATAL_LINE, 'incarnation not replaced: the session is pausing'],
    ['a refused resume', `${JSON.stringify({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: 'sess-prev', reason: 'refused' })}\n`, 'worker not re-activated: the session is pausing'],
  ] as const) {
    it(`logs the replacement after ${name} below error level`, async () => {
      const fake = makeMultiChildFakeSpawn();
      const h = setup({
        definition: SDK_DEFINITION,
        everActivated: true,
        sdkSessionId: 'sess-prev',
        readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
        spawnAsUserFnOverride: fake.fn,
        shutdownGraceMs: 10,
        sigtermTimeoutMs: 10,
      });
      await h.service.activate(h.sessionId, h.workerId);
      fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));
      refuseSaves(h);
      const errorSpy = spyOn(rootLogger, 'error');
      const infoSpy = spyOn(rootLogger, 'info');
      try {
        fake.children[0].pushStdout(trigger);
        await waitFor(() => infoSpy.mock.calls.some((call) => String(call[1]).includes(message)), 3000);

        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });
  }
});

// All three tests here fail on f53ece98: the exit handling stopped at the
// rejected save, and both replacements logged no info line.
describe('EmbeddedAgentWorkerService — saves refused because the session is being deleted', () => {
  function refuseSaves(h: ReturnType<typeof setup>) {
    h.persistSession.mockImplementation(async () => {
      throw new SessionDeletingError(h.sessionId);
    });
  }

  it('finishes the exit handling when the exit cannot be saved', async () => {
    const h = setup();
    await h.service.activate(h.sessionId, h.workerId);
    h.recorder.onExit.mockClear();
    refuseSaves(h);
    const errorSpy = spyOn(rootLogger, 'error');
    try {
      h.fake.simulateExit(1);
      await waitFor(() => h.recorder.onExit.mock.calls.length === 1);

      expect(h.recorder.onExit).toHaveBeenCalledWith(1, null, 'unexpected');
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  for (const [name, trigger, message] of [
    ['an engine fatal', FATAL_LINE, 'incarnation not replaced: the session is being deleted'],
    ['a refused resume', `${JSON.stringify({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: 'sess-prev', reason: 'refused' })}\n`, 'worker not re-activated: the session is being deleted'],
  ] as const) {
    it(`logs the replacement after ${name} below error level`, async () => {
      const fake = makeMultiChildFakeSpawn();
      const h = setup({
        definition: SDK_DEFINITION,
        everActivated: true,
        sdkSessionId: 'sess-prev',
        readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
        spawnAsUserFnOverride: fake.fn,
        shutdownGraceMs: 10,
        sigtermTimeoutMs: 10,
      });
      await h.service.activate(h.sessionId, h.workerId);
      fake.children[0].setOnKill(() => fake.children[0].simulateExit(137));
      refuseSaves(h);
      const errorSpy = spyOn(rootLogger, 'error');
      const infoSpy = spyOn(rootLogger, 'info');
      try {
        fake.children[0].pushStdout(trigger);
        await waitFor(() => infoSpy.mock.calls.some((call) => String(call[1]).includes(message)), 3000);

        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });
  }
});

/**
 * A stop in the middle of a turn: the loop cancels the turn and reports `idle`
 * before it exits, while the subprocess is still set. A notification queued for
 * that turn must not be handed to it.
 *
 * Failed on unmodified main (66fdf1f1), all six:
 * - "pause: writes nothing to the process after the shutdown command"
 * - "pause: persists no user-message row for the queued notification"
 * - "pause: does not tell the parent a turn was interrupted"
 * - "restart: writes nothing to the process after the shutdown command"
 * - "restart: persists no user-message row for the queued notification"
 * - "restart: does not tell the parent a turn was interrupted"
 *
 * The negative control (a normal turn-end `idle` still flushes) is "q1" in the
 * sendSystemNotification block. Idle eviction has no case here: it commits only
 * with no turn active, and the queue is flushed by the `idle` that ends a turn.
 */
describe('EmbeddedAgentWorkerService — a queued notification and a mid-turn stop (#2472)', () => {
  const QUEUED: PtyNotificationParams = {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: {
      timerId: 'queued-at-stop',
      action: 'check the build',
      fireCount: '1',
      nextIntervalSeconds: '60',
      nextFireAt: '2026-01-01T00:01:00.000Z',
    },
    intent: 'inform',
  };

  // `deactivate` is what a pause calls for an embedded worker.
  const STOPS = [
    ['pause', (h: Harness) => h.service.deactivate(h.sessionId, h.workerId)],
    ['restart', (h: Harness) => h.service.restartIfActive(h.sessionId, h.workerId)],
  ] as const;

  async function stopMidTurnWithQueuedNotification(stop: (h: Harness) => Promise<unknown>) {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      spawnAsUserFnOverride: fake.fn,
      everActivated: true,
      parentSessionId: 'parent-session',
      parentWorkerId: 'parent-worker',
    });
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].pushStdout(READY_LINE);
    const child = fake.children[0];
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, QUEUED)).toEqual({
      ok: true,
      queued: true,
    });
    child.setOnStdinWrite((chunk) => {
      if (!chunk.includes('"shutdown"')) return;
      child.pushStdout(IDLE_LINE);
      child.simulateExit(0);
    });

    await stop(h);

    const writes = child.stdinWrites.map((w) => JSON.parse(w) as { type: string });
    const shutdownAt = writes.findIndex((w) => w.type === 'shutdown');
    expect(shutdownAt).toBeGreaterThanOrEqual(0);
    return { h, afterShutdown: writes.slice(shutdownAt + 1) };
  }

  for (const [name, stop] of STOPS) {
    it(`${name}: writes nothing to the process after the shutdown command`, async () => {
      const { afterShutdown } = await stopMidTurnWithQueuedNotification(stop);
      expect(afterShutdown).toEqual([]);
    });

    it(`${name}: persists no user-message row for the queued notification`, async () => {
      const { h } = await stopMidTurnWithQueuedNotification(stop);
      expect(appendedLines(h.bufferOutput).filter((line) => line.includes('queued-at-stop'))).toEqual([]);
    });

    it(`${name}: does not tell the parent a turn was interrupted`, async () => {
      const { h } = await stopMidTurnWithQueuedNotification(stop);
      expect(h.deliverWorkerNotification).not.toHaveBeenCalled();
    });
  }
});

/**
 * What happens to the queue across incarnations.
 *
 * The eleven cases before the three refused-activation ones failed with the
 * production files of 66fdf1f1. On behavior:
 * - "a restart delivers one queued notification once, after ready"
 * - "a restart delivers two queued notifications once each, in order"
 * - "delivers the queue after a pending initial prompt"
 * - "an idle before ready does not flush the inherited queue"
 * - "a notification arriving before ready queues behind the inherited ones"
 * - "hands the queue over in order, before deactivate resolves, when the session is pausing"
 * - "an unexpected exit drops the queue and warns with the count"
 * Only because `getHeldNotificationCount` did not exist there, so they say
 * nothing about that build's behavior:
 * - "a ready reported after a shutdown request writes no inherited notification"
 * - "the exit policy for the evicted reason keeps the queue for the next activation"
 * - "a next activation failing before it has a runtime keeps nothing"
 */
describe('EmbeddedAgentWorkerService — a queued notification across incarnations (#2472)', () => {
  function timer(timerId: string): PtyNotificationParams {
    return {
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: {
        timerId,
        action: 'check the build',
        fireCount: '1',
        nextIntervalSeconds: '60',
        nextFireAt: '2026-01-01T00:01:00.000Z',
      },
      intent: 'inform',
    };
  }

  /** The stopping loop cancels its turn (`idle`), then exits. */
  function exitOnShutdown(child: FakeChild, before: string[] = [IDLE_LINE]) {
    child.setOnStdinWrite((chunk) => {
      if (!chunk.includes('"shutdown"')) return;
      for (const line of before) child.pushStdout(line);
      child.simulateExit(0);
    });
  }

  async function busyWorker(queued: string[], opts: Parameters<typeof setup>[0] = {}) {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: fake.fn, everActivated: true, ...opts });
    await h.service.activate(h.sessionId, h.workerId);
    const child = fake.children[0];
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    for (const id of queued) {
      expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer(id))).toEqual({
        ok: true,
        queued: true,
      });
    }
    exitOnShutdown(child);
    return { h, fake, child };
  }

  /** The user-message texts written to a process. */
  function textsTo(child: FakeChild): string[] {
    return child.stdinWrites
      .map((w) => JSON.parse(w) as { type: string; text?: string })
      .filter((c) => c.type === 'user-message')
      .map((c) => c.text ?? '');
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  async function push(child: FakeChild, line: string) {
    child.pushStdout(line);
    await settle();
  }

  // Also the case where the activation's save resolves before `ready`; passes
  // with the production files of cbc1197b too (unchanged behavior).
  it('a restart delivers one queued notification once, after ready', async () => {
    const { h, fake } = await busyWorker(['queued-one']);

    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    await settle();
    expect(textsTo(next)).toEqual([]);

    await push(next, READY_LINE);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(1);
    expect(textsTo(next)[0]).toContain('queued-one');
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
  });

  it('a restart delivers two queued notifications once each, in order', async () => {
    const { h, fake } = await busyWorker(['queued-one', 'queued-two']);

    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    await push(next, READY_LINE);
    expect(textsTo(next)).toHaveLength(1);
    await push(next, IDLE_LINE);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(2);
    expect(textsTo(next)[0]).toContain('queued-one');
    expect(textsTo(next)[1]).toContain('queued-two');
  });

  it('delivers the queue after a pending initial prompt', async () => {
    const { h, fake } = await busyWorker(['queued-one'], {
      initialPrompt: 'the initial prompt',
      deliverInitialPromptOnActivation: true,
    });

    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    await push(next, READY_LINE);
    expect(textsTo(next)).toEqual(['the initial prompt']);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(2);
    expect(textsTo(next)[1]).toContain('queued-one');
  });

  it('an idle before ready does not flush the inherited queue', async () => {
    const { h, fake } = await busyWorker(['queued-one']);

    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    await push(next, IDLE_LINE);
    expect(textsTo(next)).toEqual([]);
    await push(next, READY_LINE);

    expect(textsTo(next)).toHaveLength(1);
  });

  it('a notification arriving before ready queues behind the inherited ones', async () => {
    const { h, fake } = await busyWorker(['queued-one']);
    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('queued-late'))).toEqual({
      ok: true,
      queued: true,
    });
    await push(next, READY_LINE);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(2);
    expect(textsTo(next)[0]).toContain('queued-one');
    expect(textsTo(next)[1]).toContain('queued-late');
  });

  it('a ready reported after a shutdown request writes no inherited notification', async () => {
    const { h, fake } = await busyWorker(['queued-one']);
    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    exitOnShutdown(next, [READY_LINE]);

    await h.service.deactivate(h.sessionId, h.workerId);

    expect(textsTo(next)).toEqual([]);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
  });

  it('hands the queue over in order, before deactivate resolves, when the session is pausing', async () => {
    const stored: string[] = [];
    let pausing = false;
    const { h } = await busyWorker(['queued-one', 'queued-two']);
    h.deps.isSessionPausing = () => pausing;
    h.deps.storeNotificationForPausingSession = async (_s, _w, params) => {
      await settle();
      stored.push((params.fields as { timerId: string }).timerId);
      return false;
    };
    pausing = true;

    await h.service.deactivate(h.sessionId, h.workerId);

    expect(stored).toEqual(['queued-one', 'queued-two']);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
  });

  // Exit-policy coverage, not eviction coverage: `evicting` is set by hand.
  // Eviction commits only with no turn active, and the `idle` that ends a turn
  // flushes the queue, so no public path evicts with one.
  it('the exit policy for the evicted reason keeps the queue for the next activation', async () => {
    const { h } = await busyWorker(['queued-one']);
    h.deps.isSessionPausing = () => false;
    getRuntimesForTest(h.service).get(h.workerId)!.evicting = true;

    await h.service.deactivate(h.sessionId, h.workerId);

    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
  });

  it('an unexpected exit drops the queue and warns with the count', async () => {
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const { h, child } = await busyWorker(['queued-one', 'queued-two']);

      child.simulateExit(1);
      await waitFor(() => h.globalExit.mock.calls.length === 1);

      const drops = warnSpy.mock.calls.filter((c) => String(c[1]) === 'Clearing pending notification queue on exit');
      expect(drops).toHaveLength(1);
      expect(drops[0][0]).toMatchObject({ count: 2 });
      expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a next activation failing before it has a runtime keeps nothing', async () => {
    const { h, fake } = await busyWorker(['queued-one']);
    await h.service.deactivate(h.sessionId, h.workerId);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
    h.deps.getEmbeddedAgent = () => undefined;

    await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(EmbeddedAgentActivationError);

    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
    expect(fake.children).toHaveLength(1);
  });

  /** Hold the replacement's activation save open until the test settles it. */
  function holdReplacementSave(h: ReturnType<typeof setup>, fake: ReturnType<typeof makeMultiChildFakeSpawn>) {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const save = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    let held = false;
    h.persistSession.mockImplementation(async () => {
      if (held || fake.children.length !== 2) return;
      held = true;
      await save;
    });
    return { resolve, reject, isHeld: () => held };
  }

  /** The texts of the persisted `user-message` rows that carry a queued notification. */
  const queuedRows = (bufferOutput: ReturnType<typeof mock>) =>
    appendedLines(bufferOutput)
      .map((line) => JSON.parse(line) as { type: string; text?: string })
      .filter((event) => event.type === 'user-message' && event.text?.includes('queued-'))
      .map((event) => event.text);

  /**
   * Report `ready` from the replacement and wait until its handler has run as
   * far as deciding about the inherited entries, so that a following assertion
   * of absence is not made before the write could have happened.
   */
  async function pushReady(h: ReturnType<typeof setup>, next: Parameters<typeof push>[0]) {
    await push(next, READY_LINE);
    await waitFor(() => getRuntimesForTest(h.service).get(h.workerId)?.readyHandled === true);
    await settle();
  }

  /** Restart a busy worker and stop at the replacement's pending save. */
  async function pendingRestart(queued: string[], opts: Parameters<typeof setup>[0] = {}) {
    const context = await busyWorker(queued, opts);
    const save = holdReplacementSave(context.h, context.fake);
    const restarted = context.h.service.restartIfActive(context.h.sessionId, context.h.workerId);
    // A rejection is asserted by the test, later than it can happen.
    restarted.catch(() => {});
    await waitFor(save.isHeld);
    return { ...context, save, restarted, next: context.fake.children[1] };
  }

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: `ready` wrote `queued-one` to
  // the process that is then rolled back.
  it('a restart whose save fails after ready writes nothing inherited and throws only the activation error', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);
    const failure = new Error('persist failed');

    save.reject(failure);

    await expect(restarted).rejects.toBe(failure);
    await settle();
    expect(textsTo(next)).toEqual([]);
    expect(queuedRows(h.bufferOutput)).toEqual([]);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: the `idle` of the initial
  // prompt's turn delivered `queued-one` while the save was pending.
  it('delivers inherited notifications once, in order, after the initial prompt and the completed activation', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one', 'queued-two'], {
      initialPrompt: 'the initial prompt',
      deliverInitialPromptOnActivation: true,
    });
    await pushReady(h, next);
    await push(next, IDLE_LINE);
    expect(textsTo(next)).toEqual(['the initial prompt']);

    save.resolve();
    await restarted;
    await settle();
    await push(next, IDLE_LINE);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(3);
    expect(textsTo(next)[1]).toContain('queued-one');
    expect(textsTo(next)[2]).toContain('queued-two');
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: `queued-one` was written on
  // `ready`, before the activation completed.
  it('a notification arriving between ready and completion is delivered after the inherited ones', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('queued-late'))).toEqual({
      ok: true,
      queued: true,
    });
    expect(textsTo(next)).toEqual([]);

    save.resolve();
    await restarted;
    await settle();
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(2);
    expect(textsTo(next)[0]).toContain('queued-one');
    expect(textsTo(next)[1]).toContain('queued-late');
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: the entry was in the runtime
  // that the rollback removed, after being written on `ready`.
  it('a save refused for a pause after ready keeps the inherited notifications', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);

    save.reject(new SessionPausingError(h.sessionId));

    await expect(restarted).rejects.toBeInstanceOf(SessionPausingError);
    expect(textsTo(next)).toEqual([]);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: `queued-one` was written on
  // `ready`, so one entry was left instead of two.
  it('a shutdown between ready and completion keeps inherited and later notifications once each', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);
    await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('queued-late'));
    exitOnShutdown(next);

    await h.service.deactivate(h.sessionId, h.workerId);
    save.resolve();
    await restarted;
    await settle();

    expect(textsTo(next)).toEqual([]);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(2);
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b (`queued-one` was written on
  // `ready`). Also fails when `releaseInheritedQueue` stops checking
  // `shutdownRequested`.
  it('an activation completing while a shutdown is pending writes no inherited notification', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);
    const stopping = h.service.deactivate(h.sessionId, h.workerId);

    save.resolve();
    await restarted;
    await settle();

    expect(textsTo(next)).toEqual([]);
    next.simulateExit(0);
    await stopping;
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: `queued-one` was written on
  // `ready`.
  it('an unexpected exit between ready and completion drops the inherited notifications', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);

    next.simulateExit(1);
    await settle();
    save.resolve();
    await restarted;
    await settle();

    expect(textsTo(next)).toEqual([]);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
  });

  // Fails when `releaseInheritedQueue` does not wait for `activationCompleted`.
  // Before the `readyHandled` wait, failed with 66fdf1f1 and cbc1197b: `queued-one` was written on
  // `ready`.
  it('a discard between ready and completion leaves nothing to deliver', async () => {
    const { h, save, restarted, next } = await pendingRestart(['queued-one']);
    await pushReady(h, next);

    h.service.discardHeldNotifications(h.workerId);
    save.resolve();
    await restarted;
    await settle();
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toEqual([]);
  });

  // Pins a recorded limit, so it passes with the production files of d9a77845:
  // a human message that reaches the replacement before `ready` takes the turn,
  // the initial prompt is refused and stays owed, and the inherited entries are
  // delivered anyway (Issue #2484).
  it('a prompt refused by a human turn stays owed while the inherited notifications are delivered', async () => {
    const { h, fake } = await busyWorker(['queued-one', 'queued-two'], {
      initialPrompt: 'the initial prompt',
      deliverInitialPromptOnActivation: true,
    });
    await h.service.restartIfActive(h.sessionId, h.workerId);
    const next = fake.children[1];
    expect((await h.service.sendUserMessage(h.sessionId, h.workerId, 'a human message')).ok).toBe(true);

    await push(next, READY_LINE);
    await push(next, IDLE_LINE);
    await push(next, IDLE_LINE);
    await push(next, IDLE_LINE);

    expect(textsTo(next)).toHaveLength(3);
    expect(textsTo(next)[0]).toBe('a human message');
    expect(textsTo(next)[1]).toContain('queued-one');
    expect(textsTo(next)[2]).toContain('queued-two');
    expect(h.session.initialPromptDelivered).toBeUndefined();
  });

  // Failed with the production files of 66fdf1f1 only because
  // `getHeldNotificationCount` did not exist there.
  for (const [guard, refusal] of [
    ['isSessionPausing', SessionPausingError],
    ['isSessionDeleting', SessionDeletingError],
  ] as const) {
    it(`an activation refused by ${guard} keeps the queue, and a later one delivers it`, async () => {
      const { h, fake } = await busyWorker(['queued-one']);
      await h.service.deactivate(h.sessionId, h.workerId);
      h.deps[guard] = () => true;

      await expect(h.service.activate(h.sessionId, h.workerId)).rejects.toBeInstanceOf(refusal);
      expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);

      h.deps[guard] = () => false;
      await h.service.activate(h.sessionId, h.workerId);
      const next = fake.children[1];
      await push(next, READY_LINE);
      expect(textsTo(next)).toHaveLength(1);
      expect(textsTo(next)[0]).toContain('queued-one');
    });
  }

  // Failed with the production files of 66fdf1f1 only because
  // `getHeldNotificationCount` did not exist there.
  it('a pause starting while an activation is in flight keeps the queue, and a later one delivers it', async () => {
    const { h, fake } = await busyWorker(['queued-one']);
    await h.service.deactivate(h.sessionId, h.workerId);

    const inFlight = h.service.activate(h.sessionId, h.workerId);
    h.deps.isSessionPausing = () => true;
    await expect(inFlight).rejects.toBeInstanceOf(SessionPausingError);
    expect(fake.children).toHaveLength(1);
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);

    h.deps.isSessionPausing = () => false;
    await h.service.activate(h.sessionId, h.workerId);
    const next = fake.children[1];
    await push(next, READY_LINE);
    expect(textsTo(next)).toHaveLength(1);
    expect(textsTo(next)[0]).toContain('queued-one');
  });
});

/**
 * Once a stop was requested for a process, admission writes nothing to it,
 * including while no turn is active.
 */
describe('EmbeddedAgentWorkerService — input after a stop request (#2478)', () => {
  const STOPPING_TEXT = 'The agent is stopping. Send the message again in a moment.';

  function timer(timerId: string): PtyNotificationParams {
    return {
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: {
        timerId,
        action: 'check the build',
        fireCount: '1',
        nextIntervalSeconds: '60',
        nextFireAt: '2026-01-01T00:01:00.000Z',
      },
      intent: 'inform',
    };
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  function textsTo(child: FakeChild): string[] {
    return child.stdinWrites
      .map((w) => JSON.parse(w) as { type: string; text?: string })
      .filter((c) => c.type === 'user-message')
      .map((c) => c.text ?? '');
  }

  const userRows = (bufferOutput: ReturnType<typeof mock>) =>
    appendedLines(bufferOutput)
      .map((line) => JSON.parse(line) as { type: string; text?: string })
      .filter((event) => event.type === 'user-message');

  /** An activated worker with no active turn. */
  async function idleWorker(opts: Parameters<typeof setup>[0] = {}) {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: fake.fn, everActivated: true, ...opts });
    await h.service.activate(h.sessionId, h.workerId);
    return { h, fake, child: fake.children[0] };
  }

  /** Request a stop and leave the process running until `exit` is called. */
  function requestStop(h: ReturnType<typeof setup>, child: FakeChild) {
    const stopped = h.service.deactivate(h.sessionId, h.workerId);
    return async () => {
      child.simulateExit(0);
      await stopped;
    };
  }

  it('R1: a notification after a stop request is queued, not written, and delivered once by the next activation', async () => {
    const { h, fake, child } = await idleWorker();
    const exit = requestStop(h, child);

    const result = await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('after-stop'));

    expect(result).toEqual({ ok: true, queued: true });
    expect(textsTo(child)).toEqual([]);
    expect(userRows(h.bufferOutput)).toEqual([]);

    await exit();
    expect(h.service.getHeldNotificationCount(h.workerId)).toBe(1);
    await h.service.activate(h.sessionId, h.workerId);
    const next = fake.children[1];
    next.pushStdout(READY_LINE);
    await settle();
    next.pushStdout(IDLE_LINE);
    await settle();

    expect(textsTo(next)).toHaveLength(1);
    expect(textsTo(next)[0]).toContain('after-stop');
  });

  // Forced through a private seam: the stop has to be requested after the flush
  // took the head and before admission, a window of microtasks that no public
  // call can hit. `composeSystemNotificationTurn` runs exactly there.
  // Fails when `flushPendingNotification` does not re-queue on STOPPING (no other
  // test in this file does), and when the admission check or its
  // `shutdownRequested` half is removed.
  it('R2: a stop requested between the flush taking the head and admission leaves the entry first in the queue', async () => {
    const { h, fake, child } = await idleWorker();
    child.pushStdout(READY_LINE);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    for (const id of ['queued-one', 'queued-two']) {
      await h.service.sendSystemNotification(h.sessionId, h.workerId, timer(id));
    }
    let exit: (() => Promise<void>) | undefined;
    const compose = h.service['composeSystemNotificationTurn'].bind(h.service);
    h.service['composeSystemNotificationTurn'] = (...args) => {
      exit ??= requestStop(h, child);
      return compose(...args);
    };

    child.pushStdout(IDLE_LINE);
    await waitFor(() => exit !== undefined);
    await settle();

    expect(textsTo(child)).toEqual(['busy']);
    expect(userRows(h.bufferOutput).map((row) => row.text)).toEqual(['busy']);
    expect(
      getRuntimesForTest(h.service)
        .get(h.workerId)!
        .pendingNotifications.map((n) => (n.params.fields as { timerId: string }).timerId),
    ).toEqual(['queued-one', 'queued-two']);

    h.service['composeSystemNotificationTurn'] = compose;
    await exit!();
    await h.service.activate(h.sessionId, h.workerId);
    const next = fake.children[1];
    next.pushStdout(READY_LINE);
    await settle();
    expect(textsTo(next)).toHaveLength(1);
    expect(textsTo(next)[0]).toContain('queued-one');
  });

  it('R3: a human message after a stop request is refused, not written and not persisted', async () => {
    const { h, child } = await idleWorker();
    const exit = requestStop(h, child);

    const result = await h.service.sendUserMessage(h.sessionId, h.workerId, 'too late');

    expect(result).toEqual({ ok: false, code: 'STOPPING', error: STOPPING_TEXT });
    expect(textsTo(child)).toEqual([]);
    expect(userRows(h.bufferOutput)).toEqual([]);
    expect(getRuntimesForTest(h.service).get(h.workerId)!.turnActive).toBe(false);
    await exit();
  });

  it('R4: a ready reported after a stop request leaves the initial prompt for the next activation, once', async () => {
    const { h, fake, child } = await idleWorker({
      initialPrompt: 'the initial prompt',
      deliverInitialPromptOnActivation: true,
    });
    const exit = requestStop(h, child);

    child.pushStdout(READY_LINE);
    await settle();

    expect(textsTo(child)).toEqual([]);
    expect(userRows(h.bufferOutput)).toEqual([]);
    expect(h.session.initialPromptDelivered).toBeUndefined();

    await exit();
    await h.service.activate(h.sessionId, h.workerId);
    const next = fake.children[1];
    next.pushStdout(READY_LINE);
    await settle();
    next.pushStdout(IDLE_LINE);
    await settle();

    expect(textsTo(next)).toEqual(['the initial prompt']);
    expect(h.session.initialPromptDelivered as boolean | undefined).toBe(true);
  });

  /** The exit is observed while stdout is still open, so the exit is not handled yet. */
  async function exitObservedWorker() {
    const h = setup({ everActivated: true });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.resolveExitCode(1);
    await waitFor(() => getRuntimesForTest(h.service).get(h.workerId)!.exitObserved);
    const writesBefore = h.fake.stdinWrites.length;
    return { h, writesBefore };
  }

  it('a human message after an observed exit is refused, not written, not persisted and claims no turn', async () => {
    const { h, writesBefore } = await exitObservedWorker();

    const result = await h.service.sendUserMessage(h.sessionId, h.workerId, 'too late');

    expect(result).toEqual({ ok: false, code: 'STOPPING', error: STOPPING_TEXT });
    expect(h.fake.stdinWrites.length).toBe(writesBefore);
    expect(userRows(h.bufferOutput)).toEqual([]);
    expect(getRuntimesForTest(h.service).get(h.workerId)!.turnActive).toBe(false);
    h.fake.simulateExit(1);
    await waitFor(() => h.globalExit.mock.calls.length === 1);
  });

  it('a notification after an observed exit is queued, not written, and dropped with the warn at the exit', async () => {
    const { h, writesBefore } = await exitObservedWorker();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const result = await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('after-exit'));

      expect(result).toEqual({ ok: true, queued: true });
      expect(h.fake.stdinWrites.length).toBe(writesBefore);
      expect(userRows(h.bufferOutput)).toEqual([]);

      h.fake.simulateExit(1);
      await waitFor(() => h.globalExit.mock.calls.length === 1);
      const drops = warnSpy.mock.calls.filter((c) => String(c[1]) === 'Clearing pending notification queue on exit');
      expect(drops).toHaveLength(1);
      expect(drops[0][0]).toMatchObject({ count: 1 });
      expect(h.service.getHeldNotificationCount(h.workerId)).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Unchanged behavior: a turn still active decides before the stop does.
  it('boundary: with a turn active, a human message is still TURN_IN_PROGRESS and a notification still queues', async () => {
    const { h, child } = await idleWorker();
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    const exit = requestStop(h, child);

    expect(await h.service.sendUserMessage(h.sessionId, h.workerId, 'again')).toMatchObject({
      ok: false,
      code: 'TURN_IN_PROGRESS',
    });
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('queued-one'))).toEqual({
      ok: true,
      queued: true,
    });
    expect(textsTo(child)).toEqual(['busy']);
    await exit();
  });
});

describe('EmbeddedAgentWorkerService — the worker-ready callback', () => {
  it('is called once with the session and worker when an incarnation reports ready, and not before', async () => {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({ spawnAsUserFnOverride: fake.fn, everActivated: true });
    const calls: Array<[string, string]> = [];
    h.deps.onWorkerReady = (sessionId, workerId) => { calls.push([sessionId, workerId]); };

    await h.service.activate(h.sessionId, h.workerId);
    expect(calls).toEqual([]);

    fake.children[0].pushStdout(READY_LINE);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(calls).toEqual([[h.sessionId, h.workerId]]);
  });
});

describe('EmbeddedAgentWorkerService — a notice that must not be queued, and the end of a turn', () => {
  const PARAMS: PtyNotificationParams = {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: {
      timerId: 'stored',
      action: 'check the build',
      fireCount: '1',
      nextIntervalSeconds: '60',
      nextFireAt: '2026-01-01T00:01:00.000Z',
    },
    intent: 'inform',
  };
  const REFUSE = { whenBusy: 'refuse' as const };
  const queueOf = (h: Harness) => getRuntimesForTest(h.service).get(h.workerId)!;

  async function busy(fake = makeMultiChildFakeSpawn()) {
    const h = setup({ spawnAsUserFnOverride: fake.fn, everActivated: true });
    const idles: Array<[string, string]> = [];
    h.deps.onWorkerIdle = (sessionId, workerId) => { idles.push([sessionId, workerId]); };
    await h.service.activate(h.sessionId, h.workerId);
    fake.children[0].pushStdout(READY_LINE);
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'busy');
    return { h, fake, child: fake.children[0], idles };
  }

  /** Lines are handled in order: once the marker is appended, everything before it was handled. */
  async function handled(h: Harness, child: FakeChild, line: string) {
    child.pushStdout(line);
    child.pushStdout('{"v":1,"type":"context-compacted","source":"auto"}\n');
    await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes('context-compacted')));
  }

  it('answers TURN_IN_PROGRESS to a worker in a turn and queues nothing', async () => {
    const { h } = await busy();

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS, REFUSE)).toMatchObject({
      ok: false,
      code: 'TURN_IN_PROGRESS',
    });
    expect(queueOf(h).pendingNotifications).toHaveLength(0);
  });

  it('answers TURN_IN_PROGRESS to a free worker that still holds an inherited queue', async () => {
    const { h, fake, child } = await busy();
    await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS);
    child.setOnStdinWrite((chunk) => {
      if (!chunk.includes('"shutdown"')) return;
      child.pushStdout(IDLE_LINE);
      child.simulateExit(0);
    });
    // The next incarnation has not reported `ready`, so it still holds the queue.
    await h.service.restartIfActive(h.sessionId, h.workerId);
    const writes = fake.children[1].stdinWrites.length;
    expect(queueOf(h).turnActive).toBe(false);
    expect(queueOf(h).holdsInheritedQueue).toBe(true);

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS, REFUSE)).toMatchObject({
      ok: false,
      code: 'TURN_IN_PROGRESS',
    });
    expect(fake.children[1].stdinWrites).toHaveLength(writes);
    expect(queueOf(h).pendingNotifications).toHaveLength(0);
  });

  it('answers STOPPING to a process that takes no more input, and reports no free worker at its idle', async () => {
    const { h, child, idles } = await busy();
    let shutdownSeen = false;
    child.setOnStdinWrite((chunk) => {
      if (chunk.includes('"shutdown"')) shutdownSeen = true;
    });
    const stopped = h.service.deactivate(h.sessionId, h.workerId);
    await waitFor(() => shutdownSeen);
    await handled(h, child, IDLE_LINE);

    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS, REFUSE)).toMatchObject({
      ok: false,
      code: 'STOPPING',
    });
    expect(queueOf(h).pendingNotifications).toHaveLength(0);
    expect(idles).toEqual([]);
    child.simulateExit(0);
    await stopped;
  });

  it('reports the worker free at the end of a turn', async () => {
    const { h, child, idles } = await busy();

    await handled(h, child, IDLE_LINE);

    expect(idles).toEqual([[h.sessionId, h.workerId]]);
  });

  it('does not report the worker free when the queued notification started the next turn', async () => {
    const { h, child, idles } = await busy();
    await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS);

    await handled(h, child, IDLE_LINE);

    expect(queueOf(h).turnActive).toBe(true);
    expect(idles).toEqual([]);
  });
});

describe('EmbeddedAgentWorkerService — whether a written stored notice was taken', () => {
  const PARAMS: PtyNotificationParams = {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: { timerId: 'w', action: 'check', fireCount: '1' },
    intent: 'inform',
  };
  const REFUSE = { whenBusy: 'refuse' as const };
  const ACTIVE_LINE = `${JSON.stringify({ v: 1, type: 'state', state: 'active' })}\n`;

  async function written(readyFirst = true) {
    const h = setup({ everActivated: true });
    await h.service.activate(h.sessionId, h.workerId);
    if (readyFirst) h.fake.pushStdout(READY_LINE);
    const result = await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS, REFUSE);
    if (!result.ok || !('id' in result) || !result.taken) throw new Error('expected a written stored notice');
    const answers: string[] = [];
    void result.taken.then((outcome) => answers.push(outcome));
    let marks = 0;
    /** Lines are handled in order: once the marker is appended, the given lines were handled. */
    const handled = async (...lines: readonly string[]) => {
      for (const line of lines) h.fake.pushStdout(line);
      const mark = `mark-${++marks}`;
      h.fake.pushStdout(`${JSON.stringify({ v: 1, type: 'turn-error', turnId: mark, message: mark })}\n`);
      await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes(mark)));
    };
    return { h, id: result.id, answers, handled };
  }

  for (const type of ['assistant-delta', 'assistant-thinking-delta', 'assistant-message'] as const) {
    it(`is taken at the first ${type} of its turn, also before ready`, async () => {
      const { id, answers, handled } = await written(false);

      await handled(`${JSON.stringify({ v: 1, type, turnId: id, text: '' })}\n`);

      expect(answers).toEqual(['taken']);
    });
  }

  it('is taken at a turn-error of its turn', async () => {
    const { id, answers, handled } = await written();

    await handled(`${JSON.stringify({ v: 1, type: 'turn-error', turnId: id, message: 'x' })}\n`);

    expect(answers).toEqual(['taken']);
  });

  it('is taken at an idle after ready, once', async () => {
    const { answers, handled } = await written();

    await handled(IDLE_LINE, IDLE_LINE);

    expect(answers).toEqual(['taken']);
  });

  it('is not answered by state active, another turn, or an idle before ready', async () => {
    const { h, answers, handled } = await written(false);

    await handled(ACTIVE_LINE, IDLE_LINE);
    expect(answers).toEqual([]);

    h.fake.simulateExit(1);
    await waitFor(() => answers.length > 0);
    expect(answers).toEqual(['exited']);
  });

  it('is taken when its event is still unread as the process exits', async () => {
    const { h, id, answers } = await written();

    h.fake.pushStdout(`${JSON.stringify({ v: 1, type: 'assistant-message', turnId: id, text: '' })}\n`);
    h.fake.simulateExit(1);

    await waitFor(() => answers.length > 0);
    expect(answers).toEqual(['taken']);
  });

  it('is not taken by the turn-error and idle of a stop: the exit answers stopped', async () => {
    const { h, id, answers, handled } = await written();
    let shutdownSeen = false;
    h.fake.setOnStdinWrite((chunk) => {
      if (chunk.includes('"shutdown"')) shutdownSeen = true;
    });
    const stopped = h.service.deactivate(h.sessionId, h.workerId);
    await waitFor(() => shutdownSeen);

    await handled(`${JSON.stringify({ v: 1, type: 'turn-error', turnId: id, message: 'turn canceled' })}\n`, IDLE_LINE);
    expect(answers).toEqual([]);

    h.fake.simulateExit(0);
    await stopped;
    await waitFor(() => answers.length > 0);
    expect(answers).toEqual(['stopped']);
  });

  /** A written notice on a `claude-sdk` worker, whose fatal leaves the harness alive until it is stopped. */
  async function writtenToSdk() {
    const fake = makeMultiChildFakeSpawn();
    const h = setup({
      definition: SDK_DEFINITION,
      everActivated: true,
      readHistoryWithOffsetResult: { data: COMPLETED_TURN_STREAM },
      spawnAsUserFnOverride: fake.fn,
      shutdownGraceMs: 10,
      sigtermTimeoutMs: 10,
    });
    await h.service.activate(h.sessionId, h.workerId);
    const child = fake.children[0];
    child.pushStdout(READY_LINE);
    const result = await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS, REFUSE);
    if (!result.ok || !('id' in result) || !result.taken) throw new Error('expected a written stored notice');
    const answers: string[] = [];
    void result.taken.then((outcome) => answers.push(outcome));
    return { h, child, answers };
  }

  it('answers exited when an engine fatal, with no event of the turn, ends the process', async () => {
    const { child, answers } = await writtenToSdk();
    child.setOnKill(() => child.simulateExit(137));

    child.pushStdout(FATAL_LINE);

    await waitFor(() => answers.length > 0, 3000);
    expect(answers).toEqual(['exited']);
  });

  it('answers stopped for a fatal that arrives during a requested stop', async () => {
    const { h, child, answers } = await writtenToSdk();
    child.setOnKill(() => {
      child.pushStdout(FATAL_LINE);
      setTimeout(() => child.simulateExit(143), 5);
    });

    await h.service.deactivate(h.sessionId, h.workerId);

    await waitFor(() => answers.length > 0);
    expect(answers).toEqual(['stopped']);
  });

  // Mutation: recording the notice for every delivery, not only a stored one, fails this test.
  it('gives no answer to wait for on a person\'s message or a notice that may be queued', async () => {
    const h = setup({ everActivated: true });
    await h.service.activate(h.sessionId, h.workerId);
    h.fake.pushStdout(READY_LINE);

    expect(await h.service.sendUserMessage(h.sessionId, h.workerId, 'person')).not.toHaveProperty('taken');
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS)).toEqual({ ok: true, queued: true });
    h.fake.pushStdout(IDLE_LINE);
    await waitFor(() => h.fake.stdinWrites.filter((w) => w.includes('user-message')).length === 2);
    h.fake.pushStdout(IDLE_LINE);
    await waitFor(() => getRuntimesForTest(h.service).get(h.workerId)!.turnActive === false);
    expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, PARAMS)).not.toHaveProperty('taken');
  });
});

describe('EmbeddedAgentWorkerService — an idle before ready ends no turn (#2641)', () => {
  const ACTIVE_LINE = `${JSON.stringify({ v: 1, type: 'state', state: 'active' })}\n`;
  const COMPACTED_LINE = '{"v":1,"type":"context-compacted","source":"auto"}\n';
  const FAILED_LINE = `${JSON.stringify({ v: 1, type: 'turn-error', turnId: 'boundary', message: 'compaction failed' })}\n`;
  const BOUNDARIES = [
    ['a restore compaction', [ACTIVE_LINE, COMPACTED_LINE, IDLE_LINE]],
    ['a failed restore compaction', [ACTIVE_LINE, FAILED_LINE, IDLE_LINE]],
  ] as const;
  const REFUSE = { whenBusy: 'refuse' as const };

  function timer(timerId: string): PtyNotificationParams {
    return {
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: {
        timerId,
        action: 'check the build',
        fireCount: '1',
        nextIntervalSeconds: '60',
        nextFireAt: '2026-01-01T00:01:00.000Z',
      },
      intent: 'inform',
    };
  }

  async function starting(opts: Parameters<typeof setup>[0] = {}) {
    const h = setup({ everActivated: true, ...opts });
    const idles: string[] = [];
    h.deps.onWorkerIdle = (_sessionId, workerId) => { idles.push(workerId); };
    await h.service.activate(h.sessionId, h.workerId);
    const writtenTexts = () =>
      h.fake.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; text?: string })
        .filter((c) => c.type === 'user-message')
        .map((c) => c.text ?? '');
    let marks = 0;
    /** Lines are handled in order: once the marker is appended, the given lines were handled. */
    const handled = async (...lines: readonly string[]) => {
      for (const line of lines) h.fake.pushStdout(line);
      const mark = `mark-${++marks}`;
      h.fake.pushStdout(`${JSON.stringify({ v: 1, type: 'turn-error', turnId: mark, message: mark })}\n`);
      await waitFor(() => appendedLines(h.bufferOutput).some((l) => l.includes(mark)));
    };
    return { h, idles, writtenTexts, handled };
  }

  for (const [name, events] of BOUNDARIES) {
    it(`keeps the message written before ready as the running turn through ${name}`, async () => {
      const { h, idles, writtenTexts, handled } = await starting();
      await h.service.sendUserMessage(h.sessionId, h.workerId, 'message one');
      await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('queued-early'));

      await handled(...events);

      expect(writtenTexts()).toEqual(['message one']);
      expect(idles).toEqual([]);
      expect(h.recorder.onActivityChange).toHaveBeenLastCalledWith('idle');
      expect(await h.service.sendUserMessage(h.sessionId, h.workerId, 'message two')).toMatchObject({
        ok: false,
        code: 'TURN_IN_PROGRESS',
      });
      expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('stored'), REFUSE)).toMatchObject({
        ok: false,
        code: 'TURN_IN_PROGRESS',
      });

      await handled(READY_LINE, ACTIVE_LINE);
      expect(writtenTexts()).toEqual(['message one']);

      await handled(IDLE_LINE);
      expect(writtenTexts()).toHaveLength(2);
      expect(writtenTexts()[1]).toContain('queued-early');
      expect(idles).toEqual([]);

      await handled(IDLE_LINE);
      expect(writtenTexts()).toHaveLength(2);
      expect(idles).toEqual([h.workerId]);
    });

    it(`writes nothing and reports no free worker when no message was written before ${name}`, async () => {
      const { h, idles, writtenTexts, handled } = await starting();

      await handled(...events);

      expect(writtenTexts()).toEqual([]);
      expect(idles).toEqual([]);

      await handled(READY_LINE);
      expect(await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('after-ready'), REFUSE)).toMatchObject({
        ok: true,
      });
      expect(writtenTexts()).toHaveLength(1);
    });
  }

  it('refuses a waiting notice at ready and takes it once after the first turn', async () => {
    const { h, writtenTexts, handled } = await starting();
    const attempts: Array<Awaited<ReturnType<typeof h.service.sendSystemNotification>>> = [];
    let pending: Promise<unknown> = Promise.resolve();
    let delivered = false;
    const send = async () => {
      const result = await h.service.sendSystemNotification(h.sessionId, h.workerId, timer('stored'), REFUSE);
      attempts.push(result);
      delivered = result.ok;
    };
    const attempt = () => {
      if (delivered) return;
      pending = send();
    };
    h.deps.onWorkerReady = attempt;
    h.deps.onWorkerIdle = attempt;
    await h.service.sendUserMessage(h.sessionId, h.workerId, 'message one');

    await handled(ACTIVE_LINE, COMPACTED_LINE, IDLE_LINE, READY_LINE);
    await pending;
    expect(attempts).toMatchObject([{ ok: false, code: 'TURN_IN_PROGRESS' }]);

    await handled(ACTIVE_LINE, IDLE_LINE);
    await pending;
    expect(attempts).toHaveLength(2);
    expect(writtenTexts()).toHaveLength(2);
    expect(writtenTexts()[1]).toContain('stored');
  });

  it('reports the message as interrupted when the process exits after an idle before ready', async () => {
    const { h, handled } = await starting({ parentSessionId: 'parent-s', parentWorkerId: 'parent-w' });
    const sent = await h.service.sendUserMessage(h.sessionId, h.workerId, 'message one');
    if (!sent.ok || !('id' in sent)) throw new Error('expected sendUserMessage to succeed with an id');

    await handled(ACTIVE_LINE, COMPACTED_LINE, IDLE_LINE);
    h.fake.simulateExit(1);
    await waitFor(() => h.deliverWorkerNotification.mock.calls.length > 0);

    expect(h.deliverWorkerNotification).toHaveBeenCalledWith(
      'parent-s',
      'parent-w',
      expect.objectContaining({ fields: expect.objectContaining({ turnId: sent.id, cause: 'exit' }) }),
    );
  });
});
