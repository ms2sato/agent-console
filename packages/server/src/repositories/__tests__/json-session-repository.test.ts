import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import type { PersistedSession, PersistedWorktreeSession } from '../persisted-types.js';
import type { SessionUpdateFields } from '../session-repository.js';
import { JsonSessionRepository } from '../json-session-repository.js';
import {
  setupTestConfigDir,
  cleanupTestConfigDir,
} from '../../__tests__/utils/mock-fs-helper.js';
import {
  buildPersistedQuickSession,
  buildPersistedWorktreeSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
} from '../../__tests__/utils/build-test-data.js';

describe('JsonSessionRepository', () => {
  const TEST_CONFIG_DIR = '/test/config';
  let sessionsFilePath: string;
  let repository: JsonSessionRepository;

  beforeEach(() => {
    setupTestConfigDir(TEST_CONFIG_DIR);
    sessionsFilePath = path.join(TEST_CONFIG_DIR, 'sessions.json');
    repository = new JsonSessionRepository(sessionsFilePath);
  });

  afterEach(() => {
    cleanupTestConfigDir();
  });

  describe('findAll', () => {
    it('should return empty array when no sessions file exists', async () => {
      const sessions = await repository.findAll();
      expect(sessions).toEqual([]);
    });

    it('should return empty array when file contains empty array', async () => {
      fs.writeFileSync(sessionsFilePath, JSON.stringify([]));

      const sessions = await repository.findAll();
      expect(sessions).toEqual([]);
    });

    it('should return all sessions from file', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1' }),
        buildPersistedQuickSession({ id: 'session-2' }),
        buildPersistedWorktreeSession({ id: 'session-3' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(3);
      expect(sessions[0].id).toBe('session-1');
      expect(sessions[1].id).toBe('session-2');
      expect(sessions[2].id).toBe('session-3');
    });

    it('should return sessions with workers', async () => {
      const testSession = buildPersistedQuickSession({
        id: 'session-with-workers',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1', name: 'Agent Worker' }),
          buildPersistedTerminalWorker({ id: 'worker-2', name: 'Terminal', pid: 54321 }),
        ],
      });
      fs.writeFileSync(sessionsFilePath, JSON.stringify([testSession], null, 2));

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(1);
      expect(sessions[0].workers.length).toBe(2);
      expect(sessions[0].workers[0].id).toBe('worker-1');
      expect(sessions[0].workers[1].type).toBe('terminal');
    });
  });

  describe('findById', () => {
    it('should return session if exists', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1' }),
        buildPersistedWorktreeSession({ id: 'session-2', repositoryId: 'repo-1' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const session = await repository.findById('session-2');

      expect(session).not.toBeNull();
      expect(session?.id).toBe('session-2');
      expect(session?.type).toBe('worktree');
      if (session?.type === 'worktree') {
        expect(session.repositoryId).toBe('repo-1');
      }
    });

    it('should return null if session not found', async () => {
      const testSessions = [buildPersistedQuickSession({ id: 'session-1' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const session = await repository.findById('non-existent');

      expect(session).toBeNull();
    });

    it("should return null when file doesn't exist", async () => {
      const session = await repository.findById('any-id');

      expect(session).toBeNull();
    });
  });

  describe('findByServerPid', () => {
    it('should return sessions matching the given PID', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
        buildPersistedQuickSession({ id: 'session-3', serverPid: 1000 }),
        buildPersistedWorktreeSession({ id: 'session-4', serverPid: 3000 }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findByServerPid(1000);

      expect(sessions.length).toBe(2);
      expect(sessions.map((s) => s.id).sort()).toEqual(['session-1', 'session-3']);
    });

    it('should return empty array if no sessions match', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findByServerPid(9999);

      expect(sessions).toEqual([]);
    });

    it("should return empty array when file doesn't exist", async () => {
      const sessions = await repository.findByServerPid(1000);

      expect(sessions).toEqual([]);
    });
  });

  describe('findAllSessionRefs', () => {
    it('returns an empty array when no sessions file exists', async () => {
      expect(await repository.findAllSessionRefs()).toEqual([]);
    });

    it('maps a worktree and a quick session to their ref shape', async () => {
      const testSessions = [
        buildPersistedWorktreeSession({
          id: 'worktree-session',
          repositoryId: 'repo-1',
          title: 'Worktree Title',
          createdBy: 'user-1',
          recoveryState: 'orphaned',
          orphanedReason: 'worktree-missing',
        }),
        buildPersistedQuickSession({ id: 'quick-session' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const refs = await repository.findAllSessionRefs();
      expect(refs).toHaveLength(2);

      const worktreeRef = refs.find((r) => r.id === 'worktree-session');
      expect(worktreeRef).toEqual({
        id: 'worktree-session',
        title: 'Worktree Title',
        repositoryId: 'repo-1',
        locationPath: '/test/worktree',
        createdBy: 'user-1',
        recoveryState: 'orphaned',
        orphanedReason: 'worktree-missing',
      });

      const quickRef = refs.find((r) => r.id === 'quick-session');
      expect(quickRef).toEqual({
        id: 'quick-session',
        title: null,
        repositoryId: null,
        locationPath: '/test/quick',
        createdBy: null,
        recoveryState: null,
        orphanedReason: null,
      });
    });
  });

  describe('findPaused', () => {
    it('should return sessions with null serverPid', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: undefined }),
        buildPersistedWorktreeSession({ id: 'session-3', serverPid: undefined }),
        buildPersistedQuickSession({ id: 'session-4', serverPid: 2000 }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findPaused();

      expect(sessions.length).toBe(2);
      expect(sessions.map((s) => s.id).sort()).toEqual(['session-2', 'session-3']);
    });

    it('should return empty array if no paused sessions', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findPaused();

      expect(sessions).toEqual([]);
    });

    it("should return empty array when file doesn't exist", async () => {
      const sessions = await repository.findPaused();

      expect(sessions).toEqual([]);
    });

    it('should include workers in paused sessions', async () => {
      const testSession = buildPersistedWorktreeSession({
        id: 'paused-session',
        serverPid: undefined,
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1', name: 'Agent Worker' }),
        ],
      });
      fs.writeFileSync(sessionsFilePath, JSON.stringify([testSession], null, 2));

      const sessions = await repository.findPaused();

      expect(sessions.length).toBe(1);
      expect(sessions[0].workers.length).toBe(1);
      expect(sessions[0].workers[0].id).toBe('worker-1');
    });

    it('should exclude orphaned sessions even when serverPid is null/undefined', async () => {
      // Orphaned sessions share the "serverPid unset" marker with paused
      // sessions but must not be offered for auto-resume.
      const testSessions: PersistedSession[] = [
        buildPersistedWorktreeSession({
          id: 'healthy-paused',
          serverPid: undefined,
          recoveryState: 'healthy',
        }),
        buildPersistedWorktreeSession({
          id: 'orphaned-session',
          serverPid: undefined,
          recoveryState: 'orphaned',
          orphanedAt: 1700000000000,
          orphanedReason: 'path_resolution_failed',
        }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const sessions = await repository.findPaused();

      expect(sessions.length).toBe(1);
      expect(sessions[0].id).toBe('healthy-paused');
    });
  });

  describe('findSessionRefsByRepositoryId', () => {
    it("returns the repository's worktree sessions and excludes quick sessions and other repositories", async () => {
      // quick-same-repo-id shares `repo-x` under a (persisted-shape-only)
      // repositoryId field a quick session never legitimately carries, so
      // the type check -- not just the repositoryId check -- is what excludes
      // it; without this fixture, removing the `type === 'worktree'` filter
      // would leave this test passing.
      const quickSameRepoId = {
        ...buildPersistedQuickSession({ id: 'quick-same-repo-id' }),
        repositoryId: 'repo-x',
      };
      const testSessions = [
        buildPersistedWorktreeSession({ id: 'repo-x-1', repositoryId: 'repo-x', title: 'First', worktreeId: 'ops/watch' }),
        buildPersistedWorktreeSession({ id: 'repo-x-2', repositoryId: 'repo-x', worktreeId: 'main' }),
        buildPersistedWorktreeSession({ id: 'repo-y-1', repositoryId: 'repo-y' }),
        buildPersistedQuickSession({ id: 'quick-1' }),
        quickSameRepoId,
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');

      expect(refs.map((r) => r.id).sort()).toEqual(['repo-x-1', 'repo-x-2']);
      expect(refs).toContainEqual({ id: 'repo-x-1', title: 'First', worktreeId: 'ops/watch' });
      expect(refs).toContainEqual({ id: 'repo-x-2', title: null, worktreeId: 'main' });
    });

    it('returns an empty array when no row references the repository', async () => {
      const testSessions = [
        buildPersistedWorktreeSession({ id: 'repo-y-1', repositoryId: 'repo-y' }),
        buildPersistedQuickSession({ id: 'quick-1' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      expect(await repository.findSessionRefsByRepositoryId('repo-x')).toEqual([]);
    });
  });

  describe('update', () => {
    it('should return false when session does not exist', async () => {
      const testSessions = [buildPersistedQuickSession({ id: 'session-1' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const result = await repository.update('non-existent', { title: 'New Title' });

      expect(result).toBe(false);
    });

    it('should return false when file does not exist', async () => {
      const result = await repository.update('any-id', { title: 'New Title' });

      expect(result).toBe(false);
    });

    it('should persist recoveryState, orphanedAt, and orphanedReason (Issue #1210)', async () => {
      // These three fields were silently dropped by update() — the write
      // reported success but the JSON file never reflected the change.
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', locationPath: '/some/path' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const result = await repository.update('session-1', {
        recoveryState: 'orphaned',
        orphanedAt: 1700000000000,
        orphanedReason: 'path_resolution_failed',
      });

      expect(result).toBe(true);

      const reloaded = await repository.findById('session-1');
      expect(reloaded?.recoveryState).toBe('orphaned');
      expect(reloaded?.orphanedAt).toBe(1700000000000);
      expect(reloaded?.orphanedReason).toBe('path_resolution_failed');
    });

    it('should clear orphanedAt and orphanedReason when explicitly set to null', async () => {
      const testSessions = [
        buildPersistedWorktreeSession({
          id: 'session-1',
          recoveryState: 'orphaned',
          orphanedAt: 1700000000000,
          orphanedReason: 'path_resolution_failed',
        }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      await repository.update('session-1', {
        recoveryState: 'healthy',
        orphanedAt: null,
        orphanedReason: null,
      });

      const reloaded = await repository.findById('session-1');
      expect(reloaded?.recoveryState).toBe('healthy');
      expect(reloaded?.orphanedAt).toBeUndefined();
      expect(reloaded?.orphanedReason).toBeUndefined();
    });

    it('should not modify recoveryState/orphanedAt/orphanedReason when not provided', async () => {
      const testSessions = [
        buildPersistedWorktreeSession({
          id: 'session-1',
          recoveryState: 'orphaned',
          orphanedAt: 1700000000000,
          orphanedReason: 'path_resolution_failed',
        }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      await repository.update('session-1', { title: 'New Title' });

      const reloaded = await repository.findById('session-1');
      expect(reloaded?.title).toBe('New Title');
      expect(reloaded?.recoveryState).toBe('orphaned');
      expect(reloaded?.orphanedAt).toBe(1700000000000);
      expect(reloaded?.orphanedReason).toBe('path_resolution_failed');
    });

    it('should update pre-existing supported fields (non-regression)', async () => {
      const testSessions = [
        buildPersistedWorktreeSession({
          id: 'session-1',
          title: 'Original Title',
          initialPrompt: 'Original Prompt',
          locationPath: '/original/path',
          serverPid: 1000,
          worktreeId: 'main',
          pausedAt: undefined,
        }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const result = await repository.update('session-1', {
        serverPid: null,
        title: 'Updated Title',
        initialPrompt: 'Updated Prompt',
        locationPath: '/updated/path',
        worktreeId: 'feature-branch',
        pause: { pausedAt: '2024-01-01T00:00:00.000Z', origin: 'user' },
      });

      expect(result).toBe(true);
      const reloaded = await repository.findById('session-1');
      expect(reloaded?.serverPid).toBeUndefined();
      expect(reloaded?.title).toBe('Updated Title');
      expect(reloaded?.initialPrompt).toBe('Updated Prompt');
      expect(reloaded?.locationPath).toBe('/updated/path');
      expect(reloaded?.pausedAt).toBe('2024-01-01T00:00:00.000Z');
      if (reloaded?.type === 'worktree') {
        expect(reloaded.worktreeId).toBe('feature-branch');
      }
    });

    for (const [name, stored, found, kept] of [
      ['a row with no pause, none found', undefined, null, false],
      ['a row with no pause, one found', undefined, '2025-01-01T00:00:00.000Z', false],
      ['a row that still holds the pause found', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', false],
      ['a row paused anew, another found', '2025-02-02T00:00:00.000Z', '2025-01-01T00:00:00.000Z', true],
      ['a row paused anew, none found', '2025-02-02T00:00:00.000Z', null, true],
    ] as const) {
      it(`restorePause on ${name} ${kept ? 'keeps that pause' : 'writes the pause'}`, async () => {
        await repository.save(
          buildPersistedQuickSession({
            id: 'restored',
            serverPid: 4242,
            ...(stored && { pausedAt: stored, pausedOrigin: 'user' as const }),
          }),
        );
        const pause = { pausedAt: '2025-03-03T00:00:00.000Z', origin: 'server' as const };

        expect(await repository.restorePause('restored', found, pause)).toBe(true);

        const row = await repository.findById('restored');
        expect(row?.serverPid).toBeUndefined();
        expect([row?.pausedAt, row?.pausedOrigin]).toEqual(
          kept ? [stored, 'user'] : [pause.pausedAt, pause.origin],
        );
      });
    }

    it('setPauseOrigin changes who paused, over the pause named and no other', async () => {
      const pausedAt = '2025-01-01T00:00:00.000Z';
      await repository.save(
        buildPersistedQuickSession({ id: 'joined', serverPid: 4242, pausedAt, pausedOrigin: 'server' }),
      );
      await repository.save(buildPersistedQuickSession({ id: 'running', serverPid: 4242 }));

      expect(await repository.setPauseOrigin('joined', '2024-01-01T00:00:00.000Z', 'user')).toBe(false);
      expect(await repository.setPauseOrigin('running', pausedAt, 'user')).toBe(false);
      expect(await repository.setPauseOrigin('non-existent', pausedAt, 'user')).toBe(false);
      expect((await repository.findById('joined'))?.pausedOrigin).toBe('server');
      const running = await repository.findById('running');
      expect([running?.serverPid, running?.pausedAt, running?.pausedOrigin]).toEqual([4242, undefined, undefined]);

      expect(await repository.setPauseOrigin('joined', pausedAt, 'user')).toBe(true);
      const row = await repository.findById('joined');
      expect([row?.serverPid, row?.pausedAt, row?.pausedOrigin]).toEqual([4242, pausedAt, 'user']);
    });

    it('restorePause answers false for a session that is not there', async () => {
      const pause = { pausedAt: '2025-03-03T00:00:00.000Z', origin: 'server' as const };

      expect(await repository.restorePause('non-existent', null, pause)).toBe(false);
    });

    it('stores no origin without a pause time, and clears both together', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'stray', pausedOrigin: 'server' }));
      expect((await repository.findById('stray'))?.pausedOrigin).toBeUndefined();

      await repository.update('stray', { pause: { pausedAt: '2025-01-01T00:00:00.000Z', origin: 'user' } });
      await repository.update('stray', { pause: null });

      const cleared = await repository.findById('stray');
      expect(cleared?.pausedAt).toBeUndefined();
      expect(cleared?.pausedOrigin).toBeUndefined();
    });

    it('should not set worktreeId on a quick session', async () => {
      const testSessions = [buildPersistedQuickSession({ id: 'session-1' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      await repository.update('session-1', { worktreeId: 'ignored' });

      const reloaded = await repository.findById('session-1');
      expect(reloaded && 'worktreeId' in reloaded).toBe(false);
    });

    it('should reproduce the detectOrphans() write shape end-to-end via re-read', async () => {
      // Mirrors the exact update() call shape used by
      // SessionInitializationService.detectOrphans() in
      // session-initialization-service.ts, so a regression in the allowlist
      // used by that production call site is caught here too.
      const testSessions = [
        buildPersistedWorktreeSession({
          id: 'orphan-candidate',
          locationPath: '/some/path',
          serverPid: undefined,
        }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const now = 1700000000000;
      const result = await repository.update('orphan-candidate', {
        recoveryState: 'orphaned',
        orphanedAt: now,
        orphanedReason: 'path_resolution_failed',
      });
      expect(result).toBe(true);

      // Re-read from a fresh findAll() call (new file read), not the same
      // in-memory reference, to confirm the write actually landed on disk.
      const all = await repository.findAll();
      const persisted = all.find((s) => s.id === 'orphan-candidate');
      expect(persisted).toBeDefined();
      expect(persisted?.recoveryState).toBe('orphaned');
      expect(persisted?.orphanedAt).toBe(now);
      expect(persisted?.orphanedReason).toBe('path_resolution_failed');
    });

    it('should persist every field declared in SessionUpdateFields (compile-enforced full coverage)', async () => {
      // `satisfies Required<SessionUpdateFields>` forces this fixture to name
      // every field in the interface. Adding a field to SessionUpdateFields
      // without adding it here is a TS compile error — a structural guard
      // (not just review discipline) against a future field silently
      // landing in one backend's update() allowlist but not another's.
      const FULL_UPDATE = {
        serverPid: 424242,
        title: 'Full Update Title',
        initialPrompt: 'Full Update Prompt',
        locationPath: '/full/update/path',
        worktreeId: 'full-update-worktree',
        pause: { pausedAt: '2025-01-01T00:00:00.000Z', origin: 'server' },
        recoveryState: 'orphaned',
        orphanedAt: 1700000000000,
        orphanedReason: 'full_update_test',
        parentSessionId: 'full-update-parent-session',
        parentWorkerId: 'full-update-parent-worker',
      } satisfies Required<SessionUpdateFields>;

      const testSessions = [buildPersistedWorktreeSession({ id: 'full-coverage-session' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      const result = await repository.update('full-coverage-session', FULL_UPDATE);
      expect(result).toBe(true);

      const reloaded = await repository.findById('full-coverage-session');
      expect(reloaded).not.toBeNull();
      // The fixture is always built via `buildPersistedWorktreeSession`, so
      // narrowing to that one concrete union member is a legitimate
      // single-step assertion (no `unknown` bridge needed).
      const reloadedWorktreeSession = reloaded as PersistedWorktreeSession;
      const { pause, ...plain } = FULL_UPDATE;
      for (const key of Object.keys(plain) as Array<keyof typeof plain>) {
        expect(reloadedWorktreeSession[key]).toBe(plain[key]);
      }
      expect(reloadedWorktreeSession.pausedAt).toBe(pause.pausedAt);
      expect(reloadedWorktreeSession.pausedOrigin).toBe(pause.origin);
    });
  });

  describe('save', () => {
    it("should create new session when it doesn't exist", async () => {
      const newSession = buildPersistedQuickSession({ id: 'new-session' });

      await repository.save(newSession);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
      expect(savedSessions[0].id).toBe('new-session');
    });

    it('should update existing session when it exists', async () => {
      const initialSession = buildPersistedQuickSession({ id: 'session-1', title: 'Original Title' });
      fs.writeFileSync(sessionsFilePath, JSON.stringify([initialSession], null, 2));

      const updatedSession = buildPersistedQuickSession({ id: 'session-1', title: 'Updated Title' });
      await repository.save(updatedSession);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
      expect(savedSessions[0].title).toBe('Updated Title');
    });

    it('should preserve other sessions when saving', async () => {
      const existingSessions = [
        buildPersistedQuickSession({ id: 'session-1' }),
        buildPersistedQuickSession({ id: 'session-2' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(existingSessions, null, 2));

      const newSession = buildPersistedQuickSession({ id: 'session-3' });
      await repository.save(newSession);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(3);
      expect(savedSessions.map((s: PersistedSession) => s.id).sort()).toEqual([
        'session-1',
        'session-2',
        'session-3',
      ]);
    });

    it("should create file if it doesn't exist", async () => {
      expect(fs.existsSync(sessionsFilePath)).toBe(false);

      const newSession = buildPersistedQuickSession({ id: 'first-session' });
      await repository.save(newSession);

      expect(fs.existsSync(sessionsFilePath)).toBe(true);
      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
    });

    it('should save session with workers', async () => {
      const sessionWithWorkers = buildPersistedQuickSession({
        id: 'session-with-workers',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });

      await repository.save(sessionWithWorkers);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions[0].workers.length).toBe(2);
    });
  });

  describe('saveAll', () => {
    it('should replace all sessions in file', async () => {
      const initialSessions = [
        buildPersistedQuickSession({ id: 'old-1' }),
        buildPersistedQuickSession({ id: 'old-2' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(initialSessions, null, 2));

      const newSessions = [
        buildPersistedQuickSession({ id: 'new-1' }),
        buildPersistedWorktreeSession({ id: 'new-2' }),
        buildPersistedQuickSession({ id: 'new-3' }),
      ];
      await repository.saveAll(newSessions);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(3);
      expect(savedSessions.map((s: PersistedSession) => s.id).sort()).toEqual([
        'new-1',
        'new-2',
        'new-3',
      ]);
    });

    it('should handle empty array', async () => {
      const initialSessions = [buildPersistedQuickSession({ id: 'session-1' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(initialSessions, null, 2));

      await repository.saveAll([]);

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions).toEqual([]);
    });

    it("should create file if it doesn't exist", async () => {
      expect(fs.existsSync(sessionsFilePath)).toBe(false);

      const sessions = [buildPersistedQuickSession({ id: 'session-1' })];
      await repository.saveAll(sessions);

      expect(fs.existsSync(sessionsFilePath)).toBe(true);
      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
    });
  });

  describe('delete', () => {
    it('should remove session by id', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1' }),
        buildPersistedQuickSession({ id: 'session-2' }),
        buildPersistedQuickSession({ id: 'session-3' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      await repository.delete('session-2');

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(2);
      expect(savedSessions.map((s: PersistedSession) => s.id).sort()).toEqual([
        'session-1',
        'session-3',
      ]);
    });

    it('should not affect other sessions', async () => {
      const testSessions = [
        buildPersistedQuickSession({ id: 'session-1', title: 'First' }),
        buildPersistedWorktreeSession({ id: 'session-2', repositoryId: 'repo-1' }),
      ];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      await repository.delete('session-1');

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
      expect(savedSessions[0].id).toBe('session-2');
      expect(savedSessions[0].type).toBe('worktree');
      expect(savedSessions[0].repositoryId).toBe('repo-1');
    });

    it("should not fail if session doesn't exist", async () => {
      const testSessions = [buildPersistedQuickSession({ id: 'session-1' })];
      fs.writeFileSync(sessionsFilePath, JSON.stringify(testSessions, null, 2));

      // Should not throw
      await repository.delete('non-existent-session');

      const fileContent = fs.readFileSync(sessionsFilePath, 'utf-8');
      const savedSessions = JSON.parse(fileContent);
      expect(savedSessions.length).toBe(1);
      expect(savedSessions[0].id).toBe('session-1');
    });

    it("should not fail when file doesn't exist", async () => {
      // Should not throw even when file doesn't exist
      await expect(repository.delete('any-session')).resolves.toBeUndefined();
    });
  });

  describe('atomic write behavior', () => {
    it('should not leave temp files on successful write', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'test' }));

      const files = fs.readdirSync(TEST_CONFIG_DIR);
      const tempFiles = files.filter((f: string) => f.endsWith('.tmp'));
      expect(tempFiles).toEqual([]);
    });

    it('should write formatted JSON', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'test' }));

      const content = fs.readFileSync(sessionsFilePath, 'utf-8');
      // Should be formatted with indentation (2 spaces)
      expect(content).toContain('{\n  ');
    });
  });
  describe('executor argument', () => {
    // A JSON file has no database handle: the optional argument is accepted
    // (the interface declares it) and ignored. Compiling these calls is the pin.
    it('save, saveAll and delete accept an undefined executor and behave as without it', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'json-1' }), undefined);
      await repository.saveAll([buildPersistedQuickSession({ id: 'json-1' }), buildPersistedQuickSession({ id: 'json-2' })], undefined);
      await repository.delete('json-1', undefined);

      expect((await repository.findAll()).map((s) => s.id)).toEqual(['json-2']);
    });
  });

});
