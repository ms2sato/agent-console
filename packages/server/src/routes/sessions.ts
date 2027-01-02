import { Hono } from 'hono';
import * as v from 'valibot';
import { validateSessionPath } from '../lib/path-validator.js';
import {
  CreateSessionRequestSchema,
  UpdateSessionRequestSchema,
  UpdateSessionMemoRequestSchema,
  allowsForceDelete,
} from '@agent-console/shared';
import { createSessionValidationService } from '../services/session-validation-service.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { DataIntegrityError } from '../database/mappers.js';
import { vValidator, vQueryValidator } from '../middleware/validation.js';
import { getOrgRepoFromPath } from '../lib/git.js';
import { resolveSpawnUsername } from '../services/resolve-spawn-username.js';
import { serverConfig } from '../lib/server-config.js';
import { resolveSessionGitUsername } from './session-git-account.js';
import { assertCanOperateSession } from '../lib/session-access.js';
import type { AppBindings } from '../app-context.js';

const sessions = new Hono<AppBindings>()
  // Restart all active agent workers across the sessions the caller may operate.
  .post('/restart-all-agents', async (c) => {
    const { sessionManager } = c.get('appContext');
    const authUser = c.get('authUser');
    // In AUTH_MODE='none', canOperateSession() returns true unconditionally,
    // so this is behaviorally identical to the old unscoped call there.
    const result = await sessionManager.restartAllAgentWorkers({ kind: 'operableBy', userId: authUser.id });
    return c.json(result);
  })
  // Validate all sessions
  .get('/validate', async (c) => {
    const { sessionManager, repositoryManager } = c.get('appContext');
    const validationService = createSessionValidationService(
      sessionManager.getSessionRepository(),
      repositoryManager,
    );
    const response = await validationService.validateAllSessions();
    return c.json(response);
  })
  // Force-delete a session, only if validating it again still finds it invalid
  .delete('/:id/invalid', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager, repositoryManager } = c.get('appContext');
    const sessionRepository = sessionManager.getSessionRepository();
    const notInvalid = 'This session is not invalid. Use the normal delete.';

    let persisted;
    try {
      persisted = await sessionRepository.findById(sessionId);
    } catch (err) {
      if (err instanceof DataIntegrityError) throw new ConflictError(notInvalid);
      throw err;
    }
    if (!persisted) {
      throw new NotFoundError('Session');
    }

    const validationService = createSessionValidationService(sessionRepository, repositoryManager);
    const { issues } = await validationService.validateSession(persisted);
    if (!allowsForceDelete(issues)) {
      throw new ConflictError(notInvalid);
    }

    const deleted = await sessionManager.forceDeleteSession(sessionId);
    if (!deleted) {
      throw new NotFoundError('Session');
    }
    return c.json({ success: true });
  })
  // Get a single session
  .get('/:id', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager } = c.get('appContext');

    // First check if session is active
    const session = sessionManager.getSession(sessionId);
    if (session) {
      return c.json({ session });
    }

    // Check persisted data for inactive/paused sessions
    const persistedSession = await sessionManager.getPersistedSession(sessionId);
    if (persistedSession) {
      return c.json({ session: persistedSession });
    }

    throw new NotFoundError('Session');
  })
  // Create a new session
  .post('/', vValidator(CreateSessionRequestSchema), async (c) => {
    const body = c.req.valid('json');

    // Validate that locationPath is safe and exists
    const validation = await validateSessionPath(body.locationPath);
    if (!validation.valid) {
      throw new ValidationError(validation.error || 'Invalid path');
    }

    const { sessionManager, agentDirectory } = c.get('appContext');
    const authUser = c.get('authUser');

    // Validate the embedded agent exists before returning accepted (fail
    // fast for invalid config, mirrors POST /:id/worktrees).
    if (body.embeddedAgentId) {
      const embeddedAgent = agentDirectory.get('embedded', body.embeddedAgentId)?.agent;
      if (!embeddedAgent) {
        throw new ValidationError(`Embedded agent not found: ${body.embeddedAgentId}`);
      }
    }

    // Quick sessions can never be shared (Release 2: a shared session is
    // bound per repository -- see docs/design/shared-orchestrator-session.md
    // §"Shared-Account Set and Per-Repository Binding (DB-backed)" -- and a
    // quick session has no repository to bind). This is unconditional,
    // regardless of whether the shared-account set is empty, non-empty, or
    // fully resolvable -- unlike POST /:id/worktrees's shared branch, there
    // is no repository binding to consult here at all.
    if (body.shared === true) {
      throw new ValidationError('Quick sessions cannot be shared; shared sessions are bound per repository');
    }

    // Determine session ownership. createdBy is always the authenticated
    // user for a quick session; initiatedBy is left undefined (they would be
    // equal, and leaving the column null makes shared/personal sessions
    // observable from the DB).
    const createdBy = authUser.id;
    const initiatedBy: string | undefined = undefined;

    const session = await sessionManager.createSession(body, { createdBy, initiatedBy });

    return c.json({ session }, 201);
  })
  // Get memo for a session
  .get('/:id/memo', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager } = c.get('appContext');

    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    const content = await sessionManager.readMemo(sessionId);
    return c.json({ content });
  })
  // Write (or delete, on empty content) the memo for a session.
  // Ownership: the check below only runs when AUTH_MODE === 'multi-user'.
  // In single-user mode (AUTH_MODE === 'none') the check is skipped entirely
  // -- that is what makes legacy / creator-less sessions (`createdBy`
  // `undefined`, e.g. rows persisted before this column existed) writable
  // there. `createdBy` is nullable in the DB (see mappers.ts), so an
  // unconditional `isOwner`/`isSharedSession` check would 403 the single-user
  // owner on their own such sessions -- see docs/design/session-worker-design.md#session-memo
  // for the full ruling (R5).
  .put('/:id/memo', vValidator(UpdateSessionMemoRequestSchema), async (c) => {
    const sessionId = c.req.param('id');
    const body = c.req.valid('json');
    const { sessionManager, sharedAccountRegistry } = c.get('appContext');
    const authUser = c.get('authUser');

    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    assertCanOperateSession(session, authUser, sharedAccountRegistry, serverConfig.AUTH_MODE, 'Only the session owner can write this memo');

    // R4: a save whose trimmed content is empty DELETES the memo file
    // rather than writing an empty one. Writing '' would make readMemo
    // return '' forever instead of null, which the client can no longer
    // distinguish from "no memo" -- this is a deliberate ruling, not a
    // bug. The `memo-updated` broadcast still fires, carrying `content: ''`
    // -- on that wire message `''` (never `null`) is the deletion signal;
    // `null` is a REST-response-only value. See docs/design/session-worker-design.md#session-memo.
    if (body.content.trim().length === 0) {
      await sessionManager.deleteMemo(sessionId);
      return c.json({ content: null });
    }

    try {
      await sessionManager.writeMemo(sessionId, body.content);
    } catch (err) {
      // Only the documented cap-exceeded case (MemoService's 256KB limit) is a
      // client input problem (400). Any other failure (I/O error, permission
      // error, etc.) is unexpected and must propagate to the default 500 path
      // rather than being misreported as a validation failure.
      if (err instanceof Error && err.message.includes('exceeds maximum size')) {
        throw new ValidationError(err.message);
      }
      throw err;
    }
    return c.json({ content: body.content });
  })
  // Delete a session (synchronous)
  // For worktree sessions with async deletion, use the worktree deletion endpoint instead.
  // Paused sessions are persisted-only; End must reach them, so this goes through forceDeleteSession.
  .delete('/:id', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager } = c.get('appContext');

    const success = await sessionManager.forceDeleteSession(sessionId);

    if (!success) {
      throw new NotFoundError('Session');
    }

    return c.json({ success: true });
  })
  // Pause a session (worktree sessions only)
  // Kills PTY processes, removes from memory, preserves persistence
  .post('/:id/pause', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager } = c.get('appContext');

    // Check if session exists in memory first
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    // Quick sessions cannot be paused
    if (session.type === 'quick') {
      throw new ValidationError('Quick sessions cannot be paused. Use delete instead.');
    }

    const { paused, pauseCommandResult } = await sessionManager.pauseSession(sessionId, 'user');
    if (!paused) {
      throw new NotFoundError('Session');
    }

    return c.json({ success: true, ...(pauseCommandResult ? { pauseCommandResult } : {}) });
  })
  // Resume a paused session
  // Loads from DB, creates in-memory session, restores workers
  .post('/:id/resume', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager } = c.get('appContext');

    const resumed = await sessionManager.resumeSession(sessionId);
    if (!resumed) {
      throw new NotFoundError('Session');
    }

    return c.json({
      session: resumed.session,
      ...(resumed.resumeCommandResult ? { resumeCommandResult: resumed.resumeCommandResult } : {}),
    });
  })
  // Convert a personal worktree session into a shared-account session (see
  // docs/design/shared-orchestrator-session.md, "Converting a Personal Session to a
  // Shared Session"). The five authorization checks live in the service, in the
  // documented order. Success is 200. When the resume under the shared account
  // fails the conversion did not happen: the body says what state the session was
  // left in (`outcome`) and the status is 500, so a client cannot read it as done.
  .post('/:id/convert-to-shared', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionOwnershipConversionService } = c.get('appContext');
    const authUser = c.get('authUser');

    const result = await sessionOwnershipConversionService.convert(sessionId, {
      id: authUser.id,
      username: authUser.username,
    });
    return c.json(result, result.outcome === 'converted' || result.outcome === 'converted-handoff-pending' ? 200 : 500);
  })
  // The prepare step before a conversion: ask the agent to stop, reversibly, what the
  // conversion cannot take over (docs/design/shared-orchestrator-session.md, "Preparing").
  .post('/:id/convert-to-shared/prepare', async (c) => {
    const { conversionPrepareService } = c.get('appContext');
    const authUser = c.get('authUser');
    return c.json(
      await conversionPrepareService.prepare(c.req.param('id'), { id: authUser.id, username: authUser.username }),
    );
  })
  .post('/:id/convert-to-shared/prepare/remind', async (c) => {
    const { conversionPrepareService } = c.get('appContext');
    const authUser = c.get('authUser');
    return c.json(
      await conversionPrepareService.remind(c.req.param('id'), { id: authUser.id, username: authUser.username }),
    );
  })
  .delete('/:id/convert-to-shared/prepare', async (c) => {
    const { conversionPrepareService } = c.get('appContext');
    const authUser = c.get('authUser');
    return c.json(
      await conversionPrepareService.cancel(c.req.param('id'), { id: authUser.id, username: authUser.username }),
    );
  })
  // Update session metadata (title)
  .patch('/:id', vValidator(UpdateSessionRequestSchema), async (c) => {
    const sessionId = c.req.param('id');
    const body = c.req.valid('json');
    const { title } = body;

    const updates: { title?: string } = {};
    if (title !== undefined) {
      updates.title = title.trim();
    }

    const { sessionManager } = c.get('appContext');
    const result = await sessionManager.updateSessionMetadata(sessionId, updates);

    if (!result.success) {
      if (result.error === 'session_not_found') {
        throw new NotFoundError('Session');
      }
      throw new ValidationError(result.error || 'Failed to update session');
    }

    return c.json({
      success: true,
      ...(result.title !== undefined && { title: result.title }),
    });
  })
  .get('/:sessionId/branches', async (c) => {
    const sessionId = c.req.param('sessionId');
    const { sessionManager, worktreeService, userRepository } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);

    if (!session) {
      throw new NotFoundError('Session');
    }

    // Multi-user mode must run the git invocations as the session's
    // effective spawn user (the OS user that owns the worktree), not as the
    // authenticated viewer. For shared sessions the spawn user is the shared
    // account; using the viewer's identity would reintroduce
    // dubious-ownership / missing-credential failures and silently fall back
    // to empty branches. `resolveSpawnUsername` mirrors the resolution
    // `SessionManager` uses when launching the session's PTY workers and
    // falls back to the server username when the session has no `createdBy`
    // or the lookup fails.
    const spawnUsername = await resolveSpawnUsername(session.createdBy, userRepository);
    const branches = await worktreeService.listBranches(session.locationPath, spawnUsername);
    return c.json(branches);
  })
  // Get commits created in this branch (since base commit)
  .get('/:sessionId/commits',
    vQueryValidator(v.object({ base: v.pipe(v.string(), v.minLength(1, 'base query parameter is required')) })),
    async (c) => {
    const sessionId = c.req.param('sessionId');
    const { base: baseRef } = c.req.valid('query');

    const { sessionManager, userRepository } = c.get('appContext');
    const authUser = c.get('authUser');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    const gitUsername = await resolveSessionGitUsername(session, userRepository, authUser.username, 'session-commits');
    const { getBranchCommits } = await import('../lib/git.js');
    const commits = await getBranchCommits(baseRef, session.locationPath, gitUsername);
    return c.json({ commits });
  })
  // Add this session to its repository's designated-Orchestrator SET
  // (see docs/design/shared-orchestrator-session.md, "Designation in multi-user"). Idempotent; other sessions' designations are unaffected.
  // Ownership mirrors PUT /:id/memo above: the check only runs when
  // AUTH_MODE === 'multi-user'; single-user mode skips it entirely.
  .post('/:id/orchestrator-designation', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager, repositoryManager, sharedAccountRegistry } = c.get('appContext');
    const authUser = c.get('authUser');

    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    assertCanOperateSession(session, authUser, sharedAccountRegistry, serverConfig.AUTH_MODE, 'Only the session owner can set the Orchestrator designation');

    if (session.type !== 'worktree' || !session.repositoryId) {
      throw new ValidationError('Only a worktree session can hold the Orchestrator designation');
    }

    const updated = await repositoryManager.addOrchestratorSession(session.repositoryId, sessionId);
    if (!updated) {
      throw new NotFoundError('Repository');
    }

    return c.json({ repositoryId: session.repositoryId, orchestratorSessionIds: updated.orchestratorSessionIds });
  })
  // Remove this session from its repository's designated-Orchestrator SET.
  // Idempotent -- removing a session that is not currently designated is a
  // no-op response (`removed: false`), not an error; other sessions'
  // designations are unaffected.
  .delete('/:id/orchestrator-designation', async (c) => {
    const sessionId = c.req.param('id');
    const { sessionManager, repositoryManager, sharedAccountRegistry } = c.get('appContext');
    const authUser = c.get('authUser');

    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    assertCanOperateSession(session, authUser, sharedAccountRegistry, serverConfig.AUTH_MODE, 'Only the session owner can clear the Orchestrator designation');

    if (session.type !== 'worktree' || !session.repositoryId) {
      throw new ValidationError('Only a worktree session can hold the Orchestrator designation');
    }

    const result = await repositoryManager.removeOrchestratorSession(session.repositoryId, sessionId);
    if (!result.repository) {
      throw new NotFoundError('Repository');
    }

    return c.json({
      repositoryId: session.repositoryId,
      removed: result.removed,
      orchestratorSessionIds: result.repository.orchestratorSessionIds,
    });
  })
  .get('/:sessionId/pr-link', async (c) => {
    const sessionId = c.req.param('sessionId');
    const { sessionManager } = c.get('appContext');
    const authUser = c.get('authUser');
    const session = sessionManager.getSession(sessionId);

    if (!session) {
      throw new NotFoundError('Session');
    }

    if (session.type !== 'worktree') {
      throw new ValidationError('PR link is only available for worktree sessions');
    }

    const branchName = session.worktreeId;
    const { fetchPullRequestUrl, userRepository } = c.get('appContext');
    const gitUsername = await resolveSessionGitUsername(session, userRepository, authUser.username, 'session-pr-link');
    const orgRepo = await getOrgRepoFromPath(session.locationPath, gitUsername);

    // Thread the authenticated OS username so multi-user mode runs
    // `gh pr view` as the requesting user (with that user's per-user gh auth
    // token). In single-user mode `runAsUser` bypasses elevation.
    const prUrl = await fetchPullRequestUrl(branchName, session.locationPath, authUser.username);

    return c.json({
      prUrl,
      branchName,
      orgRepo,
    });
  });

export { sessions };
