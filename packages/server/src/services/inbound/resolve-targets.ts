import type { Repository, Session, InboundSystemEvent } from '@agent-console/shared';
import type { EventTarget } from './handlers.js';
import { canDeliverToAgentWorker } from './handlers.js';
import { getOrgRepoFromPath as getOrgRepoFromPathDefault, GitError } from '../../lib/git.js';
import { createLogger } from '../../lib/logger.js';

const logger = createLogger('resolve-targets');

export interface TargetResolverDependencies {
  getSessions: () => Session[];
  /**
   * Paused sessions (persisted, no owning server, not orphaned) as public
   * sessions. A paused session is a deferral target: the delivery seam stores
   * the notification for its resume digest. Orphaned sessions are excluded by
   * the source (the seam refuses them), and `getSessions()` never contains a
   * paused session.
   */
  getPausedSessions: () => Promise<Session[]>;
  getRepository: (repositoryId: string) => Repository | undefined;
  getAllRepositories: () => Repository[];
  getOrgRepoFromPath?: (path: string) => Promise<string | null>;
}

/**
 * Parse a comma-separated, case-insensitive trigger-label configuration
 * string into a normalized (lowercased, trimmed) set. Single writer: any
 * future consumer of `issueTriggerLabels` must call this rather than
 * re-splitting the string.
 */
export function parseTriggerLabels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
}

/** Does any of `eventLabels` match the repository's configured trigger labels? */
export function matchesAnyTriggerLabel(eventLabels: string[], triggerLabelsRaw: string | null | undefined): boolean {
  const configured = parseTriggerLabels(triggerLabelsRaw);
  if (configured.length === 0) return false; // vacuous-truth boundary: unset config never matches
  const normalizedEventLabels = eventLabels.map((l) => l.trim().toLowerCase());
  return normalizedEventLabels.some((l) => configured.includes(l));
}

/**
 * Determine if an error is expected (session doesn't match criteria) vs unexpected
 * (systemic issues like filesystem errors, git corruption).
 *
 * Expected errors are logged at debug level and processing continues.
 * Unexpected errors are logged at error level as they may indicate systemic issues.
 */
function isExpectedError(error: unknown): boolean {
  // GitError from git operations is expected - repository may not have
  // a remote configured, or path may be invalid
  return error instanceof GitError;
}

interface RoutableSessions {
  sessions: Session[];
  pausedIds: ReadonlySet<string>;
}

/**
 * The sessions an event can be routed through: live ones first, then paused
 * ones (de-duplicated by id; a session is never both). Paused sessions are
 * recognised by membership in `getPausedSessions()`, NOT by `activationState`,
 * which reads 'hibernated' for a paused session AND for a live session whose
 * workers have all exited -- only the former can receive a deferral.
 * Read once per `resolveTargets` call on the per-session + fallback path.
 */
async function collectRoutableSessions(
  deps: TargetResolverDependencies,
  repositoryName: string
): Promise<RoutableSessions> {
  const live = deps.getSessions();
  const liveIds = new Set(live.map((s) => s.id));
  // Defence-in-depth net for the paused provider as a whole failing (e.g. a
  // database error): continue with live sessions only so live routing stays
  // alive. The PRIMARY protection against a single malformed row is the
  // per-row isolation inside SessionManager.getAllPausedSessions; do not
  // remove this catch as redundant with it. Every routing path reads the
  // paused list through this helper, so this is the single place that
  // guards it.
  let pausedSessions: Session[];
  try {
    pausedSessions = await deps.getPausedSessions();
  } catch (error) {
    logger.error(
      { err: error, repositoryName },
      'Failed to load paused sessions for inbound routing; continuing with live sessions only'
    );
    pausedSessions = [];
  }
  // Orphaned sessions are refused by the delivery seam, so they are not
  // targets even if the source returns them.
  const paused = pausedSessions.filter(
    (s) => !liveIds.has(s.id) && s.recoveryState !== 'orphaned'
  );
  return { sessions: [...live, ...paused], pausedIds: new Set(paused.map((s) => s.id)) };
}

/** Live and running, or paused: the two states in which a delivery has somewhere to go. */
function isRoutableState(session: Session, pausedIds: ReadonlySet<string>): boolean {
  return pausedIds.has(session.id) || session.activationState === 'running';
}

export type OrchestratorSessionClassification =
  | { eligible: true; paused: boolean }
  | { eligible: false; reason: 'not-live' | 'not-running' | 'no-agent-worker' };

/**
 * Can a designated-Orchestrator session receive a delivery? Applies, in this
 * order: the session must be among the routable sessions, in a routable state
 * (live and running, or paused), and have an agent-shaped worker to deliver
 * to. The first failing check names the reason, so a session that is both not
 * running and has no agent worker reports 'not-running'. `paused` is
 * membership in `pausedIds`, the same test the routing paths use to decide a
 * deferral.
 */
export function classifyOrchestratorSession(
  sessionId: string,
  sessions: readonly Session[],
  pausedIds: ReadonlySet<string>
): OrchestratorSessionClassification {
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return { eligible: false, reason: 'not-live' };
  if (!isRoutableState(session, pausedIds)) return { eligible: false, reason: 'not-running' };
  if (!canDeliverToAgentWorker(session)) return { eligible: false, reason: 'no-agent-worker' };
  return { eligible: true, paused: pausedIds.has(sessionId) };
}

/**
 * Targets for an `external:message` event: every live or paused session in the
 * repository's designated-Orchestrator set, each as a `'match'` target (the
 * designated session is the sole intended recipient, not a fallback). Every
 * exclusion is logged at info with the repository and session ids; a paused
 * session is kept and logged as a deferral. Deduplicated by session id.
 * Takes the `routable` sessions already collected for the event so the paused
 * provider is read once per event.
 */
export function resolveOrchestratorSessionTargets(
  repository: Repository,
  routable: RoutableSessions
): EventTarget[] {
  const { sessions, pausedIds } = routable;
  const targets = new Map<string, EventTarget>();

  for (const orchestratorSessionId of repository.orchestratorSessionIds) {
    const classification = classifyOrchestratorSession(orchestratorSessionId, sessions, pausedIds);

    if (!classification.eligible) {
      switch (classification.reason) {
        case 'not-live':
          logger.info(
            { repositoryId: repository.id, orchestratorSessionId },
            'external:message event targets a repository whose designated orchestrator session is not a live session'
          );
          break;
        case 'not-running':
          logger.info(
            {
              repositoryId: repository.id,
              orchestratorSessionId,
              activationState: sessions.find((s) => s.id === orchestratorSessionId)?.activationState,
            },
            'external:message event targets a repository whose designated orchestrator session is not running'
          );
          break;
        case 'no-agent-worker':
          logger.info(
            { repositoryId: repository.id, orchestratorSessionId },
            'external:message event targets a repository whose designated orchestrator session has no agent worker to deliver to'
          );
          break;
        default: {
          const _exhaustive: never = classification.reason;
          throw new Error(`Unhandled classification reason: ${_exhaustive}`);
        }
      }
      continue;
    }

    if (classification.paused) {
      logger.info(
        { repositoryId: repository.id, orchestratorSessionId },
        'external:message event routed to a paused designated orchestrator session; delivery will be deferred to its resume digest'
      );
    }
    if (!targets.has(orchestratorSessionId)) {
      targets.set(orchestratorSessionId, { sessionId: orchestratorSessionId, provenance: 'match' });
    }
  }

  return [...targets.values()];
}

export async function resolveTargets(
  event: InboundSystemEvent,
  deps: TargetResolverDependencies
): Promise<EventTarget[]> {
  // `external:message` is addressed by repository id, not by remote name, so
  // it is routed before the repositoryName guard below.
  if (event.type === 'external:message') {
    const repo = event.metadata.targetRepositoryId ? deps.getRepository(event.metadata.targetRepositoryId) : undefined;
    if (!repo) return [];
    const routable = await collectRoutableSessions(deps, event.metadata.repositoryName ?? repo.id);
    return resolveOrchestratorSessionTargets(repo, routable);
  }

  const repositoryName = event.metadata.repositoryName;
  if (!repositoryName) {
    return [];
  }

  const getOrgRepoFromPath = deps.getOrgRepoFromPath ?? getOrgRepoFromPathDefault;

  // `issue:labeled` never fans out to the repository's active sessions --
  // it routes exclusively to whichever session is flagged as the
  // repository's designated Orchestrator. Handled as an early return so
  // the per-session loop below (every other event type) is untouched.
  if (event.type === 'issue:labeled') {
    return resolveIssueLabeledTargets(event, deps, repositoryName, getOrgRepoFromPath);
  }

  const routable = await collectRoutableSessions(deps, repositoryName);
  const { sessions, pausedIds } = routable;
  const targets: EventTarget[] = [];
  let hasLiveParentTarget = false;

  for (const session of sessions) {
    try {
      if (session.type !== 'worktree' || !session.repositoryId) continue;

      const repository = deps.getRepository(session.repositoryId);
      if (!repository) continue;

      // No person starts this read, so the server process runs it.
      const orgRepo = await getOrgRepoFromPath(repository.path);
      if (!orgRepo) continue;

      if (!isMatchingRepository(orgRepo, repositoryName)) {
        continue;
      }

      if (event.metadata.branch && session.worktreeId !== event.metadata.branch) {
        continue;
      }

      if (pausedIds.has(session.id)) {
        logger.info(
          { sessionId: session.id, repositoryName },
          'Inbound event matched a paused session; delivery will be deferred to its resume digest'
        );
      }
      targets.push({ sessionId: session.id, provenance: 'match' });

      // Also notify the parent session (e.g., orchestrator)
      if (session.parentSessionId) {
        targets.push({ sessionId: session.parentSessionId, provenance: 'parent' });

        // The fallback (below) must not fire merely because the parent
        // isn't the flag-holder -- it fires only when there is no LIVE
        // parent to deliver to at all (#1661 case 3: a dead/stale parent
        // pointer, most commonly left behind by an Orchestrator restart).
        const parentSession = sessions.find((s) => s.id === session.parentSessionId);
        if (parentSession && isRoutableState(parentSession, pausedIds) && canDeliverToAgentWorker(parentSession)) {
          hasLiveParentTarget = true;
        }
      }
    } catch (error) {
      // Distinguish between expected errors (session doesn't match criteria)
      // and unexpected errors (filesystem issues, git corruption, etc.)
      if (isExpectedError(error)) {
        // Expected errors: session doesn't match, logged at debug level
        logger.debug(
          { err: error, sessionId: session.id, repositoryName },
          'Session does not match criteria for inbound event'
        );
      } else {
        // Unexpected errors: may indicate systemic issues, logged at error level
        logger.error(
          { err: error, sessionId: session.id, repositoryName },
          'Unexpected error resolving target for session'
        );
      }
      // Continue processing remaining sessions regardless of error type
    }
  }

  // Shape C fallback (#1661): the three cases where the loop above resolves
  // to nobody or a dead session -- no matching session at all, a matching
  // session with no parent, or a matching session whose parent is not
  // live -- fall back to the repository's designated Orchestrator session,
  // subject to the same deliverability check `issue:labeled` routing uses.
  //
  // Deliberate non-case: `hasLiveParentTarget` is a SINGLE boolean across
  // the whole loop above, not a per-matched-session decision. On a
  // branch-less fan-out where multiple sessions match and at least one of
  // them already has a genuinely live+deliverable parent, no fallback
  // fires for the event at all -- even if some OTHER matched session in
  // the same fan-out has a dead or non-deliverable parent. Shape C's
  // contract is "somebody responsible is told at all", not "every matched
  // session with a dead parent individually gets a fallback"; firing a
  // fallback per matched session here would reproduce the noisier
  // per-target routing the Architect explicitly rejected in favor of this
  // shape. The "live non-Orchestrator parent" test in this file's fallback
  // describe block pins this single-boolean semantics.
  if (targets.length === 0 || !hasLiveParentTarget) {
    const existingSessionIds = new Set(targets.map((t) => t.sessionId));
    const fallbackSessionIds = await resolveDesignatedFallbackSessionIds(deps, repositoryName, getOrgRepoFromPath, routable);
    for (const sessionId of fallbackSessionIds) {
      // Skip if the designated session is already a genuine match (the
      // matched session itself, or its live parent) -- it must appear
      // exactly once, with its original `provenance` ('match' or
      // 'parent'), since it legitimately owns the event's working tree
      // in that case.
      if (!existingSessionIds.has(sessionId)) {
        targets.push({ sessionId, provenance: 'fallback' });
      }
    }
  }

  // Deduplicate: a parent may appear multiple times if several children match
  const uniqueTargets = [...new Map(targets.map(t => [t.sessionId, t])).values()];
  return uniqueTargets;
}

function isMatchingRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Find every locally-registered repository whose remote matches the
 * webhook's `repository.full_name`. Extracted from `resolveIssueLabeledTargets`
 * so `resolveTargets`'s designated-session fallback can reuse the same
 * repository-matching loop rather than re-deriving it.
 */
async function findMatchingRepositories(
  deps: TargetResolverDependencies,
  repositoryName: string,
  getOrgRepoFromPath: (path: string) => Promise<string | null>
): Promise<Repository[]> {
  const matched: Repository[] = [];

  for (const repository of deps.getAllRepositories()) {
    try {
      // No person starts this read, so the server process runs it.
      const orgRepo = await getOrgRepoFromPath(repository.path);
      if (!orgRepo) continue;
      if (isMatchingRepository(orgRepo, repositoryName)) {
        matched.push(repository);
      }
    } catch (error) {
      if (isExpectedError(error)) {
        logger.debug(
          { err: error, repositoryId: repository.id, repositoryName },
          'Repository does not match criteria for inbound event'
        );
      } else {
        logger.error(
          { err: error, repositoryId: repository.id, repositoryName },
          'Unexpected error resolving repository for inbound event'
        );
      }
    }
  }

  return matched;
}

/**
 * Resolve the repository's designated-Orchestrator SESSIONS as fallback
 * targets (Shape C, #1661) -- every session in `orchestratorSessionIds` is
 * eligible independently, subject to the same three exclusions per session
 * (not found / not running / no agent worker to deliver to). Reuses
 * `canDeliverToAgentWorker` and `findMatchingRepositories` rather than
 * re-deriving either check. No ordering guarantee beyond dedup (via the
 * returned `Set`).
 */
async function resolveDesignatedFallbackSessionIds(
  deps: TargetResolverDependencies,
  repositoryName: string,
  getOrgRepoFromPath: (path: string) => Promise<string | null>,
  routable: RoutableSessions
): Promise<string[]> {
  const matchedRepositories = await findMatchingRepositories(deps, repositoryName, getOrgRepoFromPath);
  const { sessions, pausedIds } = routable;
  const eligible = new Set<string>();

  for (const repository of matchedRepositories) {
    for (const orchestratorSessionId of repository.orchestratorSessionIds) {
      const classification = classifyOrchestratorSession(orchestratorSessionId, sessions, pausedIds);
      if (!classification.eligible) continue;

      if (classification.paused) {
        logger.info(
          { repositoryName, orchestratorSessionId },
          'Designated orchestrator session is paused; fallback delivery will be deferred to its resume digest'
        );
      }
      eligible.add(orchestratorSessionId);
    }
  }

  return [...eligible];
}

/**
 * Resolve targets for an `issue:labeled` event: find EVERY
 * locally-registered repository whose remote matches the webhook's
 * `repository.full_name` -- `RepositoryManager.registerRepository` only
 * rejects a duplicate PATH, not a duplicate git remote, so two independently
 * registered `Repository` rows (e.g. two clones of the same GitHub repo) can
 * legitimately resolve to the same remote. For each same-remote candidate,
 * check whether the event's label(s) match that repository's configured
 * `issueTriggerLabels`; when they do, deliver to EVERY live session in that
 * repository's designated-Orchestrator SET (`orchestratorSessionIds`), not
 * just one. Unlike every other event type, this never fans out across a
 * repository's active sessions or notifies a parent session.
 */
async function resolveIssueLabeledTargets(
  event: InboundSystemEvent,
  deps: TargetResolverDependencies,
  repositoryName: string,
  getOrgRepoFromPath: (path: string) => Promise<string | null>
): Promise<EventTarget[]> {
  const matchedRepositories = await findMatchingRepositories(deps, repositoryName, getOrgRepoFromPath);

  // `event.metadata.labels` is guaranteed present for `issue:labeled`
  // events by construction in the parser (github-service-parser.ts) --
  // TypeScript's `labels?: string[]` can't express "present iff type X".
  const eventLabels = event.metadata.labels ?? [];
  const { sessions, pausedIds } = await collectRoutableSessions(deps, repositoryName);

  // Evaluate eligibility (label match, then per-session live lookup) for
  // EVERY same-remote candidate -- one ineligible candidate must never
  // short-circuit evaluation of the others. Dedup by session id: two
  // same-remote repositories could in principle designate the same session,
  // and a single repository's set can never contain duplicates by
  // construction (the row store's composite primary key).
  const orchestratorSessionIds = new Set<string>();
  for (const repository of matchedRepositories) {
    if (!matchesAnyTriggerLabel(eventLabels, repository.issueTriggerLabels)) {
      logger.info(
        {
          repositoryId: repository.id,
          repositoryName,
          labels: eventLabels,
          issueTriggerLabels: repository.issueTriggerLabels,
        },
        "issue:labeled event did not match repository's configured trigger labels"
      );
      continue;
    }

    if (repository.orchestratorSessionIds.length === 0) {
      logger.info(
        { repositoryId: repository.id },
        'issue:labeled event matched repository but it has no designated orchestrator sessions'
      );
      continue;
    }

    for (const orchestratorSessionId of repository.orchestratorSessionIds) {
      const classification = classifyOrchestratorSession(orchestratorSessionId, sessions, pausedIds);

      if (!classification.eligible && classification.reason === 'not-live') {
        logger.info(
          { repositoryId: repository.id, orchestratorSessionId },
          'issue:labeled event matched repository but a designated orchestrator session is not a live session'
        );
        continue;
      }

      // Keep the "not running" / "no agent worker" message text and field
      // shape byte-for-byte identical to the pre-set-model single-session
      // messages (only the `orchestratorSessionId` field name changes, from
      // the repository's single column to the per-session loop variable) --
      // downstream consumers (including this file's own tests) match on
      // the exact string.

      // The designated session existing in `getSessions()` is not enough --
      // a session survives there with `activationState: 'hibernated'` after
      // all its PTY workers have exited. Routing to a hibernated session
      // would silently drop the notification (nothing is listening) while
      // still reporting the event as delivered. `activationState` is
      // already computed upstream by
      // `SessionConverterService.toPublicSession()`; read it off
      // `liveSession` rather than recomputing it here.
      if (!classification.eligible && classification.reason === 'not-running') {
        const activationState = sessions.find((s) => s.id === orchestratorSessionId)?.activationState;
        logger.info(
          { repositoryId: repository.id, orchestratorSessionId, activationState },
          'issue:labeled event matched repository but the designated orchestrator session is not running'
        );
        continue;
      }

      // `activationState: 'running'` is computed vacuously true when the
      // session has zero agent/terminal-type workers (nothing to hibernate)
      // -- e.g. a worktree session whose only worker is a `git-diff`
      // worker. Such a session passes the check above but
      // AgentWorkerHandler.handle() can never deliver to it (no
      // agent-shaped worker -- PTY agent or embedded-agent -- to resolve a
      // workerId from). Check the same single-writer predicate handle()
      // uses, so this routing decision and the actual delivery capability
      // never drift apart.
      if (!classification.eligible) {
        logger.info(
          { repositoryId: repository.id, orchestratorSessionId },
          'issue:labeled event matched repository but the designated orchestrator session has no agent worker to deliver to'
        );
        continue;
      }

      if (classification.paused) {
        logger.info(
          { repositoryId: repository.id, orchestratorSessionId },
          'issue:labeled event routed to a paused designated orchestrator session; delivery will be deferred to its resume digest'
        );
      }
      orchestratorSessionIds.add(orchestratorSessionId);
    }
  }

  // 'match' -- this is the ONLY routing path for `issue:labeled`, and the
  // designated-Orchestrator session it resolves to is the sole intended
  // recipient (not a "nothing else matched" fallback). DiffWorkerHandler
  // never sees this provenance value in practice: `issue:labeled` is not
  // in its `supportedEvents`, so job-handler.ts's event-type filter drops
  // it before dispatch.
  return [...orchestratorSessionIds].map((sessionId) => ({ sessionId, provenance: 'match' as const }));
}
