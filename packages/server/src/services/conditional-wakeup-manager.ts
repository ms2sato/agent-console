import { unresolvedSandboxResolution, type ConditionalWakeupInfo } from '@agent-console/shared';
import type { FileSink, Subprocess } from 'bun';
import * as path from 'path';
import { checkFolder, type FolderChecker } from '../lib/folder-check.js';
import { createLogger } from '../lib/logger.js';
import {
  spawnAsUser,
  runAsUser,
  discoverElevatedPgid,
  killProcessGroupAsUser,
  isProcessGroupAliveAsUser,
  type SpawnAsUserFn,
} from './privilege-elevation.js';
import { sessionSettingsSubject, type SandboxSettingsCheck } from './sandbox-settings-check.js';
import {
  spawnCallerCommand,
  BashPermissionDeniedError,
  BashPolicyUnresolvedError,
  SandboxPreparationError,
  resolveEffectiveSpawnUsername,
  type CallerCommandContext,
  type CallerKind,
  type SpawnCallerCommandDeps,
} from './caller-command-execution.js';
import {
  isEmbeddedAgentCaller,
  isCallerDesignatedOrchestrator,
  type EmbeddedToolPolicySessionManager,
  type EmbeddedToolPolicySession,
  type EmbeddedToolPolicyRepositoryManager,
} from '../mcp/mcp-tool-policy.js';
import type { UserRepository } from '../repositories/user-repository.js';
import { resolveEmbeddedAgentSandboxConfig } from './embedded-agent-sandbox-config.js';
import type {
  ConditionalWakeupRecord,
  ConditionalWakeupRepository,
} from '../repositories/conditional-wakeup-repository.js';
import type { OnceDeliveryOutcome } from './timer-manager.js';
import { SessionConversionConflictError, SessionDeletingError } from '../lib/errors.js';

const logger = createLogger('conditional-wakeup-manager');

/**
 * Structural shape {@link ConditionalWakeupManager} needs from a resolved
 * `Session`, beyond {@link EmbeddedToolPolicySession}: the owning user
 * (`createdBy`, for Bash-permission-policy resolution) and the session's
 * own cwd (`locationPath`, both for that same resolution's `projectPath`
 * and for threading `cwd` into the periodic recheck's spawn).
 * The real `Session` (`@agent-console/shared`) already carries both --
 * this interface exists only so this module does not depend on the full
 * public `Session` shape, matching `EmbeddedToolPolicySession`'s own
 * minimal-structural-shape convention.
 */
export interface ConditionalWakeupSession extends EmbeddedToolPolicySession {
  createdBy?: string;
  locationPath: string;
}

/**
 * Structural shape {@link ConditionalWakeupManager} needs from
 * `SessionManager`, narrowing {@link EmbeddedToolPolicySessionManager}'s
 * `getSession` to return a {@link ConditionalWakeupSession}.
 */
export interface ConditionalWakeupSessionManager extends EmbeddedToolPolicySessionManager {
  getSession(sessionId: string): ConditionalWakeupSession | undefined;
  isDeleting(sessionId: string): boolean;
  isPausing(sessionId: string): boolean;
  /** Whether an ownership conversion holds the session's lifecycle lock. */
  isConverting(sessionId: string): boolean;
  /**
   * `SessionManager.isWorkerRemovedFromLiveSession`: false in every state
   * where the worker merely looks absent.
   */
  isWorkerRemovedFromLiveSession(sessionId: string, workerId: string): boolean;
}

/**
 * What `onWakeup` is told. `lost` is a server-internal status for a persisted
 * wakeup that could not be restored; it is not part of the shared union.
 */
export type ConditionalWakeupNotice = Omit<ConditionalWakeupInfo, 'status'> & {
  status: ConditionalWakeupInfo['status'] | 'lost';
  notificationMessage: string;
};

/**
 * Deliver a notice. `retry` keeps the persisted row, so the next start repeats
 * the notification; every other outcome removes it.
 */
export type ConditionalWakeupListener = (notice: ConditionalWakeupNotice) => Promise<OnceDeliveryOutcome>;

/**
 * Who owns a session now, as an elevation username. `username: null` is a real
 * answer (no owner); `resolved: false` means the session names an owner who is
 * no longer a user, which matches no stored name, not even NULL.
 */
export type CurrentSessionOwner = { resolved: true; username: string | null } | { resolved: false };

export const LOST_WAKEUP_MESSAGE =
  'This conditional wakeup could not be restored after the server restarted. Create it again if you still need it.';

export const MISSING_FOLDER_WAKEUP_MESSAGE =
  "Conditional wakeup cancelled: The session's working directory no longer exists. " +
  'Create a new conditional wakeup once it is available again.';

/** How long the working directory must keep being missing before it is reported. */
export const FOLDER_MISSING_CONFIRM_MS = 60_000;

/** Thrown in place of a spawn whose worker was removed while the check was being prepared. */
class WorkerRemovedBeforeSpawnError extends Error {}

/**
 * Read every chunk from `stream` and discard it. Returns when the stream
 * is fully drained. Used to release `spawnAsUser`'s mandatory stdout /
 * stderr pipes for callers that don't consume them (condition scripts
 * decide via exit code; their output is irrelevant). Reading incrementally
 * keeps memory bounded -- a `Response(stream).text()` shortcut would
 * accumulate the entire stream into memory and defeat the unbounded-
 * output protection. Errors during draining are swallowed because the
 * pipe is non-load-bearing; the exit code (which is awaited separately
 * via `subprocess.exited`) decides the outcome.
 *
 * Tolerant of `null` / `undefined` streams because `Bun.spawn` test
 * fakes (and the legacy `Bun.spawn` mocks in this file's older test
 * cases) sometimes return `stdout: null` to signal "no stream wired up".
 */
/**
 * Close a subprocess's stdin sink safely, tolerating `null`, an
 * already-exited child (broken pipe on `end()`), and being invoked more
 * than once for the same sink. Mirrors the per-service private helper
 * `.claude/rules/elevation-helpers.md`'s "feeding-consumer teardown
 * obligation" section documents (see `interactive-process-manager.ts`'s
 * identically-named function) -- duplicated here rather than extracted,
 * per that same rule's "duplicate it in each consumer once a second
 * consumer needs it" guidance.
 */
function endStdinSafely(stdin: FileSink | null): void {
  if (!stdin) return;
  try {
    stdin.end();
  } catch (err) {
    logger.warn({ err }, 'Failed to close subprocess stdin sink at teardown');
  }
}

async function drainAndDiscard(
  stream: ReadableStream<Uint8Array> | null | undefined,
): Promise<void> {
  if (!stream) {
    return;
  }
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) {
        return;
      }
    }
  } catch {
    // Swallow read errors; the exit code is the sole signal.
  } finally {
    reader.releaseLock();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}

/** Poll a SYNCHRONOUS liveness check until it reports gone or `deadline` passes. */
async function pollUntilGone(isAlive: () => boolean, deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    if (!isAlive()) return true;
    await sleep(Math.min(PROCESS_TREE_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
  }
  return !isAlive();
}

/** Same as {@link pollUntilGone}, for an ASYNCHRONOUS liveness check (the elevated branch's elevated `kill -0`). */
async function pollUntilGoneAsync(isAlive: () => Promise<boolean>, deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    if (!(await isAlive())) return true;
    await sleep(Math.min(PROCESS_TREE_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
  }
  return !(await isAlive());
}

/** Resolves `true` when `promise` settles within `ms`, `false` otherwise. Leaves no timer behind. */
async function settlesWithinMs(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(ms, 0));
  });
  try {
    return await Promise.race([promise.then(() => true as const), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export const MIN_INTERVAL_SECONDS = 30;
export const MAX_INTERVAL_SECONDS = 86400;
export const MAX_WAKEUPS_PER_SESSION = 20;

/**
 * SIGTERM grace before escalating to SIGKILL while terminating a
 * condition-check's whole process tree. Overridable via the
 * constructor's `options` for test speed.
 */
export const PROCESS_TREE_SIGTERM_GRACE_MS = 2_000;

/**
 * Overall bound for confirming a condition-check's whole process tree has
 * exited (the accepted bound is "seconds to tens of seconds"). If the tree is
 * not confirmed gone within this, `terminateProcessTree` resolves `false`;
 * the caller must treat that as "not confirmed", never as "confirmed gone".
 * Overridable via the constructor's `options` for test speed.
 */
export const PROCESS_TREE_TERMINATION_BOUND_MS = 15_000;

/** Liveness-poll spacing while waiting out the SIGTERM grace / overall bound. */
const PROCESS_TREE_POLL_INTERVAL_MS = 50;

/**
 * The subset of a condition-check's spawn result that
 * {@link ConditionalWakeupManager}'s process-tree termination needs:
 * mirrors `InteractiveProcessManager`'s `StoredProcess` shape
 * (`ownsProcessGroup` / `elevatedGroup` / `username`), minus the fields that
 * manager needs for its own long-lived-process bookkeeping (output
 * buffering, inline windows, ...) which this manager has no equivalent of.
 */
interface CurrentProcessRecord {
  subprocess: Pick<Subprocess<'pipe', 'pipe', 'pipe'>, 'pid' | 'exited' | 'kill'>;
  /** True when the child leads its own process group (direct, non-elevated branch). */
  ownsProcessGroup: boolean;
  /**
   * True when the elevated child's leader owns a process group the server
   * cannot signal itself (elevated branch); its pgid must be discovered via
   * `discoverElevatedPgid`.
   */
  elevatedGroup: boolean;
  /** OS user the child runs as (null = the server user), for elevated group signals. */
  username: string | null;
  /**
   * True once `subprocess.exited` has settled. Elevated group discovery
   * walks the wrapper's children, so it cannot succeed after this.
   */
  wrapperExited: boolean;
}

interface StoredWakeup {
  info: ConditionalWakeupInfo;
  /** Absent for a wakeup that is suspended or running its one due check. */
  handle?: ReturnType<typeof setInterval>;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  currentProcess?: CurrentProcessRecord;
  /**
   * Covers every process-tree termination this wakeup has started and that
   * has not settled, so a cleanup path (`cleanupWakeupResources`) can await
   * them instead of re-signalling an already-signalled tree. Assigned only
   * through `trackTermination`, by `killCurrentProcess` and by
   * `checkCondition`'s natural-exit path: on the direct branch that path runs
   * the same group-verification-and-terminate pass after the leader exits on
   * its own, so a backgrounded group member left alive by the exited leader
   * is still tracked here; on the elevated branch the group cannot be
   * verified then, and nothing new has to be waited for.
   * `undefined` means "nothing has ever been signalled for this wakeup yet"
   * -- every reader treats that the same as `Promise.resolve(true)` via
   * `stored.pendingTermination ?? Promise.resolve(true)`, rather than this
   * field being eagerly initialized to that value at `createWakeup` time.
   */
  pendingTermination?: Promise<boolean>;
  /** True once `pendingTermination` has settled; the next one then replaces it. */
  pendingTerminationSettled?: boolean;
  /**
   * Set once any tracked termination resolved unconfirmed or rejected, and
   * never cleared: from then on `pendingTermination` resolves `false`, even
   * after that value has been replaced by a later, confirmed termination.
   */
  terminationUnconfirmed?: boolean;
  checking: boolean;
  /**
   * Bumped on every suspend. A check that began in an earlier epoch is stale:
   * it must not complete the wakeup nor touch `checking` / `currentProcess`,
   * which now belong to the current epoch.
   */
  epoch: number;
  /** Absolute deadline (ms since epoch) of the timeout, when one is armed. */
  timeoutDeadlineMs?: number;
  /** Set while the owning session is paused. */
  suspended?: { at: string; timeoutRemainingMs?: number };
  /**
   * When the current unbroken run of "working directory missing" answers
   * began (ms since epoch). In memory only.
   */
  folderMissingSince?: number;
  /**
   * OS username under which `conditionScript` should be spawned in
   * multi-user mode. `null` / `undefined` (or `AUTH_MODE !== 'multi-user'`,
   * or same-as-server-user) bypasses elevation -- single-user behaviour
   * preserved. Resolved once at `createWakeup` time from the calling
   * session's `createdBy`. Mirrors the `requestUser` field plumbed into
   * `InteractiveProcessManager.runProcess`.
   */
  requestUsername?: string | null;
}

export class ConditionalWakeupManager {
  private wakeups = new Map<string, StoredWakeup>();
  private countChangeListener?: (sessionId: string) => void;
  private onWakeup: ConditionalWakeupListener;
  private repository: ConditionalWakeupRepository | null;
  /** Creates whose row insert is pending, per session; they count toward the cap. */
  private creating = new Map<string, number>();
  /** Bumped by `deleteWakeupsBySession`, so a pending create can tell it ran. */
  private sessionDeleteEpochs = new Map<string, number>();
  /** Unrestorable rows of sessions that were not live at restore; reported on resume. */
  private unreportedLost = new Map<string, ConditionalWakeupRecord>();
  /** Process-tree cleanups of completed wakeups that already left `wakeups`. */
  private draining = new Set<{ sessionId: string; done: Promise<void> }>();
  /** Row updates and deletes, applied in the order they were requested. */
  private writes: Promise<void> = Promise.resolve();
  private restored = false;
  private disposed = false;
  /**
   * Long-lived elevated-spawn helper. Routes the underlying `Bun.spawn`
   * through `sudo -u <user> -i sh -c ...` when the requesting user differs
   * from the server-process user under `AUTH_MODE=multi-user`. Injected for
   * testability; defaults to the production import.
   */
  private spawnAsUserFn: SpawnAsUserFn;
  /**
   * Optional caller-identity resolvers, re-consulted on every
   * `checkCondition` call rather than cached from `createWakeup` time --
   * orchestrator status can change between when a wakeup was created and
   * when it next fires. Undefined in tests / callers that don't need
   * accurate caller-context resolution; `resolveCallerContext` falls back to
   * a conservative placeholder in that case.
   */
  private sessionManager?: ConditionalWakeupSessionManager;
  private repositoryManager?: EmbeddedToolPolicyRepositoryManager;
  /**
   * DI seam for `resolveEmbeddedAgentSandboxConfig`, re-run
   * fresh on EVERY `checkCondition` call -- no caching, since the settings
   * a session's OS user can see may change between checks. Defaults to the
   * real implementation; tests inject a fake to avoid a real settings.json
   * read / real elevation.
   */
  private resolveEmbeddedAgentSandboxConfigFn: typeof resolveEmbeddedAgentSandboxConfig;
  private sandboxSettingsCheck?: Pick<SandboxSettingsCheck, 'reportRefusal'>;
  /**
   * DI seam for `spawnCallerCommand`'s own trailing `SpawnCallerCommandDeps`
   * (the ASRT-wrap preparation resolvers -- `resolveAsrtCliPathImpl` /
   * `lookupOsUserImpl` / `gitImpl`). Pay-as-you-go: production never
   * supplies it (defaults to `{}`, which is `spawnCallerCommand`'s own
   * "use the real implementations" default), and tests that need to
   * control the timing of the ASRT-wrap preparation await itself -- rather
   * than only the timing of the underlying `spawnAsUserFn` call -- inject a
   * deferred resolver here.
   */
  private spawnCallerCommandDeps: SpawnCallerCommandDeps;
  /** Elevated-exec seam for the process-tree-termination discovery / signal helpers. */
  private runAsUserImpl: typeof runAsUser;
  /** DI-overridable timing for `terminateProcessTree`; see the exported constants' own doc comments. */
  private processTreeSigtermGraceMs: number;
  private processTreeTerminationBoundMs: number;
  private checkFolder: FolderChecker;

  constructor(
    onWakeup: ConditionalWakeupListener,
    spawnAsUserFn: SpawnAsUserFn = spawnAsUser,
    sessionManager?: ConditionalWakeupSessionManager,
    repositoryManager?: EmbeddedToolPolicyRepositoryManager,
    // Retained (unread) for constructor-signature compatibility with every
    // existing positional call site. `resolveCallerContext` no longer
    // resolves Bash-permission-policy identity through a `UserRepository`
    // DB lookup: policy resolution and the spawn now both use the SAME
    // `requestUsername` the caller passes in (frozen at `createWakeup`
    // time), resolved to the effective spawn identity via
    // `resolveEffectiveSpawnUsername` -- instead of a fresh
    // `session.createdBy` DB lookup. A DB lookup resolves the
    // owning user's CURRENT OS username, which can legitimately differ
    // from the username the spawn actually used if that mapping changed
    // between wakeup creation and a later check -- letting the Bash
    // permission policy be resolved for one identity while the command
    // runs under another. Using the execution identity for both closes
    // that divergence window.
    _userRepository: UserRepository | null = null,
    resolveEmbeddedAgentSandboxConfigFn: typeof resolveEmbeddedAgentSandboxConfig = resolveEmbeddedAgentSandboxConfig,
    spawnCallerCommandDeps: SpawnCallerCommandDeps = {},
    /**
     * DI seams that production never overrides, grouped into one trailing
     * object: the elevated-exec implementation and the two timing constants of
     * process-tree termination, and the working-directory check.
     */
    options: {
      runAsUserImpl?: typeof runAsUser;
      sigtermGraceMs?: number;
      terminationBoundMs?: number;
      checkFolder?: FolderChecker;
    } = {},
    /** Without one the wakeups are held in memory only (tests). */
    repository: ConditionalWakeupRepository | null = null,
  ) {
    this.repository = repository;
    this.onWakeup = onWakeup;
    this.spawnAsUserFn = spawnAsUserFn;
    this.sessionManager = sessionManager;
    this.repositoryManager = repositoryManager;
    this.resolveEmbeddedAgentSandboxConfigFn = resolveEmbeddedAgentSandboxConfigFn;
    this.spawnCallerCommandDeps = spawnCallerCommandDeps;
    this.runAsUserImpl = options.runAsUserImpl ?? runAsUser;
    this.processTreeSigtermGraceMs = options.sigtermGraceMs ?? PROCESS_TREE_SIGTERM_GRACE_MS;
    this.processTreeTerminationBoundMs = options.terminationBoundMs ?? PROCESS_TREE_TERMINATION_BOUND_MS;
    this.checkFolder = options.checkFolder ?? checkFolder;
  }

  /**
   * Resolve this wakeup's caller-command context, including Bash-permission
   * policy (`bashRules`) and OS-level sandbox config (`sandboxConfig`) --
   * PUBLIC so `create_conditional_wakeup`'s MCP handler can reuse this SAME
   * resolution for its creation-time check rather than
   * re-implementing it. Called at CHECK time (not creation time) by
   * `checkCondition`, which re-fetches `session` fresh from
   * `this.sessionManager` on every call -- no caching, since caller
   * identity / policy can change between checks. `userId` is irrelevant to
   * `isEmbeddedAgentCaller` / `isCallerDesignatedOrchestrator` (both resolve
   * purely from `sessionId`/`workerId`) and is never read by either, so an
   * empty string placeholder is safe here.
   *
   * `session` is the caller's own LIVE session (or `undefined` when it
   * could not be resolved), passed in by the caller rather than looked up
   * a second time here. When `this.sessionManager`/`this.repositoryManager`
   * are both absent entirely (a test construction that omits them -- this
   * is unreachable in production since `app-context.ts` always injects
   * both), the original conservative placeholder is preserved verbatim.
   * Otherwise, an unresolvable `session` is treated as Bash-permission
   * UNRESOLVED (fail-closed) rather than falling back to that
   * placeholder's `bashRules: null` -- a session that cannot be found may
   * still have a `deny` rule the caller never cleared.
   *
   * `requestUsername` is the SAME identity the caller will spawn the
   * condition script as (`stored.requestUsername` in `checkCondition`;
   * the handler's own `requestUsername` variable in
   * `create_conditional_wakeup`'s creation-time check) -- NOT a fresh
   * `resolveSpawnUsername(session.createdBy, userRepository)` DB lookup.
   * Using the execution identity for policy resolution too closes a
   * divergence window: the two used to resolve independently, so a
   * change to the owning user's OS username between wakeup creation and a
   * later check could resolve the Bash-permission policy for one identity
   * while actually spawning under another. Resolved via
   * `resolveEffectiveSpawnUsername`: elevating -> `requestUsername`;
   * otherwise -> the server process's own OS user, the identity the
   * command actually spawns as either way.
   */
  public async resolveCallerContext(
    sessionId: string,
    workerId: string,
    session: ConditionalWakeupSession | undefined,
    requestUsername: string | null | undefined,
  ): Promise<CallerCommandContext> {
    if (!this.sessionManager || !this.repositoryManager) {
      // No session/repository manager injected (e.g. a test construction
      // that omits them) -- conservative placeholder, not re-resolved.
      // Logged only; see caller-command-execution.ts.
      return {
        callerKind: 'terminal-agent',
        originSessionId: sessionId,
        isDesignatedOrchestrator: false,
        sandboxConfig: null,
        bashRules: null,
      };
    }
    const pseudoCaller = { sessionId, workerId, userId: '' };
    const callerKind: CallerKind = isEmbeddedAgentCaller(pseudoCaller, this.sessionManager)
      ? 'embedded-agent'
      : 'terminal-agent';
    const isDesignatedOrchestrator = isCallerDesignatedOrchestrator(
      pseudoCaller,
      this.sessionManager,
      this.repositoryManager,
    );

    let sandboxConfig: CallerCommandContext['sandboxConfig'];
    let bashRules: CallerCommandContext['bashRules'];
    if (!session) {
      // Session manager injected, but this session genuinely could not be
      // resolved (deleted mid-flight, or an unknown id) -- fail-closed,
      // never fall back to the "no manager" placeholder: an unresolvable
      // session may still be hiding a `deny` rule.
      sandboxConfig = { status: 'unresolved', reason: 'Session could not be resolved' };
      bashRules = 'unresolved';
    } else {
      try {
        const spawnUsername = resolveEffectiveSpawnUsername(requestUsername);
        const resolvedSandboxConfig = await this.resolveEmbeddedAgentSandboxConfigFn({
          username: spawnUsername,
          projectPath: session.locationPath,
          sessionId,
        });
        sandboxConfig = { status: 'resolved', config: resolvedSandboxConfig };
        bashRules = resolvedSandboxConfig.bashRules;
      } catch (error) {
        logger.warn(
          { sessionId, workerId, err: error },
          'Failed to resolve Bash permission rules for a conditional wakeup; refusing the check',
        );
        sandboxConfig = unresolvedSandboxResolution(error);
        bashRules = 'unresolved';
      }
    }

    return {
      callerKind,
      originSessionId: sessionId,
      isDesignatedOrchestrator,
      sandboxConfig,
      bashRules,
      onSandboxRefusal: (findings) =>
        this.sandboxSettingsCheck?.reportRefusal(
          callerKind === 'embedded-agent' ? 'embedded' : 'other',
          sessionSettingsSubject(
            { ...session, id: sessionId },
            resolveEffectiveSpawnUsername(requestUsername),
          ),
          findings,
        ),
    };
  }

  /** Where the findings behind a refused check are recorded. */
  setSandboxSettingsCheck(check: Pick<SandboxSettingsCheck, 'reportRefusal'>): void {
    this.sandboxSettingsCheck = check;
  }

  /**
   * Persist the wakeup, then arm it. A failed insert rejects and arms nothing.
   * The session is checked again after the insert; see `recheckAfterInsert`.
   */
  async createWakeup(params: {
    sessionId: string;
    workerId: string;
    intervalSeconds: number;
    conditionScript: string;
    onTrueMessage: string;
    timeoutSeconds?: number;
    onTimeoutMessage?: string;
    /**
     * OS username to run `conditionScript` as. Treated identically when
     * `null` / `undefined` -- no elevation. Plumbed in by the MCP
     * `create_conditional_wakeup` tool, which resolves it from the calling
     * session's `createdBy`.
     */
    requestUsername?: string | null;
    /** The session owner `requestUsername` was resolved from. */
    ownerUserId?: string;
  }): Promise<ConditionalWakeupInfo> {
    const {
      sessionId,
      workerId,
      intervalSeconds,
      conditionScript,
      onTrueMessage,
      timeoutSeconds,
      onTimeoutMessage,
      requestUsername,
      ownerUserId,
    } = params;

    if (intervalSeconds < MIN_INTERVAL_SECONDS) {
      throw new Error(
        `Interval ${intervalSeconds}s is below minimum of ${MIN_INTERVAL_SECONDS}s`
      );
    }
    if (intervalSeconds > MAX_INTERVAL_SECONDS) {
      throw new Error(
        `Interval ${intervalSeconds}s exceeds maximum of ${MAX_INTERVAL_SECONDS}s`
      );
    }

    const pending = this.creating.get(sessionId) ?? 0;
    const sessionWakeupCount = pending + this.listWakeups(sessionId).filter(
      w => w.status === 'running' || w.status === 'suspended'
    ).length;
    if (sessionWakeupCount >= MAX_WAKEUPS_PER_SESSION) {
      throw new Error(
        `Session ${sessionId} already has ${sessionWakeupCount} running or suspended wakeups (max ${MAX_WAKEUPS_PER_SESSION})`
      );
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const info: ConditionalWakeupInfo = {
      id,
      sessionId,
      workerId,
      intervalSeconds,
      conditionScript,
      onTrueMessage,
      timeoutSeconds,
      onTimeoutMessage,
      createdAt,
      checkCount: 0,
      status: 'running',
    };
    const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : undefined;
    const epoch = this.sessionDeleteEpochs.get(sessionId) ?? 0;
    // Counted from before the insert, so a slow one does not extend the wait.
    const deadlineMs = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;

    this.creating.set(sessionId, pending + 1);
    try {
      await this.repository?.insert({
        id,
        sessionId,
        workerId,
        intervalSeconds,
        conditionScript,
        onTrueMessage,
        timeoutSeconds: timeoutSeconds || null,
        onTimeoutMessage: onTimeoutMessage ?? null,
        timeoutDeadlineAt: deadlineMs === undefined ? null : new Date(deadlineMs).toISOString(),
        timeoutRemainingMs: null,
        requestUsername: requestUsername ?? null,
        createdAt,
      });
    } finally {
      const left = (this.creating.get(sessionId) ?? 1) - 1;
      if (left > 0) this.creating.set(sessionId, left);
      else this.creating.delete(sessionId);
    }

    // Shutting down: the row is kept for the next start and nothing is armed.
    if (this.disposed) return { ...info };

    // NO `await` between this re-check and the map insert / arming below: a
    // pause, delete or conversion starting in such a gap would never see this
    // wakeup, so it would be neither suspended nor removed.
    const verdict = this.recheckAfterInsert(sessionId, ownerUserId, epoch);
    if (verdict instanceof Error) {
      await this.deleteRow(id);
      throw verdict;
    }

    const stored: StoredWakeup = { info, checking: false, epoch: 0, requestUsername };
    let persisted: Promise<void> | undefined;
    const remainingMs = deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - Date.now());
    if (verdict === 'suspended') {
      this.markSuspended(stored, remainingMs);
      if (remainingMs !== undefined) {
        persisted = this.writeTimeout(id, { timeoutDeadlineAt: null, timeoutRemainingMs: remainingMs });
      }
    } else {
      // Never 0 here: that arms no polling and leaves the check to `checkNow`, which a create does not call.
      this.armRunning(id, stored, remainingMs === undefined ? undefined : Math.max(1, remainingMs));
    }
    this.wakeups.set(id, stored);
    this.countChanged(sessionId);

    logger.info(
      { wakeupId: id, sessionId, workerId, intervalSeconds, timeoutSeconds },
      'Conditional wakeup created'
    );

    const created = { ...info };
    await persisted;
    return created;
  }

  /**
   * What may have happened to the session while the insert was pending: an error
   * abandons the create; `suspended` arms nothing until a resume.
   */
  private recheckAfterInsert(
    sessionId: string,
    ownerUserId: string | undefined,
    epochAtStart: number,
  ): Error | 'running' | 'suspended' {
    const sessions = this.sessionManager;
    const deletedSince = (this.sessionDeleteEpochs.get(sessionId) ?? 0) !== epochAtStart;
    if (sessions?.isDeleting(sessionId)) return new SessionDeletingError(sessionId);
    if (deletedSince || sessions?.isConverting(sessionId)) return new SessionConversionConflictError(sessionId);
    if (!sessions) return 'running';
    const live = sessions.getSession(sessionId);
    if (live && live.createdBy !== ownerUserId) return new SessionConversionConflictError(sessionId);
    return !live || sessions.isPausing(sessionId) ? 'suspended' : 'running';
  }

  /**
   * Restore the persisted wakeups. Call once, after the pause participants are
   * registered; a later call does nothing.
   *
   * @returns How many wakeups were restored (armed or suspended)
   */
  async restoreWakeups(options: {
    isSessionLive: (sessionId: string) => boolean;
    /** Must answer for paused sessions too. */
    hasWorker: (sessionId: string, workerId: string) => Promise<boolean>;
    /** Must answer for paused sessions too. */
    currentOwner: (sessionId: string) => Promise<CurrentSessionOwner>;
  }): Promise<number> {
    if (!this.repository || this.restored) return 0;
    this.restored = true;

    let records: ConditionalWakeupRecord[];
    try {
      records = await this.repository.findAll();
    } catch (err) {
      logger.error({ err }, 'Failed to load persisted conditional wakeups; none is active until the next start');
      return 0;
    }

    let restored = 0;
    for (const record of records) {
      const ids = { wakeupId: record.id, sessionId: record.sessionId, workerId: record.workerId };
      let workerExists: boolean;
      try {
        workerExists = await options.hasWorker(record.sessionId, record.workerId);
      } catch (err) {
        logger.warn({ ...ids, err }, 'Could not look up the worker of a persisted conditional wakeup; keeping its row');
        continue;
      }
      if (!workerExists) {
        logger.warn(ids, 'Worker of a persisted conditional wakeup no longer exists; deleting it');
        await this.deleteRow(record.id);
        continue;
      }

      // The stored name is not trusted: a row can outlive an ownership change.
      let owner: CurrentSessionOwner;
      try {
        owner = await options.currentOwner(record.sessionId);
      } catch (err) {
        logger.warn({ ...ids, err }, 'Could not look up the owner of a persisted conditional wakeup; keeping its row');
        continue;
      }
      const ownedByCreator = owner.resolved && owner.username === record.requestUsername;

      const live = options.isSessionLive(record.sessionId);
      try {
        if (ownedByCreator && isRestorable(record)) {
          this.restoreOne(record, live);
          restored += 1;
          continue;
        }
      } catch (err) {
        logger.warn({ ...ids, errorName: err instanceof Error ? err.name : 'unknown' }, 'Failed to arm a persisted conditional wakeup');
      }
      logger.warn(ids, 'Persisted conditional wakeup cannot be restored');
      if (live) void this.reportLost(record);
      else this.unreportedLost.set(record.id, record);
    }

    if (restored > 0) {
      logger.info({ count: restored }, 'Restored persisted conditional wakeups');
    }
    return restored;
  }

  private restoreOne(record: ConditionalWakeupRecord, live: boolean): void {
    const info: ConditionalWakeupInfo = {
      id: record.id,
      sessionId: record.sessionId,
      workerId: record.workerId,
      intervalSeconds: record.intervalSeconds,
      conditionScript: record.conditionScript,
      onTrueMessage: record.onTrueMessage,
      timeoutSeconds: record.timeoutSeconds ?? undefined,
      onTimeoutMessage: record.onTimeoutMessage ?? undefined,
      createdAt: record.createdAt,
      checkCount: 0,
      status: 'running',
    };
    const stored: StoredWakeup = { info, checking: false, epoch: 0, requestUsername: record.requestUsername };
    // Wall-clock time counts, including the time the server was down; only a pause stops it.
    const remainingMs =
      record.timeoutRemainingMs ??
      (record.timeoutDeadlineAt === null ? undefined : Math.max(0, Date.parse(record.timeoutDeadlineAt) - Date.now()));

    if (!live) {
      this.markSuspended(stored, remainingMs);
      this.wakeups.set(record.id, stored);
      if (remainingMs !== undefined && record.timeoutRemainingMs === null) {
        void this.writeTimeout(record.id, { timeoutDeadlineAt: null, timeoutRemainingMs: remainingMs });
      }
    } else {
      this.armRunning(record.id, stored, remainingMs);
      this.wakeups.set(record.id, stored);
      // A row left with a remaining wait (a crash around a resume) runs from now.
      if (remainingMs !== undefined && record.timeoutRemainingMs !== null) {
        void this.writeTimeout(record.id, {
          timeoutDeadlineAt: new Date(Date.now() + remainingMs).toISOString(),
          timeoutRemainingMs: null,
        });
      }
      this.checkNow(record.id, stored, remainingMs);
    }
    this.countChanged(record.sessionId);
  }

  private markSuspended(stored: StoredWakeup, timeoutRemainingMs: number | undefined): void {
    const at = new Date().toISOString();
    stored.suspended = { at, timeoutRemainingMs };
    stored.folderMissingSince = undefined;
    stored.info.status = 'suspended';
    stored.info.suspendedAt = at;
  }

  /**
   * Arm polling and the timeout of a running wakeup. With no time left there is
   * no polling: `checkNow` runs the one remaining check.
   */
  private armRunning(wakeupId: string, stored: StoredWakeup, timeoutRemainingMs: number | undefined): void {
    const intervalMs = stored.info.intervalSeconds * 1000;
    const due = timeoutRemainingMs !== undefined && timeoutRemainingMs <= 0;
    if (!due) {
      stored.handle = setInterval(() => {
        this.checkCondition(wakeupId);
      }, intervalMs);
    }
    if (timeoutRemainingMs === undefined) return;
    stored.timeoutDeadlineMs = Date.now() + timeoutRemainingMs;
    // For a due wakeup the timer only bounds that one check.
    stored.timeoutHandle = setTimeout(() => this.fireTimeout(wakeupId), due ? intervalMs : timeoutRemainingMs);
  }

  /**
   * Check the condition at once. When the deadline has already passed this is
   * the last check: the wakeup completes true, or else times out.
   */
  private checkNow(wakeupId: string, stored: StoredWakeup, timeoutRemainingMs: number | undefined): void {
    const epoch = stored.epoch;
    const due = timeoutRemainingMs !== undefined && timeoutRemainingMs <= 0;
    this.checkCondition(wakeupId)
      .then(() => {
        // A suspend during the check leaves the verdict to the next resume.
        if (due && stored.epoch === epoch) this.fireTimeout(wakeupId);
      })
      .catch((error) => {
        logger.error({ wakeupId, error }, 'Error checking a conditional wakeup');
      });
  }

  private fireTimeout(wakeupId: string): void {
    // Fire-and-forget: a timer callback has no caller to await.
    this.handleTimeout(wakeupId).catch((error) => {
      logger.error({ wakeupId, error }, 'Error handling conditional wakeup timeout');
    });
  }

  private async reportLost(record: ConditionalWakeupRecord): Promise<void> {
    const outcome = await this.deliver({
      id: record.id,
      sessionId: record.sessionId,
      workerId: record.workerId,
      intervalSeconds: record.intervalSeconds,
      conditionScript: record.conditionScript,
      onTrueMessage: record.onTrueMessage,
      createdAt: record.createdAt,
      checkCount: 0,
      status: 'lost',
      notificationMessage: LOST_WAKEUP_MESSAGE,
    });
    if (outcome !== 'retry') await this.deleteRow(record.id);
  }

  private async deliver(notice: ConditionalWakeupNotice): Promise<OnceDeliveryOutcome> {
    try {
      return await this.onWakeup(notice);
    } catch (err) {
      logger.warn({ wakeupId: notice.id, err }, 'Conditional wakeup delivery failed');
      return 'retry';
    }
  }

  private deleteRow(wakeupId: string): Promise<void> {
    return this.write({ wakeupId }, async (repository) => repository.delete(wakeupId));
  }

  private writeTimeout(
    wakeupId: string,
    state: { timeoutDeadlineAt: string | null; timeoutRemainingMs: number | null },
  ): Promise<void> {
    return this.write({ wakeupId }, async (repository) => repository.updateTimeout(wakeupId, state));
  }

  /** Append to the write chain. The returned promise never rejects. */
  private write(
    ids: { wakeupId?: string; sessionId?: string },
    operation: (repository: ConditionalWakeupRepository) => Promise<unknown>,
  ): Promise<void> {
    const repository = this.repository;
    if (!repository) return Promise.resolve();
    this.writes = this.writes
      .then(async () => {
        await operation(repository);
      })
      .catch((err) => {
        logger.warn(
          { ...ids, error: err instanceof Error ? err.message : 'Unknown error' },
          'Failed to write a conditional wakeup row',
        );
      });
    return this.writes;
  }

  /** Told after a wakeup is added or removed. */
  setCountChangeListener(listener: (sessionId: string) => void): void {
    this.countChangeListener = listener;
  }

  private countChanged(sessionId: string): void {
    try {
      this.countChangeListener?.(sessionId);
    } catch (err) {
      logger.warn({ sessionId, err }, 'Wakeup count listener failed');
    }
  }

  async deleteWakeup(wakeupId: string): Promise<boolean> {
    if (!this.wakeups.has(wakeupId)) {
      return false;
    }

    // The row first: stopping the check's process tree can take seconds.
    const rowDeleted = this.deleteRow(wakeupId);
    await this.cleanupWakeup(wakeupId, 'cancelled');
    await rowDeleted;
    logger.info({ wakeupId }, 'Conditional wakeup deleted');
    return true;
  }

  getWakeup(wakeupId: string): ConditionalWakeupInfo | undefined {
    const stored = this.wakeups.get(wakeupId);
    return stored ? { ...stored.info } : undefined;
  }

  listWakeups(sessionId?: string): ConditionalWakeupInfo[] {
    const all = Array.from(this.wakeups.values(), (stored) => ({ ...stored.info }));
    if (sessionId === undefined) {
      return all;
    }
    return all.filter((info) => info.sessionId === sessionId);
  }

  async deleteWakeupsBySession(sessionId: string): Promise<number> {
    this.sessionDeleteEpochs.set(sessionId, (this.sessionDeleteEpochs.get(sessionId) ?? 0) + 1);
    for (const [id, record] of this.unreportedLost) {
      if (record.sessionId === sessionId) this.unreportedLost.delete(id);
    }
    const rowsDeleted = this.write({ sessionId }, async (repository) => repository.deleteBySessionId(sessionId));

    const idsToDelete = Array.from(this.wakeups.entries())
      .filter(([, stored]) => stored.info.sessionId === sessionId)
      .map(([id]) => id);

    // Concurrently, not sequentially: a session can have up to
    // MAX_WAKEUPS_PER_SESSION wakeups, and awaiting each cleanup in turn
    // would multiply PROCESS_TREE_TERMINATION_BOUND_MS by that count.
    await Promise.all([
      ...idsToDelete.map((id) => this.cleanupWakeup(id, 'cancelled')),
      ...[...this.draining].filter((entry) => entry.sessionId === sessionId).map((entry) => entry.done),
      rowsDeleted,
    ]);
    if (idsToDelete.length > 0) {
      logger.info({ sessionId, count: idsToDelete.length }, 'Deleted wakeups for session');
    }
    return idsToDelete.length;
  }

  /**
   * Stop every wakeup and keep its persisted row, so the next start restores it.
   * Awaits every in-flight process-tree termination and pending row write.
   * Called at shutdown (`shutdownAppContext`), so blocking briefly here is
   * acceptable and preferable to leaving a confirmed state unknown.
   */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    const count = this.wakeups.size;
    await Promise.all([
      ...Array.from(this.wakeups.keys(), (id) => this.cleanupWakeup(id, 'cancelled')),
      ...[...this.draining].map((entry) => entry.done),
    ]);
    await this.writes;
    logger.info({ count }, 'All wakeups disposed');
  }

  /**
   * Freeze every running wakeup of a session: stop polling, cancel the timeout
   * (remembering its remaining wait) and kill an in-flight check, but keep the
   * record. Idempotent.
   */
  suspendWakeupsBySession(sessionId: string): number {
    let count = 0;
    const now = Date.now();
    for (const [wakeupId, stored] of this.wakeups) {
      if (stored.info.sessionId !== sessionId || stored.info.status !== 'running') {
        continue;
      }
      clearInterval(stored.handle);
      let timeoutRemainingMs: number | undefined;
      if (stored.timeoutHandle) {
        clearTimeout(stored.timeoutHandle);
        stored.timeoutHandle = undefined;
        timeoutRemainingMs = Math.max(0, (stored.timeoutDeadlineMs ?? now) - now);
      }
      stored.timeoutDeadlineMs = undefined;
      this.killCurrentProcess(wakeupId, stored);
      stored.epoch += 1;
      stored.checking = false;
      this.markSuspended(stored, timeoutRemainingMs);
      if (timeoutRemainingMs !== undefined) {
        void this.writeTimeout(wakeupId, { timeoutDeadlineAt: null, timeoutRemainingMs });
      }
      count += 1;
    }
    if (count > 0) {
      logger.info({ sessionId, count }, 'Suspended wakeups for session');
    }
    return count;
  }

  /**
   * Re-arm every suspended wakeup of a session: polling restarts, the timeout
   * continues with its remaining wait, and one check runs immediately so a
   * condition that became true during the pause is reported without waiting
   * an interval. Idempotent.
   */
  resumeWakeupsBySession(sessionId: string): number {
    for (const [id, record] of this.unreportedLost) {
      if (record.sessionId !== sessionId) continue;
      this.unreportedLost.delete(id);
      void this.reportLost(record);
    }

    const resumed: Array<{ wakeupId: string; stored: StoredWakeup; timeoutRemainingMs?: number }> = [];
    for (const [wakeupId, stored] of this.wakeups) {
      if (stored.info.sessionId !== sessionId || stored.info.status !== 'suspended') {
        continue;
      }
      const timeoutRemainingMs = stored.suspended?.timeoutRemainingMs;
      stored.suspended = undefined;
      delete stored.info.suspendedAt;
      stored.info.status = 'running';
      this.armRunning(wakeupId, stored, timeoutRemainingMs);
      if (timeoutRemainingMs !== undefined) {
        void this.writeTimeout(wakeupId, {
          timeoutDeadlineAt: new Date(Date.now() + timeoutRemainingMs).toISOString(),
          timeoutRemainingMs: null,
        });
      }
      resumed.push({ wakeupId, stored, timeoutRemainingMs });
    }
    if (resumed.length > 0) {
      logger.info({ sessionId, count: resumed.length }, 'Resumed wakeups for session');
    }
    for (const { wakeupId, stored, timeoutRemainingMs } of resumed) {
      this.checkNow(wakeupId, stored, timeoutRemainingMs);
    }
    return resumed.length;
  }

  /**
   * Cancel `stored`'s in-flight condition-check process, SYNCHRONOUSLY:
   * clears `currentProcess` immediately (so a new check can start without
   * waiting) and fires the actual OS-level termination of its whole
   * process tree in the background, tracking the promise on
   * `stored.pendingTermination` so a later async cleanup path
   * (`cleanupWakeupResources`) can await the SAME termination instead of
   * re-signalling an already-signalled tree.
   * No-op when nothing is currently running.
   */
  private killCurrentProcess(wakeupId: string, stored: StoredWakeup): void {
    const record = stored.currentProcess;
    if (!record) {
      return;
    }
    stored.currentProcess = undefined;
    this.trackTermination(
      wakeupId,
      stored,
      this.terminateProcessTree(wakeupId, record),
      'Error terminating condition check process tree',
    );
  }

  /**
   * The only writer of `stored.pendingTermination`. An earlier termination
   * that has not settled is waited for together with the new one, never
   * replaced; a settled one is dropped, so the chain does not grow. A
   * rejection is logged and counts as "not confirmed" for that termination
   * alone, so it never cuts short the wait for the other. An unconfirmed
   * outcome sticks to the wakeup (`terminationUnconfirmed`).
   */
  private trackTermination(
    wakeupId: string,
    stored: StoredWakeup,
    termination: Promise<boolean>,
    failureMessage: string,
  ): void {
    const next = termination
      .catch((error) => {
        logger.warn({ wakeupId, error: error instanceof Error ? error.message : 'Unknown error' }, failureMessage);
        return false;
      })
      .then((confirmed) => {
        if (!confirmed) stored.terminationUnconfirmed = true;
      });
    const previous = stored.pendingTerminationSettled ? undefined : stored.pendingTermination;
    const tracked = Promise.all([previous, next]).then(() => !stored.terminationUnconfirmed);
    stored.pendingTermination = tracked;
    stored.pendingTerminationSettled = false;
    void tracked.then(() => {
      if (stored.pendingTermination === tracked) stored.pendingTerminationSettled = true;
    });
  }

  /**
   * Terminate `record`'s WHOLE process tree and confirm it is gone, not
   * merely its top-level process. Resolves `true` once confirmed gone
   * within `processTreeTerminationBoundMs`, `false` otherwise (the bound
   * elapsed and the tree may still be alive -- callers must treat `false`
   * as "not confirmed", never as "confirmed gone").
   *
   * SIGTERM, not SIGHUP: the condition-check's spawned shell is never an
   * INTERACTIVE shell in the SIGTERM-ignoring sense. `sh -c <script>`
   * (direct branch) and the elevated branch's `sudo -u <user> ... -i sh -c
   * <boot>` (where `-i` is `sudo`'s own "run the target's login shell" flag,
   * not the inner `sh`'s) are both non-interactive `-c` invocations all the
   * way down -- measured: `bash -i -c "sleep 30"` survives SIGTERM (the `-i`
   * flag is what makes a shell ignore it), while `sh -c "sleep 30"` and
   * `bash -c "sleep 30"` both die from it. A genuinely interactive,
   * PTY-attached login shell (e.g. a terminal-agent shell) is a different
   * code path entirely, not this one. SIGTERM followed by
   * SIGKILL is therefore sufficient here: the final SIGKILL cannot be
   * ignored regardless.
   *
   * Reuses the SAME signalling/discovery primitives
   * `InteractiveProcessManager.signalStored` uses
   * (`discoverElevatedPgid` / `killProcessGroupAsUser` /
   * `isProcessGroupAliveAsUser` / a negative-pid `process.kill`) rather than
   * adding a second mechanism for finding or signalling a process group.
   */
  private async terminateProcessTree(wakeupId: string, record: CurrentProcessRecord): Promise<boolean> {
    const { subprocess, ownsProcessGroup, elevatedGroup, username } = record;
    const pid = subprocess.pid;
    const deadline = Date.now() + this.processTreeTerminationBoundMs;

    if (ownsProcessGroup && typeof pid === 'number' && pid > 0) {
      return this.terminateDirectGroup(pid, deadline);
    }

    if (elevatedGroup && typeof pid === 'number' && pid > 0) {
      const pgid = await this.discoverElevatedPgidWithBound(record, pid, deadline);
      if (pgid !== null) {
        return this.terminateElevatedGroup(pgid, username, deadline);
      }
      logger.warn(
        { wakeupId },
        'Could not discover the elevated process group id in time; falling back to signalling the top-level process only',
      );
    }

    return this.terminateFallback(wakeupId, subprocess, deadline);
  }

  /** Direct (non-elevated) branch: the group was created by the server itself, so a negative-pid signal reaches it directly. */
  private async terminateDirectGroup(pid: number, deadline: number): Promise<boolean> {
    const isAlive = (): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (err) {
        // ESRCH ("no such process") is the only error that confirms the
        // whole group is actually gone -- a negative pid targets every
        // process in it, not just the leader. Any other error (e.g. EPERM,
        // or a thrown value with no `.code` at all) cannot be read as
        // "gone": fail CLOSED and keep treating the group as still alive,
        // so the caller keeps escalating (SIGTERM -> SIGKILL) rather than
        // stopping early on an error this probe cannot actually interpret.
        return (err as { code?: string } | undefined)?.code !== 'ESRCH';
      }
    };
    if (!isAlive()) return true;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // Already gone between the check above and this signal.
    }
    const graceDeadline = Math.min(deadline, Date.now() + this.processTreeSigtermGraceMs);
    if (await pollUntilGone(isAlive, graceDeadline)) return true;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    return pollUntilGone(isAlive, deadline);
  }

  /**
   * Elevated branch: the group belongs to the target user, so the server
   * signals it through `killProcessGroupAsUser` / checks liveness through
   * `isProcessGroupAliveAsUser` -- both elevated `kill` invocations.
   */
  private async terminateElevatedGroup(
    pgid: number,
    username: string | null,
    deadline: number,
  ): Promise<boolean> {
    const isAlive = (): Promise<boolean> =>
      isProcessGroupAliveAsUser(pgid, username, {
        runAsUserImpl: this.runAsUserImpl,
        timeoutMs: this.processTreeTerminationBoundMs,
      });
    if (!(await isAlive())) return true;
    try {
      await killProcessGroupAsUser(pgid, 'SIGTERM', username, {
        runAsUserImpl: this.runAsUserImpl,
        timeoutMs: this.processTreeTerminationBoundMs,
      });
    } catch (err) {
      logger.warn({ pgid, err }, 'Elevated process group SIGTERM failed');
    }
    const graceDeadline = Math.min(deadline, Date.now() + this.processTreeSigtermGraceMs);
    if (await pollUntilGoneAsync(isAlive, graceDeadline)) return true;
    try {
      await killProcessGroupAsUser(pgid, 'SIGKILL', username, {
        runAsUserImpl: this.runAsUserImpl,
        timeoutMs: this.processTreeTerminationBoundMs,
      });
    } catch (err) {
      logger.warn({ pgid, err }, 'Elevated process group SIGKILL failed');
    }
    return pollUntilGoneAsync(isAlive, deadline);
  }

  /**
   * Discover the elevated leader's group id, retrying until `deadline`
   * (never past it, so discovery cannot by itself exhaust the overall
   * bound). Stops, returning `null`, once the wrapper has exited. Reuses
   * `discoverElevatedPgid` directly -- the same discovery primitive
   * `InteractiveProcessManager.discoverElevatedGroup` retries in its own
   * loop -- rather than inventing a second discovery mechanism.
   */
  private async discoverElevatedPgidWithBound(
    record: CurrentProcessRecord,
    pid: number,
    deadline: number,
  ): Promise<number | null> {
    while (!record.wrapperExited && Date.now() < deadline) {
      try {
        const pgid = await discoverElevatedPgid(pid, record.username, {
          runAsUserImpl: this.runAsUserImpl,
          timeoutMs: this.processTreeTerminationBoundMs,
        });
        if (pgid !== null) return pgid;
      } catch (err) {
        logger.warn({ err }, 'Elevated process group discovery failed');
        return null;
      }
      await sleep(Math.min(PROCESS_TREE_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
    }
    return null;
  }

  /**
   * Degenerate fallback: the pgid could not be discovered (or the spawn
   * was neither `ownsProcessGroup` nor `elevatedGroup`, e.g. a test fake,
   * or a call site that did not request a process group at all). Signals
   * and waits on the top-level process ONLY -- the same best-effort
   * behaviour this manager had before whole-tree termination was added. A
   * delete or timeout that races an elevated wrapper's exit also lands here
   * (the `subprocess.exited` race resolves immediately); an elevated natural
   * exit does not.
   */
  private async terminateFallback(
    wakeupId: string,
    subprocess: CurrentProcessRecord['subprocess'],
    deadline: number,
  ): Promise<boolean> {
    logger.warn(
      { wakeupId },
      'Terminating only the top-level condition-check process; its process tree could not be confirmed',
    );
    try {
      subprocess.kill(15); // SIGTERM
    } catch {
      // Already gone.
    }
    const graceDeadline = Math.min(deadline, Date.now() + this.processTreeSigtermGraceMs);
    if (await settlesWithinMs(subprocess.exited, graceDeadline - Date.now())) return true;
    try {
      subprocess.kill(9); // SIGKILL
    } catch {
      // Already gone.
    }
    return settlesWithinMs(subprocess.exited, deadline - Date.now());
  }

  private async checkCondition(wakeupId: string): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (!stored || stored.info.status !== 'running') {
      return;
    }

    if (this.isWorkerRemoved(stored)) {
      await this.removeWakeupOfRemovedWorker(wakeupId, stored);
      return;
    }

    if (this.isSessionLeaving(stored.info.sessionId)) {
      return;
    }

    // Prevent race condition: skip if already checking
    if (stored.checking) {
      return;
    }

    stored.checking = true;
    const epoch = stored.epoch;

    try {
      // Cancel any existing process (fire-and-forget whole-tree termination;
      // see `killCurrentProcess`'s own doc comment).
      this.killCurrentProcess(wakeupId, stored);

      // Fetched fresh on every check (no caching) from the LIVE session --
      // both for `resolveCallerContext`'s Bash-permission-policy
      // resolution AND for `cwd` below. `undefined` when the
      // session cannot be resolved (deleted mid-flight, or an unknown id);
      // `resolveCallerContext` treats that as a fail-closed "unresolved"
      // policy rather than the earlier "no policy" placeholder.
      const session = this.sessionManager?.getSession(stored.info.sessionId);

      if (session) {
        const folderMissing = await this.isFolderMissing(session.locationPath);
        // The worker, the session and the wakeup may all have changed meanwhile.
        if (!this.isCurrentCheck(wakeupId, stored, epoch)) return;
        if (this.isWorkerRemoved(stored)) {
          await this.removeWakeupOfRemovedWorker(wakeupId, stored);
          return;
        }
        if (this.isSessionLeaving(stored.info.sessionId)) return;
        if (folderMissing) {
          // The script is not run: the condition counts as not met.
          if (stored.folderMissingSince === undefined) {
            stored.folderMissingSince = Date.now();
          } else if (Date.now() - stored.folderMissingSince >= FOLDER_MISSING_CONFIRM_MS) {
            await this.completeWakeupWithoutFolder(wakeupId, stored);
          }
          return;
        }
        stored.folderMissingSince = undefined;
      }

      // Route the condition-script spawn through the caller-command gateway
      // which in turn calls `spawnAsUser` so multi-user mode
      // elevates the child to the requesting OS user. When
      // `requestUsername` is null/undefined or `AUTH_MODE !== 'multi-user'`,
      // the helper bypasses elevation and spawns `sh -c <script>` directly.
      const context = await this.resolveCallerContext(
        stored.info.sessionId,
        stored.info.workerId,
        session,
        stored.requestUsername,
      );

      // Guard A: `resolveCallerContext` just awaited `resolveSpawnUsername`
      // / the sandbox-config resolver, and a delete or suspend may have landed
      // during that window. Check again before paying for a spawn at all.
      if (!this.isCurrentCheck(wakeupId, stored, epoch)) {
        return;
      }

      // `spawnCallerCommand` awaits the sandbox preparation, so this wrapper is
      // the last point before the script runs.
      const spawnUnlessRemoved: SpawnAsUserFn = (opts) => {
        if (this.isWorkerRemoved(stored)) throw new WorkerRemovedBeforeSpawnError();
        return this.spawnAsUserFn(opts);
      };

      const { subprocess, stdin, ownsProcessGroup, elevatedGroup } = await spawnCallerCommand(
        {
          username: stored.requestUsername ?? null,
          command: stored.info.conditionScript,
          // The owning session's own cwd, same as `run_process`'s default
          // -- previously omitted, so the condition script ran with the
          // SERVER process's own cwd instead. `undefined`
          // when the session cannot be resolved, matching `spawnAsUser`'s
          // own "no cwd override" default.
          cwd: session?.locationPath,
          // Run in its own process group so a cancelled check
          // (suspend / delete / a newer check superseding this one) can
          // terminate the WHOLE tree, not just this top-level process --
          // a backgrounded grandchild (`sleep 300 &`) would otherwise
          // survive cancellation.
          newProcessGroup: true,
        },
        context,
        spawnUnlessRemoved,
        this.spawnCallerCommandDeps,
      );

      // Guard B: `spawnCallerCommand` itself awaited the ASRT sandbox-prep
      // materials before actually spawning -- the SAME staleness hazard as
      // Guard A, now around a process that already exists. A stale result
      // must not be left running unsupervised, and must not be recorded:
      // kill the process (signal first, matching
      // `.claude/rules/elevation-helpers.md`'s "signal first, then close"
      // ordering) and close its stdin via `endStdinSafely`, but never
      // touch `stored.currentProcess` or any other field on the (now
      // stale, or altogether different) record.
      if (!this.isCurrentCheck(wakeupId, stored, epoch)) {
        subprocess.kill();
        endStdinSafely(stdin);
        return;
      }

      // Close stdin immediately so condition scripts that read from it
      // (e.g. `read`, an interactive prompt, a stray `sudo` password
      // prompt) get EOF instead of blocking forever. `spawnAsUser` always
      // pipes stdin (it is the shared elevation primitive consumed by
      // long-lived callers like `run_process` that DO write to it), but
      // conditional wakeups never produce input -- exit code is the sole
      // signal. Without this `end()`, a script that reads stdin would
      // stall, `subprocess.exited` would never resolve, and every
      // subsequent interval tick would short-circuit on the `checking`
      // flag, silently disabling the wakeup.
      stdin.end();

      const record: CurrentProcessRecord = {
        subprocess,
        ownsProcessGroup: ownsProcessGroup === true,
        elevatedGroup: elevatedGroup === true,
        username: stored.requestUsername ?? null,
        wrapperExited: false,
      };
      stored.currentProcess = record;
      // Registered before the drains below: a background child can hold the
      // pipes open long after the wrapper itself has exited.
      const markWrapperExited = (): void => {
        record.wrapperExited = true;
      };
      void subprocess.exited.then(markWrapperExited, markWrapperExited);

      stored.info.lastCheckedAt = new Date().toISOString();
      stored.info.checkCount += 1;

      logger.debug(
        { wakeupId, checkCount: stored.info.checkCount },
        'Checking condition'
      );

      // `spawnAsUser` always pipes stdout/stderr (it is the shared elevation
      // primitive consumed by both one-shot and long-lived callers). The
      // prior `Bun.spawn(..., { stdout: 'ignore', stderr: 'ignore' })`
      // invocation redirected to /dev/null; here we instead drain both
      // streams incrementally and concurrently with the exit await so a
      // script that writes more than one pipe buffer (typ. 64KB on Linux)
      // cannot block. Chunks are read and discarded as they arrive -- exit
      // code is the sole signal for conditional wakeups, and accumulating
      // the full stream into memory (e.g. via `new Response(...).text()`)
      // would defeat the unbounded-output protection.
      const drainStdout = drainAndDiscard(subprocess.stdout);
      const drainStderr = drainAndDiscard(subprocess.stderr);

      const [exitCode] = await Promise.all([
        subprocess.exited,
        drainStdout,
        drainStderr,
      ]);

      // A suspend happened while this check was in flight: its process was
      // killed and the result (even exit 0 from a race) is not a verdict.
      // The status check catches a LATE exit-0 that arrives after the
      // wakeup already completed via cancel/timeout on this SAME epoch
      // (e.g. a timeout fired and `completeWakeup` ran between the
      // `Promise.all` above resolving and this check) -- `stored.info`
      // mutates in place even after `completeWakeup` removes the record
      // from `this.wakeups`, so this closed-over `stored` still sees it.
      if (stored.epoch !== epoch || stored.info.status !== 'running') {
        return;
      }

      // Clear the current process reference since it's complete. On the
      // direct branch, also confirm the WHOLE process group is actually gone,
      // not just the leader -- a condition script that backgrounded a child before
      // exiting itself (e.g. `sleep 300 &`) would otherwise survive
      // indefinitely, since a natural exit of the leader alone was
      // previously treated as "nothing more to do". Reuses the SAME
      // group-verification-and-terminate pass cancellation uses
      // (`terminateProcessTree`), fire-and-forget like `killCurrentProcess`
      // (so a slow/unconfirmed group does not block this check's own
      // completion) and tracked on `pendingTermination` so a later cleanup
      // path can still await it.
      //
      // Elevated branch: the pgid is found by walking the wrapper's children,
      // and the wrapper has exited, so there is nothing to discover. The
      // group is left unverified.
      const finishedRecord = stored.currentProcess;
      stored.currentProcess = undefined;
      if (finishedRecord?.elevatedGroup) {
        // Debug, not warn: this happens on every poll.
        logger.debug(
          { wakeupId, username: finishedRecord.username },
          'Condition check process group not verified after a natural exit under elevation',
        );
        this.trackTermination(
          wakeupId,
          stored,
          Promise.resolve(true),
          'Error verifying condition check process tree after a natural exit',
        );
      } else if (finishedRecord) {
        this.trackTermination(
          wakeupId,
          stored,
          this.terminateProcessTree(wakeupId, finishedRecord),
          'Error verifying condition check process tree after a natural exit',
        );
      }

      if (exitCode === 0) {
        // Condition is true - complete and notify
        await this.completeWakeup(wakeupId, 'completed_true');
      }
      // For non-zero exit, just continue silent polling
    } catch (error) {
      if (error instanceof WorkerRemovedBeforeSpawnError) {
        if (this.wakeups.get(wakeupId) === stored) {
          await this.removeWakeupOfRemovedWorker(wakeupId, stored);
        }
        return;
      }
      // The Bash permission gate refused this check's conditionScript (a
      // matched deny/ask rule, or an unresolved settings.json policy), OR
      // the ASRT OS-level sandbox wrap could not be prepared
      // (`SandboxPreparationError` -- a host-misconfiguration failure such
      // as `ASRT_CLI_PATH` being absent, see
      // `docs/design/embedded-agent-os-sandbox.md`) -- terminate the
      // wakeup rather than leave it silently polling against a refusal
      // that will not change on its own. Every other error keeps the
      // pre-existing log-and-continue behavior.
      if (
        error instanceof BashPermissionDeniedError ||
        error instanceof BashPolicyUnresolvedError ||
        error instanceof SandboxPreparationError
      ) {
        // A suspend happened while `resolveCallerContext`/`spawnCallerCommand`
        // was in flight (both awaited above): `stored.epoch` was bumped and
        // this refusal is not a verdict for the CURRENT epoch -- same
        // staleness hazard the success path already guards against just
        // above (`stored.epoch !== epoch`). Without this guard, a check that
        // the caller only meant to SUSPEND would be permanently blocked and
        // deleted instead. The status half mirrors the success path's OWN
        // status check: a late refusal can also arrive after this SAME
        // epoch's wakeup already left 'running' via a timeout or deletion
        // that raced ahead of this refusal, and that completion must not be
        // overwritten either.
        if (stored.epoch === epoch && stored.info.status === 'running') {
          await this.completeWakeupBlocked(wakeupId, error);
        }
        return;
      }
      logger.warn(
        { wakeupId, error: error instanceof Error ? error.message : 'Unknown error' },
        'Error checking condition'
      );
    } finally {
      // Reset checking flag regardless of success or failure
      const stored = this.wakeups.get(wakeupId);
      if (stored && stored.epoch === epoch) {
        stored.checking = false;
      }
    }
  }

  /**
   * Whether `stored` is still the running wakeup a check of `epoch` began on.
   * Looked up by id: a deleted wakeup's record stays reachable by reference.
   */
  private isCurrentCheck(wakeupId: string, stored: StoredWakeup, epoch: number): boolean {
    return this.wakeups.get(wakeupId) === stored && stored.info.status === 'running' && stored.epoch === epoch;
  }

  private isWorkerRemoved(stored: StoredWakeup): boolean {
    const { sessionId, workerId } = stored.info;
    return this.sessionManager?.isWorkerRemovedFromLiveSession(sessionId, workerId) ?? false;
  }

  /** Whether the session is being paused, deleted or converted. */
  private isSessionLeaving(sessionId: string): boolean {
    const sessions = this.sessionManager;
    if (!sessions) return false;
    return sessions.isPausing(sessionId) || sessions.isDeleting(sessionId) || sessions.isConverting(sessionId);
  }

  /**
   * A missing folder counts only while its parent can be seen: without the
   * parent, a disk may simply not be mounted.
   */
  private async isFolderMissing(folder: string): Promise<boolean> {
    if ((await this.checkFolder(folder)).outcome !== 'missing') return false;
    return (await this.checkFolder(path.dirname(folder))).outcome === 'ok';
  }

  /** There is nobody left to tell, so no notification is sent. */
  private async removeWakeupOfRemovedWorker(wakeupId: string, stored: StoredWakeup): Promise<void> {
    const { sessionId, workerId } = stored.info;
    logger.warn({ wakeupId, sessionId, workerId }, 'Worker of a conditional wakeup was removed; deleting the wakeup');
    stored.info.status = 'cancelled';
    const cleanup = this.detachWakeup(wakeupId, stored);
    await Promise.all([this.deleteRow(wakeupId), cleanup]);
  }

  private async completeWakeupWithoutFolder(wakeupId: string, stored: StoredWakeup): Promise<void> {
    stored.info.status = 'completed_blocked';
    await this.finishWakeup(wakeupId, stored, MISSING_FOLDER_WAKEUP_MESSAGE);
    logger.info({ wakeupId }, 'Conditional wakeup cancelled: the session working directory is missing');
  }

  private async handleTimeout(wakeupId: string): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (!stored || stored.info.status !== 'running') {
      return;
    }

    logger.info({ wakeupId }, 'Conditional wakeup timed out');
    await this.completeWakeup(wakeupId, 'completed_timeout');
  }

  private async completeWakeup(
    wakeupId: string,
    status: 'completed_true' | 'completed_timeout'
  ): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (!stored) {
      return;
    }

    stored.info.status = status;

    // Determine the message to send
    let message: string;
    if (status === 'completed_true') {
      message = stored.info.onTrueMessage;
    } else {
      message = stored.info.onTimeoutMessage ||
        `Conditional wakeup timed out after ${stored.info.timeoutSeconds}s`;
    }

    await this.finishWakeup(wakeupId, stored, message);
  }

  /**
   * Leave the map at once (so nothing completes twice). The returned promise
   * settles when the process tree cleanup does.
   */
  private detachWakeup(wakeupId: string, stored: StoredWakeup): Promise<void> {
    const cleanup = this.cleanupWakeupResources(wakeupId, stored);
    this.wakeups.delete(wakeupId);
    const draining = { sessionId: stored.info.sessionId, done: cleanup };
    this.draining.add(draining);
    void cleanup.finally(() => this.draining.delete(draining));
    this.countChanged(stored.info.sessionId);
    return cleanup;
  }

  /** Detach, record the notification, and only then delete the row. */
  private async finishWakeup(wakeupId: string, stored: StoredWakeup, notificationMessage: string): Promise<void> {
    const cleanup = this.detachWakeup(wakeupId, stored);

    const outcome = await this.deliver({ ...stored.info, notificationMessage });
    if (outcome !== 'retry') {
      await this.deleteRow(wakeupId);
    }
    await cleanup;
  }

  /**
   * Terminate a wakeup whose `conditionScript` was refused before (or
   * instead of) running: `error` is a `BashPermissionDeniedError` (a
   * matched `deny`/`ask` rule), a `BashPolicyUnresolvedError` (the
   * settings.json policy could not be resolved), or a
   * `SandboxPreparationError` (the ASRT OS-level sandbox wrap could not be
   * prepared). All three messages are safe to surface verbatim as the
   * notification text -- see each error class's own doc comment in
   * `caller-command-execution.ts` for why. The follow-up guidance sentence
   * branches on the error's category: a `SandboxPreparationError` is a
   * host-level sandbox misconfiguration that no Bash permission policy
   * change can fix, so pointing the caller at "your Bash permission
   * policy" would send them to the wrong place to resolve it. Mirrors
   * `completeWakeup`'s notify-then-teardown shape, but never sends
   * `onTrueMessage` / `onTimeoutMessage`: this is neither a true-condition
   * nor a timeout completion.
   */
  private async completeWakeupBlocked(
    wakeupId: string,
    error: BashPermissionDeniedError | BashPolicyUnresolvedError | SandboxPreparationError,
  ): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (!stored) {
      return;
    }

    stored.info.status = 'completed_blocked';

    const guidance =
      error instanceof SandboxPreparationError
        ? "Fix this agent's OS-level sandbox configuration, then create a new conditional wakeup."
        : 'Create a new conditional wakeup once your Bash permission policy allows this command.';
    const notificationMessage = `Conditional wakeup cancelled: ${error.message} ${guidance}`;

    await this.finishWakeup(wakeupId, stored, notificationMessage);

    logger.info({ wakeupId, errorName: error.name }, 'Conditional wakeup blocked by Bash permission gate');
  }

  private async cleanupWakeup(
    wakeupId: string,
    status: ConditionalWakeupInfo['status']
  ): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (stored) {
      stored.info.status = status;
      await this.cleanupWakeupResources(wakeupId, stored);
      this.wakeups.delete(wakeupId);
      this.countChanged(stored.info.sessionId);
    }
  }

  /**
   * Clears the interval/timeout bookkeeping, then confirms this wakeup's
   * condition-check process TREE has fully terminated before returning --
   * the delete paths (`cleanupWakeup` and so `deleteWakeup` /
   * `deleteWakeupsBySession` / `disposeAll`) must not leave a surviving
   * tree unsupervised just because this method returned.
   *
   * If a suspend already fired `killCurrentProcess` for this wakeup
   * (`stored.pendingTermination` set, `stored.currentProcess` already
   * cleared), awaits THAT SAME in-flight termination rather than
   * re-signalling an already-signalled tree. Otherwise fires a fresh
   * termination now. A `false` result (not confirmed within
   * `processTreeTerminationBoundMs`) is logged loudly but cleanup still
   * proceeds -- there is no "abort" semantics here, only for the
   * session-ownership-conversion pre-commit path (a separate phase).
   */
  private async cleanupWakeupResources(wakeupId: string, stored: StoredWakeup): Promise<void> {
    // Clear the interval
    clearInterval(stored.handle);

    // Clear the timeout if exists
    if (stored.timeoutHandle) {
      clearTimeout(stored.timeoutHandle);
      stored.timeoutHandle = undefined;
    }

    // Kill any running process (no-op if nothing is running; sets
    // `stored.pendingTermination` fresh if it does fire).
    this.killCurrentProcess(wakeupId, stored);

    const confirmed = await (stored.pendingTermination ?? Promise.resolve(true));
    if (!confirmed) {
      logger.warn(
        { wakeupId },
        'Condition check process tree was not confirmed terminated within the bound; proceeding with cleanup regardless',
      );
    }
  }

}

/**
 * Whether a persisted row describes a wakeup that can be armed. A wakeup with a
 * timeout has exactly one of the two timeout columns set; one without has neither.
 */
function isRestorable(record: ConditionalWakeupRecord): boolean {
  const { intervalSeconds, timeoutSeconds, timeoutDeadlineAt, timeoutRemainingMs, createdAt } = record;
  if (!(intervalSeconds >= MIN_INTERVAL_SECONDS && intervalSeconds <= MAX_INTERVAL_SECONDS)) return false;
  if (Number.isNaN(Date.parse(createdAt))) return false;
  if (timeoutDeadlineAt !== null && Number.isNaN(Date.parse(timeoutDeadlineAt))) return false;
  if (timeoutRemainingMs !== null && !Number.isFinite(timeoutRemainingMs)) return false;
  const columnsSet = [timeoutDeadlineAt, timeoutRemainingMs].filter((value) => value !== null).length;
  return columnsSet === (timeoutSeconds === null ? 0 : 1);
}
