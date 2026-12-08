import type { ConditionalWakeupInfo } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { spawnAsUser, type SpawnAsUserFn } from './privilege-elevation.js';
import {
  spawnCallerCommand,
  BashPermissionDeniedError,
  BashPolicyUnresolvedError,
  type CallerCommandContext,
  type CallerKind,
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
import { resolveSpawnUsername } from './resolve-spawn-username.js';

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
}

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

export const MIN_INTERVAL_SECONDS = 30;
export const MAX_INTERVAL_SECONDS = 86400;
export const MAX_WAKEUPS_PER_SESSION = 20;

interface StoredWakeup {
  info: ConditionalWakeupInfo;
  handle: ReturnType<typeof setInterval>;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  currentProcess?: {
    exited: Promise<number | null>;
    kill: () => void;
  };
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
  private onWakeup: (wakeup: ConditionalWakeupInfo) => void;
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
   * `UserRepository` used to resolve a session's `createdBy` (a user UUID)
   * to its OS username for Bash-permission-policy resolution -- the SAME
   * resolution `run_process`'s terminal-agent branch
   * performs via `resolveSpawnUsername`. `null` in single-user mode / test
   * constructions that omit it; `resolveSpawnUsername` already falls back
   * to the server process's own username in that case.
   */
  private userRepository: UserRepository | null;
  /**
   * DI seam for `resolveEmbeddedAgentSandboxConfig`, re-run
   * fresh on EVERY `checkCondition` call -- no caching, since the settings
   * a session's OS user can see may change between checks. Defaults to the
   * real implementation; tests inject a fake to avoid a real settings.json
   * read / real elevation.
   */
  private resolveEmbeddedAgentSandboxConfigFn: typeof resolveEmbeddedAgentSandboxConfig;

  constructor(
    onWakeup: (wakeup: ConditionalWakeupInfo) => void,
    spawnAsUserFn: SpawnAsUserFn = spawnAsUser,
    sessionManager?: ConditionalWakeupSessionManager,
    repositoryManager?: EmbeddedToolPolicyRepositoryManager,
    userRepository: UserRepository | null = null,
    resolveEmbeddedAgentSandboxConfigFn: typeof resolveEmbeddedAgentSandboxConfig = resolveEmbeddedAgentSandboxConfig,
  ) {
    this.onWakeup = onWakeup;
    this.spawnAsUserFn = spawnAsUserFn;
    this.sessionManager = sessionManager;
    this.repositoryManager = repositoryManager;
    this.userRepository = userRepository;
    this.resolveEmbeddedAgentSandboxConfigFn = resolveEmbeddedAgentSandboxConfigFn;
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
   */
  public async resolveCallerContext(
    sessionId: string,
    workerId: string,
    session: ConditionalWakeupSession | undefined,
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
        const spawnUsername = await resolveSpawnUsername(session.createdBy, this.userRepository);
        const resolvedSandboxConfig = await this.resolveEmbeddedAgentSandboxConfigFn({
          username: spawnUsername,
          projectPath: session.locationPath,
        });
        sandboxConfig = { status: 'resolved', config: resolvedSandboxConfig };
        bashRules = resolvedSandboxConfig.bashRules;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(
          { sessionId, workerId, err: error },
          'Failed to resolve Bash permission rules for a conditional wakeup; refusing the check',
        );
        sandboxConfig = { status: 'unresolved', reason };
        bashRules = 'unresolved';
      }
    }

    return {
      callerKind,
      originSessionId: sessionId,
      isDesignatedOrchestrator,
      sandboxConfig,
      bashRules,
    };
  }

  createWakeup(params: {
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
  }): ConditionalWakeupInfo {
    const {
      sessionId,
      workerId,
      intervalSeconds,
      conditionScript,
      onTrueMessage,
      timeoutSeconds,
      onTimeoutMessage,
      requestUsername,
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

    const sessionWakeupCount = this.listWakeups(sessionId).filter(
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

    const handle = setInterval(() => {
      this.checkCondition(id);
    }, intervalSeconds * 1000);

    const stored: StoredWakeup = { info, handle, checking: false, epoch: 0, requestUsername };

    // Set up timeout if specified
    if (timeoutSeconds) {
      const timeoutHandle = setTimeout(() => {
        this.handleTimeout(id);
      }, timeoutSeconds * 1000);
      stored.timeoutHandle = timeoutHandle;
      stored.timeoutDeadlineMs = Date.now() + timeoutSeconds * 1000;
    }

    this.wakeups.set(id, stored);

    logger.info(
      { wakeupId: id, sessionId, workerId, intervalSeconds, timeoutSeconds },
      'Conditional wakeup created'
    );

    return { ...info };
  }

  deleteWakeup(wakeupId: string): boolean {
    const stored = this.wakeups.get(wakeupId);
    if (!stored) {
      return false;
    }

    this.cleanupWakeup(wakeupId, 'cancelled');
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

  deleteWakeupsBySession(sessionId: string): number {
    const idsToDelete = Array.from(this.wakeups.entries())
      .filter(([, stored]) => stored.info.sessionId === sessionId)
      .map(([id]) => id);

    for (const id of idsToDelete) {
      this.cleanupWakeup(id, 'cancelled');
    }
    if (idsToDelete.length > 0) {
      logger.info({ sessionId, count: idsToDelete.length }, 'Deleted wakeups for session');
    }
    return idsToDelete.length;
  }

  disposeAll(): void {
    const count = this.wakeups.size;
    const idsToDelete = Array.from(this.wakeups.keys());
    for (const id of idsToDelete) {
      this.cleanupWakeup(id, 'cancelled');
    }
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
      const at = new Date(now).toISOString();
      stored.suspended = { at, timeoutRemainingMs };
      stored.info.status = 'suspended';
      stored.info.suspendedAt = at;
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
    const resumedIds: string[] = [];
    for (const [wakeupId, stored] of this.wakeups) {
      if (stored.info.sessionId !== sessionId || stored.info.status !== 'suspended') {
        continue;
      }
      const timeoutRemainingMs = stored.suspended?.timeoutRemainingMs;
      stored.suspended = undefined;
      delete stored.info.suspendedAt;
      stored.info.status = 'running';
      stored.handle = setInterval(() => {
        this.checkCondition(wakeupId);
      }, stored.info.intervalSeconds * 1000);
      if (timeoutRemainingMs !== undefined) {
        stored.timeoutDeadlineMs = Date.now() + timeoutRemainingMs;
        stored.timeoutHandle = setTimeout(() => {
          this.handleTimeout(wakeupId);
        }, timeoutRemainingMs);
      }
      resumedIds.push(wakeupId);
    }
    if (resumedIds.length > 0) {
      logger.info({ sessionId, count: resumedIds.length }, 'Resumed wakeups for session');
    }
    for (const wakeupId of resumedIds) {
      void this.checkCondition(wakeupId);
    }
    return resumedIds.length;
  }

  private killCurrentProcess(wakeupId: string, stored: StoredWakeup): void {
    if (!stored.currentProcess) {
      return;
    }
    try {
      stored.currentProcess.kill();
    } catch (error) {
      logger.warn(
        { wakeupId, error: error instanceof Error ? error.message : 'Unknown error' },
        'Error killing condition check process'
      );
    }
    stored.currentProcess = undefined;
  }

  private async checkCondition(wakeupId: string): Promise<void> {
    const stored = this.wakeups.get(wakeupId);
    if (!stored || stored.info.status !== 'running') {
      return;
    }

    // Prevent race condition: skip if already checking
    if (stored.checking) {
      return;
    }

    stored.checking = true;
    const epoch = stored.epoch;

    try {
      // Cancel any existing process
      if (stored.currentProcess) {
        stored.currentProcess.kill();
      }

      // Fetched fresh on every check (no caching) from the LIVE session --
      // both for `resolveCallerContext`'s Bash-permission-policy
      // resolution AND for `cwd` below. `undefined` when the
      // session cannot be resolved (deleted mid-flight, or an unknown id);
      // `resolveCallerContext` treats that as a fail-closed "unresolved"
      // policy rather than the earlier "no policy" placeholder.
      const session = this.sessionManager?.getSession(stored.info.sessionId);

      // Route the condition-script spawn through the caller-command gateway
      // which in turn calls `spawnAsUser` so multi-user mode
      // elevates the child to the requesting OS user. When
      // `requestUsername` is null/undefined or `AUTH_MODE !== 'multi-user'`,
      // the helper bypasses elevation and spawns `sh -c <script>` directly.
      const context = await this.resolveCallerContext(stored.info.sessionId, stored.info.workerId, session);
      const { subprocess, stdin } = await spawnCallerCommand(
        {
          username: stored.requestUsername ?? null,
          command: stored.info.conditionScript,
          // The owning session's own cwd, same as `run_process`'s default
          // -- previously omitted, so the condition script ran with the
          // SERVER process's own cwd instead. `undefined`
          // when the session cannot be resolved, matching `spawnAsUser`'s
          // own "no cwd override" default.
          cwd: session?.locationPath,
        },
        context,
        this.spawnAsUserFn,
      );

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

      stored.currentProcess = subprocess;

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
      if (stored.epoch !== epoch) {
        return;
      }

      // Clear the current process reference since it's complete
      stored.currentProcess = undefined;

      if (exitCode === 0) {
        // Condition is true - complete and notify
        this.completeWakeup(wakeupId, 'completed_true');
      }
      // For non-zero exit, just continue silent polling
    } catch (error) {
      // The Bash permission gate refused this check's conditionScript (a
      // matched deny/ask rule, or an unresolved settings.json policy) --
      // terminate the wakeup rather than leave it silently polling against
      // a refusal that will not change on its own. Every
      // other error keeps the pre-existing log-and-continue behavior.
      if (error instanceof BashPermissionDeniedError || error instanceof BashPolicyUnresolvedError) {
        // A suspend happened while `resolveCallerContext`/`spawnCallerCommand`
        // was in flight (both awaited above): `stored.epoch` was bumped and
        // this refusal is not a verdict for the CURRENT epoch -- same
        // staleness hazard the success path already guards against just
        // above (`stored.epoch !== epoch`). Without this guard, a check that
        // the caller only meant to SUSPEND would be permanently blocked and
        // deleted instead.
        if (stored.epoch === epoch) {
          this.completeWakeupBlocked(wakeupId, error);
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

  private handleTimeout(wakeupId: string): void {
    const stored = this.wakeups.get(wakeupId);
    if (!stored || stored.info.status !== 'running') {
      return;
    }

    logger.info({ wakeupId }, 'Conditional wakeup timed out');
    this.completeWakeup(wakeupId, 'completed_timeout');
  }

  private completeWakeup(
    wakeupId: string,
    status: 'completed_true' | 'completed_timeout'
  ): void {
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

    const notificationInfo = {
      ...stored.info,
      notificationMessage: message
    };

    // Send the notification
    this.onWakeup(notificationInfo);

    // Clean up resources and remove the record
    this.cleanupWakeupResources(wakeupId);
    this.wakeups.delete(wakeupId);
  }

  /**
   * Terminate a wakeup whose `conditionScript` was refused by the Bash
   * permission gate: `error` is either a
   * `BashPermissionDeniedError` (a matched `deny`/`ask` rule) or a
   * `BashPolicyUnresolvedError` (the settings.json policy could not be
   * resolved). Both messages are safe to surface verbatim as the
   * notification text -- see each error class's own doc comment in
   * `caller-command-execution.ts` for why. Mirrors `completeWakeup`'s
   * notify-then-teardown shape, but never sends `onTrueMessage` /
   * `onTimeoutMessage`: this is neither a true-condition nor a timeout
   * completion.
   */
  private completeWakeupBlocked(
    wakeupId: string,
    error: BashPermissionDeniedError | BashPolicyUnresolvedError,
  ): void {
    const stored = this.wakeups.get(wakeupId);
    if (!stored) {
      return;
    }

    stored.info.status = 'completed_blocked';

    const notificationMessage =
      `Conditional wakeup cancelled: ${error.message} ` +
      'Create a new conditional wakeup once your Bash permission policy allows this command.';

    const notificationInfo = {
      ...stored.info,
      notificationMessage,
    };

    this.onWakeup(notificationInfo);

    this.cleanupWakeupResources(wakeupId);
    this.wakeups.delete(wakeupId);

    logger.info({ wakeupId, errorName: error.name }, 'Conditional wakeup blocked by Bash permission gate');
  }

  private cleanupWakeup(
    wakeupId: string,
    status: ConditionalWakeupInfo['status']
  ): void {
    const stored = this.wakeups.get(wakeupId);
    if (stored) {
      stored.info.status = status;
      this.cleanupWakeupResources(wakeupId);
      this.wakeups.delete(wakeupId);
    }
  }

  private cleanupWakeupResources(wakeupId: string): void {
    const stored = this.wakeups.get(wakeupId);
    if (!stored) {
      return;
    }

    // Clear the interval
    clearInterval(stored.handle);

    // Clear the timeout if exists
    if (stored.timeoutHandle) {
      clearTimeout(stored.timeoutHandle);
      stored.timeoutHandle = undefined;
    }

    // Kill any running process
    this.killCurrentProcess(wakeupId, stored);
  }
}
