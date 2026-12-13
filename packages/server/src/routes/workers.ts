import { Hono } from 'hono';
import * as v from 'valibot';
import { join } from 'path';
import { lstat, mkdir, unlink } from 'fs/promises';
import { randomUUID } from 'crypto';
import {
  CreateWorkerRequestSchema,
  RestartWorkerRequestSchema,
  UpdateEmbeddedAgentWorkerRequestSchema,
  UpdateTerminalAgentWorkerRequestSchema,
  SetMcpServerPermissionsRequestSchema,
  SendWorkerMessageRequestSchema,
  MAX_MESSAGE_FILES,
  MAX_TOTAL_FILE_SIZE,
  EMBEDDED_AGENT_IMAGE_MIME_TYPES,
  MAX_IMAGE_ATTACHMENT_BYTES,
} from '@agent-console/shared';
import type { AppBindings, AppContext } from '../app-context.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { parseOrThrow, vDeferredJsonValidator, vValidator } from '../middleware/validation.js';
import { createLogger } from '../lib/logger.js';
import { resolveUploadDir } from '../lib/message-upload-dir.js';
import { resolveSpawnUsername } from '../services/resolve-spawn-username.js';
import { isMultiUserAuthMode, shouldElevateForUser } from '../services/privilege-elevation.js';
import { assertCanOperateSession } from '../lib/session-access.js';
import { serverConfig } from '../lib/server-config.js';
import { listDirectory, readFileContent } from '../services/file-viewer-service.js';
import { resolvePermissionDecisions } from '../lib/mcp-server-permissions.js';
import {
  EmbeddedAgentActivationError,
  EmbeddedMessageDeliveryError,
  GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE,
} from '../services/embedded-agent-worker-service.js';
import { ConversionHoldRefusedError } from '../services/conversion-trust-hold.js';
import type { Worker, WorkerMessage, EmbeddedAgentAttachment, AuthUser } from '@agent-console/shared';
import type { StartupIntentPreference } from '../services/startup-intent.js';

/** What a client may send to the worker PATCH; which member applies depends on the worker's type. */
type UpdateWorkerRequestInput =
  | v.InferInput<typeof UpdateEmbeddedAgentWorkerRequestSchema>
  | v.InferInput<typeof UpdateTerminalAgentWorkerRequestSchema>;

const logger = createLogger('api:workers');

/**
 * Shared front half of the two file-viewer routes: the session and the
 * worker must exist (404), the caller must be allowed to operate the session
 * (403, multi-user mode only), and the worker must be a file-viewer worker
 * (400). Returns the directory to serve and the OS user to read it as.
 *
 * Unlike the diff routes, which read through git, these routes return raw file
 * contents, so they check access. The session's spawn user -- not the caller --
 * is who reads: for a shared session the caller is not the OS user that owns
 * the directory. `requestUser` is null whenever no elevation would happen
 * (single-user mode, or the spawn user is the server user), so the service
 * reads in-process there instead of spawning a shell as the same user.
 */
async function resolveFileViewerTarget(
  appContext: AppContext,
  authUser: AuthUser,
  sessionId: string,
  workerId: string,
): Promise<{ locationPath: string; requestUser: string | null }> {
  const { sessionManager, userRepository, sharedAccountRegistry } = appContext;
  const session = sessionManager.getSession(sessionId);
  if (!session) {
    throw new NotFoundError('Session');
  }

  assertCanOperateSession(
    session,
    authUser,
    sharedAccountRegistry,
    serverConfig.AUTH_MODE,
    'Only the session owner can view this session\'s files',
  );

  const worker = session.workers.find((w) => w.id === workerId);
  if (!worker) {
    throw new NotFoundError('Worker');
  }
  if (worker.type !== 'file-viewer') {
    throw new ValidationError('Worker is not a file-viewer worker');
  }

  const spawnUsername = await resolveSpawnUsername(session.createdBy, userRepository);
  return {
    locationPath: session.locationPath,
    requestUser: shouldElevateForUser(spawnUsername) ? spawnUsername : null,
  };
}

/** Longest accepted worker tab name, in characters (after trimming). */
const MAX_WORKER_NAME_LENGTH = 64;

// Route-local: the rename wire is a request-only shape, so it does not live in
// packages/shared (the response reuses the shared worker response schema).
const RenameWorkerRequestSchema = v.strictObject({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_WORKER_NAME_LENGTH)),
});

// Upload directory is per-uid under the OS temp directory so that:
//   1. Different users on the same host (e.g. Model B service user `agentconsole`
//      vs. an interactive dev user) do not collide on a single host-wide
//      `/tmp/agent-console-uploads` (the original EACCES symptom).
//   2. Uploads remain transient: /tmp is reaped by the OS (systemd-tmpfiles,
//      tmpwatch, reboot), so abandoned upload buffers do not accumulate. The
//      server has no read-completion signal for `injectMessage`, so a
//      persistent location (e.g. AGENT_CONSOLE_HOME) would leak disk over time.
//
// Mode and group depend on AUTH_MODE:
//   - AUTH_MODE=none (single-user): mode 0700, owner-only. Prevents other
//     users on the same host from reading buffered file contents.
//   - AUTH_MODE=multi-user: mode 2750 (setgid + group-rx), owner = service
//     user, group = shared group (the server process's primary gid — the
//     bootstrap script sets `Group=<shared-group>` on the systemd unit, so
//     `process.getgid()` is the shared group at runtime). This lets the
//     per-user PTY (running as the logged-in user, who is also a member of
//     the shared group) traverse into the buffer to read attachments.
//
// Setgid is applied via an explicit chmod(1) AFTER mkdir:
//   - Bun 1.3.10 strips the special bits (setgid 0o2000 / setuid 0o4000 /
//     sticky 0o1000) in its JS layer BEFORE the syscall, for both
//     `fs.mkdir({ mode })` and `fs.chmod(dir, mode)`. Verified by strace:
//     `await mkdir(dir, { mode: 0o2750 })` issues `mkdirat(..., 0750)`
//     (setgid dropped) and `await chmod(dir, 0o2750)` issues
//     `fchmodat(..., 0750)` (likewise). The kernel and the underlying
//     filesystem both honour setgid via chmod(2) and by inheritance from a
//     setgid parent directory, but the Bun bindings never pass the bit
//     through. (The mode argument of the `mkdir` program is tool-dependent
//     and is not used here: measured, GNU coreutils 9.4 / 9.7 pass special
//     bits and uutils coreutils 0.10.0 drops them.)
//   - The spawned chmod program passes the bit through on both GNU and
//     uutils coreutils (measured). We therefore shell
//     out to /bin/chmod via Bun.spawn under the multi-user (mode > 0o777)
//     branch only. Cost is one spawn per upload on the multi-user
//     multipart path, which is already disk-bound. The single-user 0o700
//     path does not need this and stays mkdir-only.
//   - Bun 1.4.4 no longer strips the bit in `fs.chmod` (measured), but
//     `fs.mkdir` still does; the shell-out is kept as-is.
//   - If a future Bun release fixes its JS-layer mode stripping, the
//     `workers-upload-dir-real-fs.test.ts` kernel-level probe will flag
//     the change and the in-process chmod step can replace the shell-out.
//
// No in-process readiness cache: the directory is re-verified
// on every upload so that if /tmp is reaped by systemd-tmpfiles during a
// long-running server's uptime, the next upload recreates the directory.
// `mkdir(..., { recursive: true })` is a cheap idempotent no-op when the
// directory exists, and the per-upload cost is one mkdir + one lstat —
// negligible at upload frequency.
const SINGLE_USER_UPLOAD_DIR_MODE = 0o700;
const MULTI_USER_UPLOAD_DIR_MODE = 0o2750;

interface UploadDirContract {
  mode: number;
  expectedGid: number | null;
}

function resolveUploadDirContract(): UploadDirContract {
  if (isMultiUserAuthMode() && typeof process.getgid === 'function') {
    return { mode: MULTI_USER_UPLOAD_DIR_MODE, expectedGid: process.getgid() };
  }
  return { mode: SINGLE_USER_UPLOAD_DIR_MODE, expectedGid: null };
}

/**
 * Apply a mode containing special bits (setgid / setuid / sticky) via the
 * external chmod(1) program.
 *
 * Bun 1.3.10 strips special bits in its JS layer for both `fs.mkdir` and
 * `fs.chmod` (verified via strace: setgid / setuid / sticky never reach
 * the syscall). GNU chmod does pass them through. coreutils chmod is
 * present on every Debian / Ubuntu / RHEL / Alpine host the server is
 * expected to run on.
 *
 * See the file-header comment block and the kernel-level probe in
 * `workers-upload-dir-real-fs.test.ts` for the empirical assumptions
 * this workaround locks in.
 */
async function applyModeViaSpawnChmod(dir: string, mode: number): Promise<void> {
  // chmod accepts an octal string (e.g. "2750"); pass full mode including
  // special bits, masked at 0o7777 to defend against accidental higher-bit
  // garbage in the caller.
  const modeStr = (mode & 0o7777).toString(8);
  const proc = Bun.spawn(['chmod', modeStr, dir], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `chmod ${modeStr} failed (exit=${exitCode}) for ${dir}: ${stderr.trim()}`,
    );
  }
}

async function ensureUploadDir(): Promise<string> {
  const dir = resolveUploadDir();
  const contract = resolveUploadDirContract();
  // TOCTOU defense: POSIX mkdir is a
  // no-op when the target already exists, so a pre-created symlink or a
  // wider-mode dir would silently slip past `mkdir(..., { mode })`. After
  // mkdir, lstat the path (no symlink follow) and reject anything that does
  // not match the expected owner / mode / group.
  try {
    await mkdir(dir, { recursive: true, mode: contract.mode });
    // Validate the path BEFORE any chmod(1) shell-out. chmod(2) follows
    // symlinks, so applying it on a pre-created symlink would mutate the
    // symlink target's mode before we ever reject the symlink. Lstat
    // first, confirm symlink / dir / owner / gid, THEN re-apply setgid
    // via chmod (which is now operating on a path we have just
    // verified).
    let st = await lstat(dir);
    if (st.isSymbolicLink()) {
      throw new Error(`Upload directory is a symlink: ${dir}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Upload directory path is not a directory: ${dir}`);
    }
    // POSIX-only ownership check; on Windows (or any platform without
    // geteuid) the fallback path is the shared 'shared' suffix and there is
    // no uid to compare against.
    if (typeof process.geteuid === 'function' && st.uid !== process.geteuid()) {
      throw new Error(
        `Upload directory has unexpected owner uid=${st.uid} (expected ${process.geteuid()}): ${dir}`,
      );
    }
    if (contract.expectedGid !== null && st.gid !== contract.expectedGid) {
      throw new Error(
        `Upload directory has unexpected group gid=${st.gid} (expected ${contract.expectedGid}): ${dir}`,
      );
    }

    // Bun 1.3.10 strips setgid / setuid / sticky in its fs.mkdir JS
    // layer before the syscall; for the multi-user 2750 contract we
    // re-apply the bit via chmod(1) — now that we have lstat-confirmed
    // the path is the expected directory. Skip when the contract has
    // no special bits (single-user 0o700) OR when the existing mode
    // already matches (idempotent recovery of a previously-prepared
    // directory). See the file header comment for the upstream-gap
    // rationale.
    if ((contract.mode & ~0o777) !== 0 && (st.mode & 0o7777) !== contract.mode) {
      await applyModeViaSpawnChmod(dir, contract.mode);
      // Re-stat (no symlink follow) to guard against a rename race
      // between the validating lstat and the chmod spawn; if anything
      // unexpected happened, surface it now rather than handing the
      // directory back to the caller.
      st = await lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          `Upload directory changed unexpectedly during mode apply: ${dir}`,
        );
      }
    }

    const actualMode = st.mode & 0o7777;
    if (actualMode !== contract.mode) {
      throw new Error(
        `Upload directory has unexpected mode ${actualMode.toString(8)} (expected ${contract.mode.toString(8)}): ${dir}`,
      );
    }
  } catch (err) {
    logger.error({ err, dir }, 'Upload directory verification failed');
    throw err;
  }
  return dir;
}

const workers = new Hono<AppBindings>()
  // Get workers for a session
  .get('/:sessionId/workers', async (c) => {
    const sessionId = c.req.param('sessionId');
    const { sessionManager } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);

    if (!session) {
      throw new NotFoundError('Session');
    }

    return c.json({ workers: session.workers });
  })
  // Send a message to a worker (multipart/form-data for file upload support)
  .post('/:sessionId/messages', async (c) => {
    const sessionId = c.req.param('sessionId');

    const body = await c.req.parseBody({ all: true });

    const toWorkerId = typeof body.toWorkerId === 'string' ? body.toWorkerId : '';
    const content = typeof body.content === 'string' ? body.content : '';

    // Validate text fields with schema
    const validated = v.parse(SendWorkerMessageRequestSchema, { toWorkerId, content });

    // Extract files
    const rawFiles = body.files;
    const files: File[] = [];
    if (rawFiles instanceof File) {
      files.push(rawFiles);
    } else if (Array.isArray(rawFiles)) {
      for (const f of rawFiles) {
        if (f instanceof File) {
          files.push(f);
        }
      }
    }

    // Require at least content or files
    if (!validated.content && files.length === 0) {
      throw new ValidationError('Message must have content or at least one file');
    }

    // Validate file constraints
    if (files.length > MAX_MESSAGE_FILES) {
      throw new ValidationError(`Too many files (max ${MAX_MESSAGE_FILES})`);
    }

    let totalSize = 0;
    for (const file of files) {
      totalSize += file.size;
    }
    if (totalSize > MAX_TOTAL_FILE_SIZE) {
      throw new ValidationError(`Total file size exceeds limit (max ${MAX_TOTAL_FILE_SIZE} bytes)`);
    }

    for (const file of files) {
      if (
        (EMBEDDED_AGENT_IMAGE_MIME_TYPES as readonly string[]).includes(file.type) &&
        file.size > MAX_IMAGE_ATTACHMENT_BYTES
      ) {
        throw new ValidationError(
          `Image attachment exceeds the ${MAX_IMAGE_ATTACHMENT_BYTES}-byte limit: ${file.name}`,
        );
      }
    }

    // Validate session exists BEFORE writing files to avoid orphan files on disk
    const { sessionManager } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    // Ensure upload directory is ready before writing files
    const uploadDir = await ensureUploadDir();

    // Save files to disk
    const savedPaths: string[] = [];
    const attachments: EmbeddedAgentAttachment[] = [];
    for (const file of files) {
      // Sanitize filename: remove directory separators to prevent path traversal
      const sanitizedName = file.name.replace(/[/\\]/g, '_');
      const uniqueName = `${randomUUID()}-${sanitizedName}`;
      const filePath = join(uploadDir, uniqueName);
      const buffer = Buffer.from(await file.arrayBuffer());
      await Bun.write(filePath, buffer);
      savedPaths.push(filePath);
      attachments.push({ path: filePath, mimeType: file.type });
    }

    let message: WorkerMessage | null;
    try {
      message = await sessionManager.sendMessage(sessionId, null, validated.toWorkerId, validated.content, attachments);
    } catch (err) {
      // Clean up saved files since the message was not delivered
      await Promise.allSettled(savedPaths.map((p) => unlink(p)));

      if (err instanceof ConversionHoldRefusedError) throw err;

      // The two marker types are always safe to forward verbatim, regardless
      // of target worker type -- sendMessage only throws them from its
      // embedded-agent branch.
      if (err instanceof EmbeddedAgentActivationError || err instanceof EmbeddedMessageDeliveryError) {
        logger.warn({ err, sessionId, toWorkerId: validated.toWorkerId }, 'Embedded-agent message delivery failed');
        throw new ValidationError(err.message);
      }

      // A non-marker error can still be a genuine embedded-agent activation
      // failure (e.g. provider key loading, spawn -- see
      // EmbeddedAgentActivationError's JSDoc in embedded-agent-worker-service.ts):
      // sendMessage's embedded-agent branch does not wrap every activation
      // failure in the marker class. Only classify it as such when the
      // target actually IS an embedded-agent worker -- otherwise this is an
      // unrelated failure from the shared/PTY-side code path (session/worker
      // resolution, PTY injection, message persistence, ...) and must
      // propagate unchanged so onApiError reports the real status/message
      // instead of a misleading 400.
      const targetWorker = sessionManager.getWorker(sessionId, validated.toWorkerId);
      if (targetWorker?.type === 'embedded-agent') {
        logger.warn({ err, sessionId, toWorkerId: validated.toWorkerId }, 'Embedded-agent message delivery failed');
        throw new ValidationError(GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE);
      }

      logger.error({ err, sessionId, toWorkerId: validated.toWorkerId }, 'Message delivery failed');
      throw err;
    }
    if (!message) {
      // Clean up saved files since the message was not delivered
      await Promise.allSettled(savedPaths.map((p) => unlink(p)));
      throw new ValidationError('Failed to send message (target worker not found or PTY inactive)');
    }

    return c.json({ message }, 201);
  })
  // Create a worker in a session
  .post('/:sessionId/workers', vValidator(CreateWorkerRequestSchema), async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = c.req.valid('json');

    const { sessionManager, agentDirectory } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    // Fail-fast agent existence validation, mirroring worktrees.ts's
    // `agentDirectory.get()` check. Without this, an unknown agentId
    // silently falls back to the default agent at PTY activation instead
    // of surfacing an error to the caller.
    if (body.type === 'agent') {
      const agent = agentDirectory.get('terminal', body.agentId)?.agent;
      if (!agent) {
        throw new ValidationError(`Agent not found: ${body.agentId}`);
      }
    }

    // Extract continueConversation (terminal and agent workers carry this flag;
    // the embedded-agent, file-viewer and git-diff variants do not declare it in their schema)
    // and convert it to the caller's startup preference.
    const continueConversation =
      (body.type === 'terminal' || body.type === 'agent') && body.continueConversation === true;
    const startupPreference: StartupIntentPreference = continueConversation ? 'continue' : 'fresh';

    const worker = await sessionManager.createWorker(sessionId, body, startupPreference);

    if (!worker) {
      throw new ValidationError('Failed to create worker');
    }

    return c.json({ worker }, 201);
  })
  // Delete a worker
  .delete('/:sessionId/workers/:workerId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const workerId = c.req.param('workerId');

    const { sessionManager } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    const success = await sessionManager.deleteWorker(sessionId, workerId);
    if (!success) {
      throw new NotFoundError('Worker');
    }

    return c.json({ success: true });
  })
  // Rename a worker (any type). The server is the source of truth: the change
  // is broadcast as a session update, which is what moves the client's tab;
  // the response carries the updated worker for the caller's own use.
  .patch(
    '/:sessionId/workers/:workerId/name',
    vValidator(RenameWorkerRequestSchema),
    async (c) => {
      const sessionId = c.req.param('sessionId');
      const workerId = c.req.param('workerId');
      const { name } = c.req.valid('json');

      const { sessionManager } = c.get('appContext');
      if (!sessionManager.getSession(sessionId)) {
        throw new NotFoundError('Session');
      }

      const worker = await sessionManager.renameWorker(sessionId, workerId, name);
      if (!worker) {
        throw new NotFoundError('Worker');
      }

      return c.json({ worker });
    },
  )
  // Update a worker's own settings: an embedded-agent worker's compaction
  // toggle and parameter override, or a terminal agent worker's parameter
  // override. The body's schema is picked by the worker's type.
  //
  // REST rather than a WebSocket command because this is durable per-worker
  // configuration, not a per-turn signal -- and because it must be settable
  // for a worker whose subprocess is not running, which the worker socket
  // cannot express. The server is the source of truth: the response carries
  // the updated worker and the change is broadcast as a session update, so
  // the client follows rather than assuming its optimistic value stuck.
  .patch(
    '/:sessionId/workers/:workerId',
    vDeferredJsonValidator<UpdateWorkerRequestInput>(),
    async (c) => {
      const sessionId = c.req.param('sessionId');
      const workerId = c.req.param('workerId');
      const body = c.req.valid('json');

      const { sessionManager } = c.get('appContext');
      const session = sessionManager.getSession(sessionId);
      const target = session?.workers.find((w) => w.id === workerId);

      if (target?.type === 'agent') {
        const patch = parseOrThrow(UpdateTerminalAgentWorkerRequestSchema, body);
        const updated = await sessionManager.setTerminalAgentParameters(sessionId, workerId, patch);
        if (!updated) {
          throw new NotFoundError('Agent worker');
        }
        return c.json({ worker: updated });
      }

      // With nothing at this address there is no type to pick a schema by, so
      // a body that is valid for either kind is answered with the 404 below.
      if (!target && v.is(UpdateTerminalAgentWorkerRequestSchema, body)) {
        throw new NotFoundError(session ? 'Embedded-agent worker' : 'Session');
      }

      // Rest-destructured rather than picked field by field, so KEY PRESENCE
      // survives into `params`: the three override fields distinguish absent
      // ("leave alone") from `null` ("clear"), and rebuilding the object
      // would flatten one into the other.
      const { autoCompaction, ...params } = parseOrThrow(UpdateEmbeddedAgentWorkerRequestSchema, body);
      if (!session) {
        throw new NotFoundError('Session');
      }

      // Every key is optional since the schema was widened for the mid-run
      // parameter override (agent-surface.md Phase 3), so each of the two
      // writes below runs only when the caller actually asked for it. The
      // schema's own at-least-one-key check is what rules out a body that
      // asks for neither.
      let worker: Worker | null = null;
      if (autoCompaction !== undefined) {
        worker = await sessionManager.setEmbeddedAgentAutoCompaction(
          sessionId,
          workerId,
          autoCompaction,
        );
      }
      if (Object.keys(params).length > 0) {
        // Deliberately a SECOND call rather than one merged write: the two
        // are different concerns with different validation, and the toggle's
        // write path predates this one. A body carrying both is two durable
        // writes and two broadcasts, which is correct -- each is independently
        // meaningful -- not an atomicity gap the caller can observe as a
        // half-applied parameter set.
        worker = await sessionManager.setEmbeddedAgentParameters(sessionId, workerId, params);
      }
      if (!worker) {
        // The session exists (checked above), so a null here means either no
        // such worker or a worker of the wrong type. Both are "there is
        // nothing at this address to patch" from the caller's side.
        throw new NotFoundError('Embedded-agent worker');
      }

      return c.json({ worker });
    },
  )
  // Record an MCP server permission decision for a claude-sdk embedded-agent
  // worker's scope -- a worktree session's repository, or a quick
  // session's realpath'd locationPath (epic #1636 Phase 5 PR-2,
  // docs/design/embedded-agent-sdk-engine.md §4.5's "the approval
  // record"). Scope resolution is scope-agnostic past this handler -- see
  // `resolveMcpPermissionScope` (lib/mcp-server-permissions.ts).
  //
  // Live-apply: IMPLEMENTED (Architect ruling (B), 2026-09-21 -- the wire
  // command carries only (name, hash) pairs, never a server config, so the
  // server never needs a copy of one). A live worker is told immediately via
  // `SessionManager.setMcpServerPermissions` -> `EmbeddedAgentWorkerService
  // .applyMcpServerPermissions`; a dormant worker's decision still applies at
  // its next activation regardless -- see that method's own doc comment.
  .post(
    '/:sessionId/workers/:workerId/mcp-permissions',
    vValidator(SetMcpServerPermissionsRequestSchema),
    async (c) => {
      const sessionId = c.req.param('sessionId');
      const workerId = c.req.param('workerId');
      const body = c.req.valid('json');

      const { sessionManager, sharedAccountRegistry } = c.get('appContext');
      const authUser = c.get('authUser');

      const session = sessionManager.getSession(sessionId);
      if (!session) {
        throw new NotFoundError('Session');
      }

      assertCanOperateSession(
        session,
        authUser,
        sharedAccountRegistry,
        serverConfig.AUTH_MODE,
        'Only the session owner can decide MCP server permissions',
      );

      const worker = session.workers.find((w) => w.id === workerId);
      if (!worker || worker.type !== 'embedded-agent') {
        throw new NotFoundError('Embedded-agent worker');
      }

      // Pair-resolution rules live in one writer (lib/mcp-server-permissions.js),
      // shared with the `set_mcp_server_permission` MCP tool -- see that
      // helper's doc comment for the full rule set.
      const resolved = resolvePermissionDecisions(worker.mcpServers, body);
      if (!resolved.ok) {
        if (resolved.kind === 'undecidable') {
          throw new ConflictError(resolved.message);
        }
        throw new NotFoundError(resolved.message);
      }
      const decisions = resolved.decisions;

      const updated = await sessionManager.setMcpServerPermissions(
        sessionId,
        workerId,
        decisions,
        authUser.id,
      );
      if (!updated) {
        throw new NotFoundError('Embedded-agent worker');
      }

      return c.json({ worker: updated });
    },
  )
  // Restart an agent worker
  .post('/:sessionId/workers/:workerId/restart', vValidator(RestartWorkerRequestSchema), async (c) => {
    const sessionId = c.req.param('sessionId');
    const workerId = c.req.param('workerId');
    const body = c.req.valid('json');

    const { sessionManager } = c.get('appContext');

    // The embedded member of the union carries `embeddedAgentId` (absent
    // from the terminal member) -- a cross-type restart, converting the
    // existing PTY `agent` worker to an embedded-agent worker in the same
    // slot. See RestartWorkerRequestSchema / WorkerLifecycleManager.
    // restartAgentWorkerAsEmbedded for the full contract.
    if ('embeddedAgentId' in body) {
      const worker = await sessionManager.restartAgentWorkerAsEmbedded(
        sessionId,
        workerId,
        body.embeddedAgentId,
        body.branch,
      );

      if (!worker) {
        throw new NotFoundError('Worker');
      }

      return c.json({ worker });
    }

    const { continueConversation = false, agentId, branch } = body;
    const startupPreference: StartupIntentPreference = continueConversation ? 'continue' : 'fresh';

    const worker = await sessionManager.restartAgentWorker(sessionId, workerId, startupPreference, agentId, branch);

    if (!worker) {
      throw new NotFoundError('Worker');
    }

    return c.json({ worker });
  })
  // Get diff data for a git-diff worker
  .get('/:sessionId/workers/:workerId/diff', async (c) => {
    const sessionId = c.req.param('sessionId');
    const workerId = c.req.param('workerId');

    const { sessionManager, userRepository } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    const worker = session.workers.find(w => w.id === workerId);
    if (!worker) {
      throw new NotFoundError('Worker');
    }

    if (worker.type !== 'git-diff') {
      throw new ValidationError('Worker is not a git-diff worker');
    }

    // Multi-user mode must run git as the session's effective spawn user
    // (the OS user that owns the worktree), NOT the authenticated viewer.
    // For shared sessions the spawn user is the shared account — using the
    // viewer's identity would reintroduce dubious-ownership errors on
    // user-owned worktrees.
    const spawnUsername = await resolveSpawnUsername(session.createdBy, userRepository);

    const { resolveBaseSpec, getDiffData } = await import('../services/git-diff-service.js');
    const resolved = await resolveBaseSpec(worker.baseCommit, session.locationPath, spawnUsername);
    if (!resolved) {
      throw new ValidationError(`Could not resolve diff base: ${worker.baseCommit}`);
    }
    const diffData = await getDiffData(session.locationPath, resolved, spawnUsername);

    return c.json(diffData);
  })
  .get('/:sessionId/workers/:workerId/diff/file', async (c) => {
    const sessionId = c.req.param('sessionId');
    const workerId = c.req.param('workerId');
    const filePath = c.req.query('path');

    if (!filePath) {
      throw new ValidationError('path query parameter is required');
    }

    const { sessionManager, userRepository } = c.get('appContext');
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    const worker = session.workers.find(w => w.id === workerId);
    if (!worker) {
      throw new NotFoundError('Worker');
    }

    if (worker.type !== 'git-diff') {
      throw new ValidationError('Worker is not a git-diff worker');
    }

    // See GET /diff above for the shared-session correctness reason.
    // Resolve the spawn user from session.createdBy, not the viewer.
    const spawnUsername = await resolveSpawnUsername(session.createdBy, userRepository);

    const { resolveBaseSpec, getFileDiff } = await import('../services/git-diff-service.js');
    const resolved = await resolveBaseSpec(worker.baseCommit, session.locationPath, spawnUsername);
    if (!resolved) {
      throw new ValidationError(`Could not resolve diff base: ${worker.baseCommit}`);
    }
    const rawDiff = await getFileDiff(session.locationPath, resolved, filePath, spawnUsername);

    return c.json({ rawDiff });
  })
  // List one directory level of a file-viewer worker's session directory
  .get('/:sessionId/workers/:workerId/files/tree', async (c) => {
    const { locationPath, requestUser } = await resolveFileViewerTarget(
      c.get('appContext'),
      c.get('authUser'),
      c.req.param('sessionId'),
      c.req.param('workerId'),
    );

    // The empty string is the root of the session directory.
    const dir = c.req.query('path') ?? '';

    return c.json(await listDirectory(locationPath, dir, requestUser));
  })
  // Read one file of a file-viewer worker's session directory
  .get('/:sessionId/workers/:workerId/files/content', async (c) => {
    const { locationPath, requestUser } = await resolveFileViewerTarget(
      c.get('appContext'),
      c.get('authUser'),
      c.req.param('sessionId'),
      c.req.param('workerId'),
    );

    const filePath = c.req.query('path');
    if (!filePath) {
      throw new ValidationError('path query parameter is required');
    }

    return c.json(await readFileContent(locationPath, filePath, requestUser));
  });

export { workers };

/**
 * @internal Exported for the real-fs regression test in
 * `workers-upload-dir-real-fs.test.ts`. Production callers should never
 * reach for these; they go through the route handler.
 */
export const __TESTING__ = {
  ensureUploadDir,
  resolveUploadDir,
  resolveUploadDirContract,
};
