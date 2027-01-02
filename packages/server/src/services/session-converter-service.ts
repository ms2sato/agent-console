/**
 * Service responsible for converting between internal, persisted, and public session formats.
 * Extracted from SessionManager to separate data mapping from session lifecycle management.
 */

import type {
  Session,
  WorktreeSession,
  QuickSession,
  Worker,
  SessionActivationState,
  EmbeddedAgentDefinition,
  PrepareForConversion,
} from '@agent-console/shared';
import { resolveEffectiveContextWindow } from './embedded-agent-context-window.js';
import {
  resolveEffectiveModelParams,
  hasEmbeddedAgentParameterOverride,
} from './embedded-agent-model-params.js';
import { toPublicTerminalAgentModelParams } from './terminal-agent-model-params.js';
import type {
  PersistedSession,
  PersistedWorker,
} from '../repositories/persisted-types.js';
import type {
  InternalWorker,
  InternalAgentWorker,
  InternalTerminalWorker,
} from './worker-types.js';
import type { InternalSession } from './internal-types.js';
import type { UsernameLookup } from './username-lookup.js';

/**
 * Minimum repository view needed by the converter to attach
 * `repositoryName` and `isMainWorktree` to public session objects.
 */
export interface RepositoryDisplayLookup {
  getRepositoryDisplayInfo(repositoryId: string): { name: string; path: string } | undefined;
}

/**
 * Minimum view of SharedAccountRegistry needed by the converter to derive
 * `Session.isShared`. Decoupled as an interface so tests can inject a stub
 * without instantiating a real registry.
 */
export interface SharedAccountLookup {
  isSharedUserId(userId: string): boolean;
}

/**
 * Dependencies injected into SessionConverterService.
 */
export interface SessionConverterDeps {
  repositoryDisplayLookup: RepositoryDisplayLookup;
  sharedAccountLookup: SharedAccountLookup;
  /**
   * Sync username lookup used to populate `Session.createdByUsername`. See
   * `username-lookup.ts` for the contract and priming strategy. Callers
   * that don't need the field (e.g. unit tests) can pass
   * `NULL_USERNAME_LOOKUP`.
   */
  usernameLookup: UsernameLookup;
  toPublicWorker: (worker: InternalWorker) => Worker;
  toPersistedWorker: (worker: InternalWorker) => PersistedWorker;
  getServerPid: () => number | null;
  /** Whether this server has begun to stop; absent in unit tests, meaning it has not. */
  isServerStopping?: () => boolean;
  /** The session's `prepareForConversion`; absent in unit tests, meaning none. */
  getPrepareForConversion?: (sessionId: string) => PrepareForConversion | null;
  /** Absent in unit tests, meaning no session is managed. */
  isManagedSession?: IsManagedSession;
  /**
   * Definition lookup for embedded-agent wire conversions (#1556).
   * Optional, matching `WorkerManager`'s `getEmbeddedAgentFn` test-seam
   * pattern -- existing deps object literals in tests need no change.
   */
  getEmbeddedAgent?: (id: string) => EmbeddedAgentDefinition | undefined;
}

/** Whether the session is one the server's bootstrap config declares. */
export type IsManagedSession = (sessionId: string) => boolean;

/** Re-export so tests can reference the same type the service expects. */
export type { RepositoryDisplayLookup as SessionConverterRepositoryLookup };

/** `worker` as persisted with no process id. */
export function withoutPid(worker: PersistedWorker): PersistedWorker {
  return worker.type === 'git-diff' || worker.type === 'file-viewer' ? worker : { ...worker, pid: null };
}

export class SessionConverterService {
  private readonly deps: SessionConverterDeps;

  constructor(deps: SessionConverterDeps) {
    this.deps = deps;
  }

  /**
   * Compute the activation state of a session based on its workers' PTY state.
   * A session is 'running' if at least one PTY worker has an active PTY.
   * A session is 'hibernated' if all PTY workers have no PTY (after server restart).
   * Sessions with no PTY workers (only git-diff) are considered 'running'.
   */
  /**
   * Derive `Session.isShared` from `createdBy`. Returns `false` (not
   * undefined / null) for legacy sessions whose `createdBy` is missing,
   * matching the AC's boundary requirement that the field is always a
   * concrete boolean on the wire. The set of shared-account user-ids is
   * never exposed to clients — this method is the only public surface
   * that consumes the registry's `isSharedUserId` predicate.
   */
  private deriveIsShared(createdBy: string | null | undefined): boolean {
    if (createdBy == null) return false;
    return this.deps.sharedAccountLookup.isSharedUserId(createdBy);
  }

  /**
   * A shared session has nothing left to prepare for. Its entry still exists
   * between the commit of a conversion and the conversion's return.
   */
  private derivePrepareForConversion(sessionId: string, createdBy: string | null | undefined): PrepareForConversion | null {
    if (this.deriveIsShared(createdBy)) return null;
    return this.deps.getPrepareForConversion?.(sessionId) ?? null;
  }

  /**
   * Derive `Session.createdByUsername` from `createdBy` via the injected
   * `UsernameLookup`. Returns `null` (not `undefined`) when:
   * - `createdBy` is undefined (legacy session predating user-id tracking)
   * - the cache has no entry for the userId (deleted user, or not yet primed)
   *
   * The field is always populated (regardless of AUTH_MODE) for the same
   * reason `isShared` always is: a cheap in-memory lookup keeps the
   * boundary contract simple. Client renders are mode-conditional; the
   * server stays mode-agnostic.
   */
  private deriveCreatedByUsername(createdBy: string | null | undefined): string | null {
    if (createdBy == null) return null;
    return this.deps.usernameLookup.getUsername(createdBy);
  }

  /** `managedByConfig` is only ever `true`; other sessions carry no such field. */
  private deriveManagedByConfig(sessionId: string): { managedByConfig?: true } {
    return this.deps.isManagedSession?.(sessionId) ? { managedByConfig: true } : {};
  }

  computeActivationState(session: InternalSession): SessionActivationState {
    const ptyWorkers = Array.from(session.workers.values()).filter(
      (w): w is InternalAgentWorker | InternalTerminalWorker =>
        w.type === 'agent' || w.type === 'terminal'
    );
    if (ptyWorkers.length === 0) return 'running';
    const hasActivePty = ptyWorkers.some((w) => w.pty !== null);
    return hasActivePty ? 'running' : 'hibernated';
  }

  /**
   * Convert an internal session to persisted format using the current server PID.
   */
  toPersistedSession(session: InternalSession): PersistedSession {
    return this.toPersistedSessionWithServerPid(session, this.deps.getServerPid());
  }

  /**
   * Convert an internal session to persisted format with a specific serverPid.
   * Used by pauseSession to save with serverPid = null.
   *
   * Once the server has begun to stop, no process id is persisted whatever is
   * asked for: the processes end with the server, and every save of a live
   * session takes its shape from here, so none can write an id back.
   */
  toPersistedSessionWithServerPid(session: InternalSession, serverPid: number | null): PersistedSession {
    // session.workers is the source of truth (all workers loaded on init)
    const stopping = this.deps.isServerStopping?.() ?? false;
    const workers: PersistedWorker[] = Array.from(session.workers.values()).map((w) => {
      const worker = this.deps.toPersistedWorker(w);
      return stopping ? withoutPid(worker) : worker;
    });

    const base = {
      id: session.id,
      locationPath: session.locationPath,
      serverPid: stopping ? null : serverPid,
      createdAt: session.createdAt,
      workers,
      initialPrompt: session.initialPrompt,
      initialPromptDelivered: session.initialPromptDelivered,
      title: session.title,
      parentSessionId: session.parentSessionId,
      parentWorkerId: session.parentWorkerId,
      createdBy: session.createdBy,
      initiatedBy: session.initiatedBy,
      dataScope: session.dataScope,
      dataScopeSlug: session.dataScopeSlug,
      recoveryState: session.recoveryState,
      orphanedAt: session.orphanedAt,
      orphanedReason: session.orphanedReason,
    };

    return session.type === 'worktree'
      ? { ...base, type: 'worktree', repositoryId: session.repositoryId, worktreeId: session.worktreeId }
      : { ...base, type: 'quick' };
  }

  /**
   * Convert an internal session to public Session format for API responses.
   */
  toPublicSession(session: InternalSession): Session {
    // session.workers is the source of truth (all workers loaded on init)
    const workers = Array.from(session.workers.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(w => this.deps.toPublicWorker(w));

    const base = {
      id: session.id,
      locationPath: session.locationPath,
      status: session.status,
      activationState: this.computeActivationState(session),
      createdAt: session.createdAt,
      workers,
      initialPrompt: session.initialPrompt,
      initialPromptDelivered: session.initialPromptDelivered,
      title: session.title,
      parentSessionId: session.parentSessionId,
      parentWorkerId: session.parentWorkerId,
      createdBy: session.createdBy,
      createdByUsername: this.deriveCreatedByUsername(session.createdBy),
      initiatedBy: session.initiatedBy,
      isShared: this.deriveIsShared(session.createdBy),
      recoveryState: session.recoveryState ?? 'healthy',
      prepareForConversion: this.derivePrepareForConversion(session.id, session.createdBy),
      ...this.deriveManagedByConfig(session.id),
    };

    if (session.type === 'worktree') {
      const repository = this.deps.repositoryDisplayLookup.getRepositoryDisplayInfo(session.repositoryId);

      const worktreeSession: WorktreeSession = {
        ...base,
        type: 'worktree',
        repositoryId: session.repositoryId,
        repositoryName: repository?.name ?? 'Unknown',
        worktreeId: session.worktreeId,
        isMainWorktree: repository?.path === session.locationPath,
      };
      return worktreeSession;
    }

    const quickSession: QuickSession = { ...base, type: 'quick' };
    return quickSession;
  }

  /**
   * Convert a persisted session to public Session format.
   * Used for paused sessions that aren't in memory.
   */
  persistedToPublicSession(p: PersistedSession): Session {
    const workers: Worker[] = p.workers.map((w) => {
      if (w.type === 'agent') {
        return {
          id: w.id,
          type: 'agent' as const,
          name: w.name,
          agentId: w.agentId,
          createdAt: w.createdAt,
          activated: false, // Paused sessions have no active PTY
          ...toPublicTerminalAgentModelParams(w),
        };
      } else if (w.type === 'terminal') {
        return {
          id: w.id,
          type: 'terminal' as const,
          name: w.name,
          createdAt: w.createdAt,
          activated: false, // Paused sessions have no active PTY
        };
      } else if (w.type === 'git-diff') {
        return {
          id: w.id,
          type: 'git-diff' as const,
          name: w.name,
          createdAt: w.createdAt,
          baseCommit: w.baseCommit,
        };
      } else if (w.type === 'file-viewer') {
        return {
          id: w.id,
          type: 'file-viewer' as const,
          name: w.name,
          createdAt: w.createdAt,
        };
      } else if (w.type === 'embedded-agent') {
        const definition = (this.deps.getEmbeddedAgent ?? (() => undefined))(w.embeddedAgentId);
        // Effective model/effort resolved through the single writer. This
        // converter's definition lookup is optional, so `model` legitimately
        // comes back `undefined` here -- the wire's "UNKNOWN".
        const { model, reasoningEffort } = resolveEffectiveModelParams(definition, w);
        return {
          id: w.id,
          type: 'embedded-agent' as const,
          name: w.name,
          createdAt: w.createdAt,
          embeddedAgentId: w.embeddedAgentId,
          activated: false, // Paused sessions have no active subprocess
          autoCompaction: w.autoCompaction,
          contextWindowTokens: resolveEffectiveContextWindow(definition, w),
          model,
          reasoningEffort,
          hasParameterOverride: hasEmbeddedAgentParameterOverride(w),
        };
      } else {
        const _exhaustive: never = w;
        throw new Error(`Unknown worker type: ${(_exhaustive as PersistedWorker).type}`);
      }
    });

    const base = {
      id: p.id,
      locationPath: p.locationPath,
      status: 'active' as const, // Session exists, it's just paused
      activationState: 'hibernated' as const, // Paused sessions are always hibernated
      createdAt: p.createdAt,
      workers,
      initialPrompt: p.initialPrompt,
      initialPromptDelivered: p.initialPromptDelivered,
      title: p.title,
      pausedAt: p.pausedAt,
      parentSessionId: p.parentSessionId,
      parentWorkerId: p.parentWorkerId,
      createdBy: p.createdBy,
      createdByUsername: this.deriveCreatedByUsername(p.createdBy),
      initiatedBy: p.initiatedBy,
      isShared: this.deriveIsShared(p.createdBy),
      recoveryState: p.recoveryState ?? 'healthy',
      prepareForConversion: this.derivePrepareForConversion(p.id, p.createdBy),
      ...this.deriveManagedByConfig(p.id),
    };

    if (p.type === 'worktree') {
      const repository = this.deps.repositoryDisplayLookup.getRepositoryDisplayInfo(p.repositoryId);

      const worktreeSession: WorktreeSession = {
        ...base,
        type: 'worktree',
        repositoryId: p.repositoryId,
        repositoryName: repository?.name ?? 'Unknown',
        worktreeId: p.worktreeId,
        isMainWorktree: repository?.path === p.locationPath,
      };
      return worktreeSession;
    }

    const quickSession: QuickSession = { ...base, type: 'quick' };
    return quickSession;
  }
}
