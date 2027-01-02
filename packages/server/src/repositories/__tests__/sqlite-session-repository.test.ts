import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Kysely, sql } from 'kysely';
import { BunSqliteDialect } from 'kysely-bun-sqlite';
import { Database as BunDatabase } from 'bun:sqlite';
import { SqliteSessionRepository, listSessionDataScopeSlugs } from '../sqlite-session-repository.js';
import { createDatabaseForTest } from '../../database/connection.js';
import type { Database } from '../../database/schema.js';
import type { SessionUpdateFields } from '../session-repository.js';
import type { PersistedWorktreeSession } from '../persisted-types.js';
import {
  buildPersistedQuickSession,
  buildPersistedWorktreeSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildPersistedGitDiffWorker,
  buildPersistedEmbeddedAgentWorker,
} from '../../__tests__/utils/build-test-data.js';

const NOW_ISO8601 = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

describe('SqliteSessionRepository', () => {
  let bunDb: BunDatabase;
  let db: Kysely<Database>;
  let repository: SqliteSessionRepository;

  beforeEach(async () => {
    // Create in-memory database
    bunDb = new BunDatabase(':memory:');
    bunDb.exec('PRAGMA foreign_keys = ON;');

    db = new Kysely<Database>({
      dialect: new BunSqliteDialect({ database: bunDb }),
    });

    // Create tables manually (not using migration functions to avoid interference)
    await db.schema
      .createTable('sessions')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('type', 'text', (col) => col.notNull())
      .addColumn('location_path', 'text', (col) => col.notNull())
      .addColumn('server_pid', 'integer')
      .addColumn('created_at', 'text', (col) => col.notNull().defaultTo(NOW_ISO8601))
      .addColumn('updated_at', 'text', (col) => col.notNull().defaultTo(NOW_ISO8601))
      .addColumn('initial_prompt', 'text')
      .addColumn('initial_prompt_delivered', 'integer')
      .addColumn('title', 'text')
      .addColumn('repository_id', 'text')
      .addColumn('worktree_id', 'text')
      .addColumn('paused_at', 'text')
      .addColumn('paused_origin', 'text')
      .addColumn('parent_session_id', 'text')
      .addColumn('parent_worker_id', 'text')
      .addColumn('created_by', 'text')
      .addColumn('initiated_by', 'text')
      .addColumn('data_scope', 'text')
      .addColumn('data_scope_slug', 'text')
      .addColumn('recovery_state', 'text', (col) => col.notNull().defaultTo('healthy'))
      .addColumn('orphaned_at', 'integer')
      .addColumn('orphaned_reason', 'text')
      .execute();

    await db.schema
      .createTable('workers')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('session_id', 'text', (col) =>
        col.notNull().references('sessions.id').onDelete('cascade')
      )
      .addColumn('type', 'text', (col) => col.notNull())
      .addColumn('name', 'text', (col) => col.notNull())
      .addColumn('created_at', 'text', (col) => col.notNull().defaultTo(NOW_ISO8601))
      .addColumn('updated_at', 'text', (col) => col.notNull().defaultTo(NOW_ISO8601))
      .addColumn('pid', 'integer')
      .addColumn('agent_id', 'text')
      .addColumn('base_commit', 'text')
      .addColumn('embedded_agent_id', 'text')
      .addColumn('deliver_initial_prompt_on_activation', 'integer')
      .addColumn('sdk_session_id', 'text')
      .addColumn('auto_compaction', 'integer', (col) => col.notNull().defaultTo(1))
      .addColumn('model', 'text')
      .addColumn('reasoning_effort', 'text')
      .addColumn('context_window_tokens', 'integer')
      .execute();

    repository = new SqliteSessionRepository(db);
  });

  afterEach(async () => {
    await db.destroy();
    bunDb.close();
  });

  // ========== Test Suites ==========

  describe('findAll', () => {
    it('should return empty array when no sessions exist', async () => {
      const sessions = await repository.findAll();
      expect(sessions).toEqual([]);
    });

    it('should return all sessions with their workers', async () => {
      const session1 = buildPersistedQuickSession({ id: 'session-1' });
      const session2 = buildPersistedWorktreeSession({ id: 'session-2' });

      await repository.save(session1);
      await repository.save(session2);

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(2);
      expect(sessions.map((s) => s.id).sort()).toEqual(['session-1', 'session-2']);
    });

    it('should correctly hydrate worktree sessions', async () => {
      const worktreeSession = buildPersistedWorktreeSession({
        id: 'worktree-session',
        repositoryId: 'repo-123',
        worktreeId: 'feature-branch',
        locationPath: '/projects/repo/worktrees/feature-branch',
        title: 'Feature Work',
        initialPrompt: 'Implement feature X',
      });

      await repository.save(worktreeSession);

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(1);
      const retrieved = sessions[0];
      expect(retrieved.type).toBe('worktree');
      expect(retrieved.id).toBe('worktree-session');
      expect(retrieved.locationPath).toBe('/projects/repo/worktrees/feature-branch');
      expect(retrieved.title).toBe('Feature Work');
      expect(retrieved.initialPrompt).toBe('Implement feature X');

      if (retrieved.type === 'worktree') {
        expect(retrieved.repositoryId).toBe('repo-123');
        expect(retrieved.worktreeId).toBe('feature-branch');
      }
    });

    it('should correctly hydrate quick sessions', async () => {
      const quickSession = buildPersistedQuickSession({
        id: 'quick-session',
        locationPath: '/home/user/project',
        title: 'Quick Task',
        initialPrompt: 'Fix bug',
      });

      await repository.save(quickSession);

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(1);
      const retrieved = sessions[0];
      expect(retrieved.type).toBe('quick');
      expect(retrieved.id).toBe('quick-session');
      expect(retrieved.locationPath).toBe('/home/user/project');
      expect(retrieved.title).toBe('Quick Task');
      expect(retrieved.initialPrompt).toBe('Fix bug');
    });

    it('should return sessions with their workers', async () => {
      const sessionWithWorkers = buildPersistedQuickSession({
        id: 'session-with-workers',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });

      await repository.save(sessionWithWorkers);

      const sessions = await repository.findAll();

      expect(sessions.length).toBe(1);
      expect(sessions[0].workers.length).toBe(2);
      expect(sessions[0].workers.map((w) => w.id).sort()).toEqual(['worker-1', 'worker-2']);
    });
  });

  describe('findById', () => {
    it('should return session if exists', async () => {
      const session = buildPersistedWorktreeSession({
        id: 'find-me',
        repositoryId: 'repo-1',
        title: 'Find Me',
      });

      await repository.save(session);

      const found = await repository.findById('find-me');

      expect(found).not.toBeNull();
      expect(found?.id).toBe('find-me');
      expect(found?.title).toBe('Find Me');
      if (found?.type === 'worktree') {
        expect(found.repositoryId).toBe('repo-1');
      }
    });

    it('should return null if session not found', async () => {
      const session = buildPersistedQuickSession({ id: 'existing-session' });
      await repository.save(session);

      const found = await repository.findById('non-existent');

      expect(found).toBeNull();
    });

    it('should return null when no sessions exist', async () => {
      const found = await repository.findById('any-id');
      expect(found).toBeNull();
    });

    it('should include workers in returned session', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-with-workers',
        workers: [
          buildPersistedAgentWorker({ id: 'agent-1', name: 'Claude' }),
          buildPersistedTerminalWorker({ id: 'terminal-1', name: 'Shell' }),
        ],
      });

      await repository.save(session);

      const found = await repository.findById('session-with-workers');

      expect(found).not.toBeNull();
      expect(found?.workers.length).toBe(2);
      expect(found?.workers.find((w) => w.id === 'agent-1')?.name).toBe('Claude');
      expect(found?.workers.find((w) => w.id === 'terminal-1')?.name).toBe('Shell');
    });
  });

  describe('findByServerPid', () => {
    it('should return sessions matching the given PID', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
        buildPersistedQuickSession({ id: 'session-3', serverPid: 1000 }),
        buildPersistedWorktreeSession({ id: 'session-4', serverPid: 3000 }),
      ];

      for (const session of sessions) {
        await repository.save(session);
      }

      const found = await repository.findByServerPid(1000);

      expect(found.length).toBe(2);
      expect(found.map((s) => s.id).sort()).toEqual(['session-1', 'session-3']);
    });

    it('should return empty array if no sessions match', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
      ];

      for (const session of sessions) {
        await repository.save(session);
      }

      const found = await repository.findByServerPid(9999);

      expect(found).toEqual([]);
    });

    it('should return empty array when no sessions exist', async () => {
      const found = await repository.findByServerPid(1000);
      expect(found).toEqual([]);
    });

    it('should include workers for matched sessions', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-with-workers',
        serverPid: 5000,
        workers: [buildPersistedAgentWorker({ id: 'worker-1' })],
      });

      await repository.save(session);

      const found = await repository.findByServerPid(5000);

      expect(found.length).toBe(1);
      expect(found[0].workers.length).toBe(1);
      expect(found[0].workers[0].id).toBe('worker-1');
    });
  });

  describe('findPaused', () => {
    it('should return sessions with null serverPid', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: undefined }),
        buildPersistedWorktreeSession({ id: 'session-3', serverPid: undefined }),
        buildPersistedQuickSession({ id: 'session-4', serverPid: 2000 }),
      ];

      for (const session of sessions) {
        await repository.save(session);
      }

      const found = await repository.findPaused();

      expect(found.length).toBe(2);
      expect(found.map((s) => s.id).sort()).toEqual(['session-2', 'session-3']);
    });

    it('should return empty array if no paused sessions', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'session-1', serverPid: 1000 }),
        buildPersistedQuickSession({ id: 'session-2', serverPid: 2000 }),
      ];

      for (const session of sessions) {
        await repository.save(session);
      }

      const found = await repository.findPaused();

      expect(found).toEqual([]);
    });

    it('should return empty array when no sessions exist', async () => {
      const found = await repository.findPaused();
      expect(found).toEqual([]);
    });

    it('should include workers for paused sessions', async () => {
      const session = buildPersistedWorktreeSession({
        id: 'paused-session',
        serverPid: undefined,
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });

      await repository.save(session);

      const found = await repository.findPaused();

      expect(found.length).toBe(1);
      expect(found[0].workers.length).toBe(2);
      expect(found[0].workers.map((w) => w.id).sort()).toEqual(['worker-1', 'worker-2']);
    });

    it('should correctly hydrate worktree session metadata', async () => {
      const session = buildPersistedWorktreeSession({
        id: 'paused-worktree',
        serverPid: undefined,
        repositoryId: 'repo-123',
        worktreeId: 'feature-branch',
        title: 'Feature Work',
        initialPrompt: 'Implement feature X',
      });

      await repository.save(session);

      const found = await repository.findPaused();

      expect(found.length).toBe(1);
      expect(found[0].type).toBe('worktree');
      expect(found[0].title).toBe('Feature Work');
      expect(found[0].initialPrompt).toBe('Implement feature X');
      if (found[0].type === 'worktree') {
        expect(found[0].repositoryId).toBe('repo-123');
        expect(found[0].worktreeId).toBe('feature-branch');
      }
    });

    it('should exclude orphaned sessions even when serverPid is null', async () => {
      // An orphaned session also has serverPid = null but must NOT be
      // surfaced by findPaused — it is tracked separately for manual
      // deletion and can never be auto-resumed.
      const healthyPaused = buildPersistedWorktreeSession({
        id: 'healthy-paused',
        serverPid: null,
        recoveryState: 'healthy',
      });
      const orphaned = buildPersistedWorktreeSession({
        id: 'orphaned-session',
        serverPid: null,
        recoveryState: 'orphaned',
        orphanedAt: 1700000000000,
        orphanedReason: 'path_resolution_failed',
      });

      await repository.save(healthyPaused);
      await repository.save(orphaned);

      const found = await repository.findPaused();

      expect(found.length).toBe(1);
      expect(found[0].id).toBe('healthy-paused');
      // Orphan must not appear at all.
      expect(found.find((s) => s.id === 'orphaned-session')).toBeUndefined();
    });

  });

  describe('save', () => {
    it('should insert new session', async () => {
      const session = buildPersistedQuickSession({ id: 'new-session', title: 'New Session' });

      await repository.save(session);

      const found = await repository.findById('new-session');
      expect(found).not.toBeNull();
      expect(found?.title).toBe('New Session');
    });

    it('should update existing session', async () => {
      const session = buildPersistedQuickSession({ id: 'update-session', title: 'Original' });
      await repository.save(session);

      const updated = buildPersistedQuickSession({ id: 'update-session', title: 'Updated' });
      await repository.save(updated);

      const found = await repository.findById('update-session');
      expect(found?.title).toBe('Updated');

      // Verify only one session exists
      const all = await repository.findAll();
      expect(all.length).toBe(1);
    });

    it('should preserve created_at and update updated_at on update', async () => {
      const originalCreatedAt = '2024-01-01T00:00:00.000Z';
      const session = buildPersistedQuickSession({
        id: 'timestamp-test',
        title: 'Original',
        createdAt: originalCreatedAt,
      });
      await repository.save(session);

      // Get the original timestamps from database directly
      const originalRow = await db
        .selectFrom('sessions')
        .where('id', '=', 'timestamp-test')
        .select(['created_at', 'updated_at'])
        .executeTakeFirst();

      expect(originalRow?.created_at).toBe(originalCreatedAt);
      const originalUpdatedAt = originalRow?.updated_at;

      // Wait a bit to ensure different timestamp
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Update with a different createdAt (simulating real-world scenario where
      // the domain object might have different timestamp)
      const updated = buildPersistedQuickSession({
        id: 'timestamp-test',
        title: 'Updated',
        createdAt: '2024-06-01T00:00:00.000Z', // Different createdAt
      });
      await repository.save(updated);

      // Get timestamps after update
      const updatedRow = await db
        .selectFrom('sessions')
        .where('id', '=', 'timestamp-test')
        .select(['created_at', 'updated_at'])
        .executeTakeFirst();

      // created_at should NOT change (this was the bug!)
      expect(updatedRow?.created_at).toBe(originalCreatedAt);

      // updated_at should change
      expect(updatedRow?.updated_at).not.toBe(originalUpdatedAt);
    });

    it('should preserve worker created_at and update updated_at on session update', async () => {
      const originalWorkerCreatedAt = '2024-01-01T00:00:00.000Z';
      const session = buildPersistedQuickSession({
        id: 'worker-timestamp-test',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1',
            name: 'Original Worker',
            createdAt: originalWorkerCreatedAt,
          }),
        ],
      });
      await repository.save(session);

      // Get original worker timestamps from database directly
      const originalWorkerRow = await db
        .selectFrom('workers')
        .where('id', '=', 'worker-1')
        .select(['created_at', 'updated_at', 'name'])
        .executeTakeFirst();

      expect(originalWorkerRow?.created_at).toBe(originalWorkerCreatedAt);
      expect(originalWorkerRow?.name).toBe('Original Worker');
      const originalWorkerUpdatedAt = originalWorkerRow?.updated_at;

      // Wait a bit to ensure different timestamp
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Update session with modified worker (same ID, different data)
      const updated = buildPersistedQuickSession({
        id: 'worker-timestamp-test',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1', // Same ID
            name: 'Updated Worker',
            createdAt: '2024-06-01T00:00:00.000Z', // Different createdAt (simulates domain object)
          }),
        ],
      });
      await repository.save(updated);

      // Get worker timestamps after update
      const updatedWorkerRow = await db
        .selectFrom('workers')
        .where('id', '=', 'worker-1')
        .select(['created_at', 'updated_at', 'name'])
        .executeTakeFirst();

      // Worker created_at should NOT change (this was the bug - delete-and-reinsert would lose it)
      expect(updatedWorkerRow?.created_at).toBe(originalWorkerCreatedAt);

      // Worker updated_at should change
      expect(updatedWorkerRow?.updated_at).not.toBe(originalWorkerUpdatedAt);

      // Worker name should be updated
      expect(updatedWorkerRow?.name).toBe('Updated Worker');
    });

    it('should use upsert strategy for workers (not delete-and-reinsert)', async () => {
      // This test verifies the upsert strategy by checking that created_at is preserved
      // even when the worker is "updated" through a session save
      const originalCreatedAt = '2024-01-01T00:00:00.000Z';
      const session = buildPersistedQuickSession({
        id: 'upsert-test',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1',
            name: 'Original',
            pid: 1111,
            createdAt: originalCreatedAt,
          }),
        ],
      });
      await repository.save(session);

      // Get original created_at directly from database
      const originalRow = await db
        .selectFrom('workers')
        .where('id', '=', 'worker-1')
        .select(['created_at'])
        .executeTakeFirst();
      expect(originalRow?.created_at).toBe(originalCreatedAt);

      // Update session with same worker ID but different data
      const updated = buildPersistedQuickSession({
        id: 'upsert-test',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1', // Same ID
            name: 'Updated',
            pid: 9999, // Different PID
          }),
        ],
      });
      await repository.save(updated);

      // Verify worker was upserted (not deleted and re-inserted)
      const updatedRow = await db
        .selectFrom('workers')
        .where('id', '=', 'worker-1')
        .select(['created_at', 'name', 'pid'])
        .executeTakeFirst();

      // If delete-and-reinsert, created_at would be NEW timestamp
      // If upsert, created_at would be ORIGINAL timestamp
      expect(updatedRow?.created_at).toBe(originalCreatedAt);
      expect(updatedRow?.name).toBe('Updated');
      expect(updatedRow?.pid).toBe(9999);
    });

    it('should delete all workers when session is updated to have no workers', async () => {
      // Create session with workers
      const session = buildPersistedQuickSession({
        id: 'delete-all-workers-test',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });
      await repository.save(session);

      // Verify workers exist
      const beforeWorkers = await db
        .selectFrom('workers')
        .where('session_id', '=', 'delete-all-workers-test')
        .selectAll()
        .execute();
      expect(beforeWorkers.length).toBe(2);

      // Update to have no workers
      const updated = buildPersistedQuickSession({
        id: 'delete-all-workers-test',
        workers: [], // Empty
      });
      await repository.save(updated);

      // Verify all workers deleted
      const afterWorkers = await db
        .selectFrom('workers')
        .where('session_id', '=', 'delete-all-workers-test')
        .selectAll()
        .execute();
      expect(afterWorkers.length).toBe(0);
    });

    it('should save session with workers', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-with-workers',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
          buildPersistedGitDiffWorker({ id: 'worker-3' }),
        ],
      });

      await repository.save(session);

      const found = await repository.findById('session-with-workers');
      expect(found?.workers.length).toBe(3);
    });

    it('should replace workers on update (not append)', async () => {
      // Initial save with 2 workers
      const session = buildPersistedQuickSession({
        id: 'worker-replace-test',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });
      await repository.save(session);

      // Update with different workers
      const updated = buildPersistedQuickSession({
        id: 'worker-replace-test',
        workers: [buildPersistedGitDiffWorker({ id: 'worker-3' })],
      });
      await repository.save(updated);

      const found = await repository.findById('worker-replace-test');

      // Should only have the new worker, not old ones
      expect(found?.workers.length).toBe(1);
      expect(found?.workers[0].id).toBe('worker-3');
      expect(found?.workers[0].type).toBe('git-diff');
    });

    it('should handle transaction atomically', async () => {
      // Save a valid session first
      const validSession = buildPersistedQuickSession({
        id: 'valid-session',
        workers: [buildPersistedAgentWorker({ id: 'valid-worker' })],
      });
      await repository.save(validSession);

      // Verify the initial state
      const before = await repository.findById('valid-session');
      expect(before?.workers.length).toBe(1);
      expect(before?.workers[0].id).toBe('valid-worker');

      // Now try to update with new workers - should succeed atomically
      const updateSession = buildPersistedQuickSession({
        id: 'valid-session',
        workers: [
          buildPersistedTerminalWorker({ id: 'terminal-1' }),
          buildPersistedGitDiffWorker({ id: 'git-diff-1' }),
        ],
      });
      await repository.save(updateSession);

      // Verify all new workers are present
      const after = await repository.findById('valid-session');
      expect(after?.workers.length).toBe(2);
      expect(after?.workers.map((w) => w.id).sort()).toEqual(['git-diff-1', 'terminal-1']);
    });

    it('BUG POLARITY: persists a worker.sdkSessionId value set AFTER creation, on a SECOND (update-branch) save call', async () => {
      // The bug's shape is specifically the UPDATE (onConflict) branch of the
      // workers upsert silently omitting sdk_session_id from its
      // doUpdateSet field list -- the INSERT branch (`.values(workerRow)`)
      // was never broken, since it always writes every column. A test that
      // creates a worker WITH sdkSessionId already set and persists ONCE
      // would only exercise the INSERT branch and would pass even against
      // the pre-fix code, proving nothing. This test instead:
      //   1. Persists the worker with sdkSessionId: null (INSERT branch).
      //   2. Mutates sdkSessionId to a real value in memory.
      //   3. Persists AGAIN -- a distinct, second save() call -- which is
      //      the UPDATE/onConflict branch that was actually broken.
      //   4. Reads the row back directly from the database (not the
      //      in-memory object) and asserts the value matches.
      const worker = buildPersistedEmbeddedAgentWorker({ id: 'sdk-session-worker', sdkSessionId: null });
      const session = buildPersistedQuickSession({
        id: 'sdk-session-id-persistence-test',
        workers: [worker],
      });

      // Step 1: first save (INSERT branch) -- sdkSessionId still null.
      await repository.save(session);

      const afterInsert = await db
        .selectFrom('workers')
        .where('id', '=', 'sdk-session-worker')
        .select(['sdk_session_id'])
        .executeTakeFirst();
      expect(afterInsert?.sdk_session_id).toBeNull();

      // Step 2: mutate in memory, as EmbeddedAgentWorkerService does when a
      // real sdk-session-id event arrives from the subprocess.
      const updatedSession = buildPersistedQuickSession({
        id: 'sdk-session-id-persistence-test',
        workers: [
          buildPersistedEmbeddedAgentWorker({ id: 'sdk-session-worker', sdkSessionId: 'sdk-sess-real-value' }),
        ],
      });

      // Step 3: second, distinct save() call -- the UPDATE/onConflict branch.
      await repository.save(updatedSession);

      // Step 4: read back directly from the database, not the in-memory
      // object the repository was called with.
      const afterUpdate = await db
        .selectFrom('workers')
        .where('id', '=', 'sdk-session-worker')
        .select(['sdk_session_id'])
        .executeTakeFirst();
      expect(afterUpdate?.sdk_session_id).toBe('sdk-sess-real-value');
    });

    it('should preserve optional fields as undefined when null in database', async () => {
      const session = buildPersistedQuickSession({
        id: 'minimal-session',
        title: undefined,
        initialPrompt: undefined,
      });

      await repository.save(session);

      const found = await repository.findById('minimal-session');
      expect(found?.title).toBeUndefined();
      expect(found?.initialPrompt).toBeUndefined();
    });
  });

  describe('saveAll', () => {
    it('should replace all sessions', async () => {
      // Save initial sessions
      await repository.save(buildPersistedQuickSession({ id: 'old-1' }));
      await repository.save(buildPersistedQuickSession({ id: 'old-2' }));

      // Replace with new sessions
      const newSessions = [
        buildPersistedQuickSession({ id: 'new-1' }),
        buildPersistedWorktreeSession({ id: 'new-2' }),
        buildPersistedQuickSession({ id: 'new-3' }),
      ];

      await repository.saveAll(newSessions);

      const all = await repository.findAll();
      expect(all.length).toBe(3);
      expect(all.map((s) => s.id).sort()).toEqual(['new-1', 'new-2', 'new-3']);

      // Old sessions should be gone
      const old1 = await repository.findById('old-1');
      const old2 = await repository.findById('old-2');
      expect(old1).toBeNull();
      expect(old2).toBeNull();
    });

    it('should handle empty array', async () => {
      // Save initial sessions
      await repository.save(buildPersistedQuickSession({ id: 'session-1' }));
      await repository.save(buildPersistedQuickSession({ id: 'session-2' }));

      // Replace with empty array
      await repository.saveAll([]);

      const all = await repository.findAll();
      expect(all).toEqual([]);
    });

    it('should preserve all session types', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'quick-1' }),
        buildPersistedWorktreeSession({ id: 'worktree-1', repositoryId: 'repo-a' }),
        buildPersistedQuickSession({ id: 'quick-2' }),
        buildPersistedWorktreeSession({ id: 'worktree-2', repositoryId: 'repo-b' }),
      ];

      await repository.saveAll(sessions);

      const all = await repository.findAll();
      expect(all.length).toBe(4);

      const quickSessions = all.filter((s) => s.type === 'quick');
      const worktreeSessions = all.filter((s) => s.type === 'worktree');

      expect(quickSessions.length).toBe(2);
      expect(worktreeSessions.length).toBe(2);
    });

    it('should save sessions with workers', async () => {
      const sessions = [
        buildPersistedQuickSession({
          id: 'session-1',
          workers: [buildPersistedAgentWorker({ id: 'worker-1' })],
        }),
        buildPersistedQuickSession({
          id: 'session-2',
          workers: [
            buildPersistedTerminalWorker({ id: 'worker-2' }),
            buildPersistedGitDiffWorker({ id: 'worker-3' }),
          ],
        }),
      ];

      await repository.saveAll(sessions);

      const session1 = await repository.findById('session-1');
      const session2 = await repository.findById('session-2');

      expect(session1?.workers.length).toBe(1);
      expect(session2?.workers.length).toBe(2);
    });
  });

  describe('SqliteSessionRepository.saveAll — dependent-row preservation (Issue 1762)', () => {
    // This describe block uses the REAL migrated schema (via
    // createDatabaseForTest), not the manually-built partial schema the
    // outer describe's beforeEach constructs above. The manual schema has
    // no `repositories`, `repository_orchestrator_sessions`, or
    // `inbound_event_notifications` tables, so it cannot exercise real FK
    // cascade behavior -- exactly the gap this bug lived in.
    let realDb: Kysely<Database>;
    let realRepository: SqliteSessionRepository;

    beforeEach(async () => {
      realDb = await createDatabaseForTest();
      realRepository = new SqliteSessionRepository(realDb);
    });

    afterEach(async () => {
      await realDb.destroy();
    });

    async function seedDependents(
      repoId: string,
      sessionId: string,
      notificationId: string
    ): Promise<void> {
      await realDb
        .insertInto('repositories')
        .values({
          id: repoId,
          name: 'test-repo',
          path: `/test/${repoId}`,
        })
        .execute();

      await realDb
        .insertInto('repository_orchestrator_sessions')
        .values({ repository_id: repoId, session_id: sessionId })
        .execute();

      await realDb
        .insertInto('inbound_event_notifications')
        .values({
          id: notificationId,
          job_id: `job-${notificationId}`,
          session_id: sessionId,
          worker_id: 'worker-1',
          handler_id: 'handler-1',
          event_type: 'ci:completed',
          event_summary: 'test notification',
          status: 'pending',
          created_at: new Date().toISOString(),
          notified_at: null,
        })
        .execute();
    }

    // Deferred notifications reference the session twice (session_id CASCADE,
    // reply_to_session_id SET NULL) and a worker, so they need a worker row.
    async function seedDeferred(sessionId: string, workerId: string, id: string): Promise<void> {
      await realDb
        .insertInto('deferred_worker_notifications')
        .values({
          id,
          session_id: sessionId,
          worker_id: workerId,
          kind: 'internal-message',
          source_id: null,
          params_json: '{}',
          reply_to_session_id: sessionId,
          created_at: new Date().toISOString(),
        })
        .execute();
    }

    async function seedWakeup(sessionId: string, workerId: string, id: string): Promise<void> {
      await realDb
        .insertInto('conditional_wakeups')
        .values({
          id,
          session_id: sessionId,
          worker_id: workerId,
          interval_seconds: 30,
          condition_script: 'exit 1',
          on_true_message: 'done',
          timeout_seconds: null,
          on_timeout_message: null,
          timeout_deadline_at: null,
          timeout_remaining_ms: null,
          request_username: null,
          created_at: new Date().toISOString(),
        })
        .execute();
    }

    function findWakeup(id: string) {
      return realDb.selectFrom('conditional_wakeups').where('id', '=', id).select('id').executeTakeFirst();
    }

    it('case (a) full preservation: an in-set session keeps its worker, designation, and notification across saveAll', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-a',
        workers: [buildPersistedAgentWorker({ id: 'worker-a' })],
      });
      await realRepository.save(session);
      await seedDependents('repo-a', 'session-a', 'notif-a');
      await seedDeferred('session-a', 'worker-a', 'deferred-a');
      await seedWakeup('session-a', 'worker-a', 'wakeup-a');

      const beforeSessionRow = await realDb
        .selectFrom('sessions')
        .where('id', '=', 'session-a')
        .select(['created_at', 'updated_at'])
        .executeTakeFirstOrThrow();

      // Ensure a distinguishable updated_at timestamp.
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Polarity: fails against the pre-fix DELETE-all saveAll() (measured
      // 2026-09-20) -- the repository_orchestrator_sessions and
      // inbound_event_notifications rows are both cascade-deleted by the
      // unconditional `DELETE FROM sessions`, and the worker's created_at
      // is not preserved either (re-inserted, not upserted).
      await realRepository.saveAll([session]);

      const afterSessionRow = await realDb
        .selectFrom('sessions')
        .where('id', '=', 'session-a')
        .select(['created_at', 'updated_at'])
        .executeTakeFirst();
      expect(afterSessionRow).toBeDefined();
      expect(afterSessionRow!.created_at).toBe(beforeSessionRow.created_at);
      expect(afterSessionRow!.updated_at).not.toBe(beforeSessionRow.updated_at);

      const found = await realRepository.findById('session-a');
      expect(found?.workers.map((w) => w.id)).toEqual(['worker-a']);

      const designation = await realDb
        .selectFrom('repository_orchestrator_sessions')
        .where('repository_id', '=', 'repo-a')
        .where('session_id', '=', 'session-a')
        .selectAll()
        .executeTakeFirst();
      expect(designation).toBeDefined();

      const notification = await realDb
        .selectFrom('inbound_event_notifications')
        .where('id', '=', 'notif-a')
        .selectAll()
        .executeTakeFirst();
      expect(notification?.status).toBe('pending');

      // Polarity: the pre-fix DELETE-all saveAll() cascade-deletes this row
      // (and a SET NULL on reply_to_session_id would also null it).
      const deferred = await realDb
        .selectFrom('deferred_worker_notifications')
        .where('id', '=', 'deferred-a')
        .selectAll()
        .executeTakeFirst();
      expect(deferred?.reply_to_session_id).toBe('session-a');
      expect(await findWakeup('wakeup-a')).toBeDefined();
    });

    it("case (b) absent session's dependents are cleaned up (intended cascade), while the in-set sibling keeps everything", async () => {
      const s1 = buildPersistedQuickSession({ id: 'session-b1' });
      const s2 = buildPersistedQuickSession({ id: 'session-b2' });
      await realRepository.save(s1);
      await realRepository.save(s2);
      await seedDependents('repo-b1', 'session-b1', 'notif-b1');
      await seedDependents('repo-b2', 'session-b2', 'notif-b2');

      // Polarity: fails against the pre-fix DELETE-all saveAll() (measured
      // 2026-09-20). session-b2's removal (and its dependents) is identical
      // under both implementations -- both drop an absent session's
      // dependents via cascade. What differs, and what this test actually
      // catches, is session-b1's dependents: the pre-fix implementation's
      // `DELETE FROM sessions` with no WHERE clause cascades through EVERY
      // session, including the in-set one, before re-inserting it, so
      // session-b1's own designation row is destroyed too (b1Designation
      // was undefined against the pre-fix body).
      await realRepository.saveAll([s1]);

      expect(await realRepository.findById('session-b2')).toBeNull();
      const b2Designation = await realDb
        .selectFrom('repository_orchestrator_sessions')
        .where('session_id', '=', 'session-b2')
        .selectAll()
        .executeTakeFirst();
      expect(b2Designation).toBeUndefined();
      const b2Notification = await realDb
        .selectFrom('inbound_event_notifications')
        .where('id', '=', 'notif-b2')
        .selectAll()
        .executeTakeFirst();
      expect(b2Notification).toBeUndefined();

      expect(await realRepository.findById('session-b1')).not.toBeNull();
      const b1Designation = await realDb
        .selectFrom('repository_orchestrator_sessions')
        .where('session_id', '=', 'session-b1')
        .selectAll()
        .executeTakeFirst();
      expect(b1Designation).toBeDefined();
      const b1Notification = await realDb
        .selectFrom('inbound_event_notifications')
        .where('id', '=', 'notif-b1')
        .selectAll()
        .executeTakeFirst();
      expect(b1Notification?.status).toBe('pending');
    });

    it('case (c) saveAll([]) deletes the session and every one of its dependents (existing empty-array semantics, extended to dependents)', async () => {
      const session = buildPersistedQuickSession({ id: 'session-c' });
      await realRepository.save(session);
      await seedDependents('repo-c', 'session-c', 'notif-c');
      await seedWakeup('session-c', 'worker-c', 'wakeup-c');

      // Polarity: identical outcome under the pre-fix DELETE-all saveAll()
      // -- an empty input set was always fully destructive for the session
      // and, as a side effect of the unconditional DELETE, its dependents
      // too. No divergence to measure for this case.
      await realRepository.saveAll([]);

      expect(await realRepository.findById('session-c')).toBeNull();
      const designation = await realDb
        .selectFrom('repository_orchestrator_sessions')
        .where('session_id', '=', 'session-c')
        .selectAll()
        .executeTakeFirst();
      expect(designation).toBeUndefined();
      const notification = await realDb
        .selectFrom('inbound_event_notifications')
        .where('id', '=', 'notif-c')
        .selectAll()
        .executeTakeFirst();
      expect(notification).toBeUndefined();
      expect(await findWakeup('wakeup-c')).toBeUndefined();
    });

    it("case (d) a worker dropped from the session's array is deleted, and the kept worker keeps its created_at", async () => {
      const keptWorkerCreatedAt = '2024-01-01T00:00:00.000Z';
      const session = buildPersistedQuickSession({
        id: 'session-d',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-d-keep', createdAt: keptWorkerCreatedAt }),
          buildPersistedTerminalWorker({ id: 'worker-d-drop' }),
        ],
      });
      await realRepository.save(session);

      const shrunk = buildPersistedQuickSession({
        id: 'session-d',
        workers: [buildPersistedAgentWorker({ id: 'worker-d-keep' })],
      });

      // Polarity: fails against the pre-fix DELETE-all saveAll() (measured
      // 2026-09-20) -- for a different reason than case (a): the pre-fix
      // implementation re-inserts every worker via a fresh
      // `insertInto('workers').values(...)` rather than upserting, so
      // worker-d-keep's created_at is NOT preserved (it gets whatever
      // created_at the second buildPersistedAgentWorker() call defaults to).
      await realRepository.saveAll([shrunk]);

      const dropped = await realDb
        .selectFrom('workers')
        .where('id', '=', 'worker-d-drop')
        .selectAll()
        .executeTakeFirst();
      expect(dropped).toBeUndefined();

      const kept = await realDb
        .selectFrom('workers')
        .where('id', '=', 'worker-d-keep')
        .select(['created_at'])
        .executeTakeFirst();
      expect(kept?.created_at).toBe(keptWorkerCreatedAt);
    });

    it('every FK onto sessions(id) is seeded by the preservation tests above (Issue 1762 "not just today\'s two") -- no polarity requirement, schema-discovery completeness check only', async () => {
      const tables = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(
        realDb
      );
      const dependentFks: Array<{ table: string; column: string }> = [];
      for (const t of tables.rows) {
        const fks = await sql<{ table: string; from: string }>`PRAGMA foreign_key_list(${sql.raw(t.name)})`.execute(
          realDb
        );
        for (const fk of fks.rows) {
          if (fk.table === 'sessions') dependentFks.push({ table: t.name, column: fk.from });
        }
      }
      const dependentTableNames = new Set(dependentFks.map((d) => d.table));
      // The v40 `orchestrator_session_id` column on `repositories` used to
      // reference sessions(id), which put `repositories` in this set. It
      // was dropped by migration v42 (Issue #1725), shrinking the set to 3.
      expect(dependentTableNames).toEqual(
        new Set([
          'workers',
          'inbound_event_notifications',
          'repository_orchestrator_sessions',
          'deferred_worker_notifications',
          'conditional_wakeups',
        ])
      );

      // Detection half: the set-equality check above only proves the SCHEMA
      // enumeration matches a hardcoded literal -- it never looks at what
      // the preservation tests above actually seed, so on its own it would
      // NOT fail if (a) forgot to seed one of these dependents, and it
      // would NOT fail on a future FK onto sessions(id) whose name happens
      // to already appear in the literal by coincidence. Close both gaps by
      // seeding a session with a row in every currently-enumerated
      // dependent table, then confirming each one is actually reachable by
      // its own FK column -- a dependent that exists in the schema but has
      // no seeded row here (whether because a future FK was never added to
      // seedDependents/the session's own workers, or because an existing
      // seed line was deleted) fails this loop.
      const session = buildPersistedQuickSession({
        id: 'session-gate',
        workers: [buildPersistedAgentWorker({ id: 'worker-gate' })],
      });
      await realRepository.save(session);
      await seedDependents('repo-gate', 'session-gate', 'notif-gate');
      await seedDeferred('session-gate', 'worker-gate', 'deferred-gate');
      await seedWakeup('session-gate', 'worker-gate', 'wakeup-gate');

      for (const { table, column } of dependentFks) {
        const row = await sql`SELECT 1 FROM ${sql.raw(table)} WHERE ${sql.raw(column)} = ${'session-gate'} LIMIT 1`.execute(
          realDb
        );
        expect(row.rows.length, `expected a seeded row in ${table}.${column} referencing session-gate`).toBeGreaterThan(0);
      }
    });
  });

  describe('delete', () => {
    it('should remove session by id', async () => {
      const sessions = [
        buildPersistedQuickSession({ id: 'session-1' }),
        buildPersistedQuickSession({ id: 'session-2' }),
        buildPersistedQuickSession({ id: 'session-3' }),
      ];

      for (const session of sessions) {
        await repository.save(session);
      }

      await repository.delete('session-2');

      const all = await repository.findAll();
      expect(all.length).toBe(2);
      expect(all.map((s) => s.id).sort()).toEqual(['session-1', 'session-3']);
    });

    it('should cascade delete workers', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-to-delete',
        workers: [
          buildPersistedAgentWorker({ id: 'worker-1' }),
          buildPersistedTerminalWorker({ id: 'worker-2' }),
        ],
      });

      await repository.save(session);

      // Verify workers exist before delete
      const before = await repository.findById('session-to-delete');
      expect(before?.workers.length).toBe(2);

      // Delete session
      await repository.delete('session-to-delete');

      // Verify session is deleted
      const found = await repository.findById('session-to-delete');
      expect(found).toBeNull();

      // Verify workers are also deleted via cascade (check directly in DB)
      const workers = await db.selectFrom('workers').selectAll().execute();
      expect(workers.length).toBe(0);
    });

    it('should not fail if session does not exist', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'existing' }));

      // Should not throw
      await expect(repository.delete('non-existent')).resolves.toBeUndefined();

      // Existing session should still be there
      const found = await repository.findById('existing');
      expect(found).not.toBeNull();
    });

    it('should not affect other sessions', async () => {
      const session1 = buildPersistedQuickSession({
        id: 'session-1',
        title: 'Session One',
        workers: [buildPersistedAgentWorker({ id: 'worker-1' })],
      });
      const session2 = buildPersistedWorktreeSession({
        id: 'session-2',
        repositoryId: 'repo-1',
        workers: [buildPersistedTerminalWorker({ id: 'worker-2' })],
      });

      await repository.save(session1);
      await repository.save(session2);

      await repository.delete('session-1');

      const remaining = await repository.findById('session-2');
      expect(remaining).not.toBeNull();
      expect(remaining?.type).toBe('worktree');
      if (remaining?.type === 'worktree') {
        expect(remaining.repositoryId).toBe('repo-1');
      }
      expect(remaining?.workers.length).toBe(1);
      expect(remaining?.workers[0].id).toBe('worker-2');
    });
  });

  describe('worker types', () => {
    it('should correctly save and retrieve agent workers', async () => {
      const agentWorker = buildPersistedAgentWorker({
        id: 'agent-worker-test',
        name: 'Claude Agent',
        agentId: 'custom-agent-id',
        pid: 99999,
      });

      const session = buildPersistedQuickSession({
        id: 'agent-worker-session',
        workers: [agentWorker],
      });

      await repository.save(session);

      const found = await repository.findById('agent-worker-session');
      expect(found?.workers.length).toBe(1);

      const worker = found?.workers[0];
      expect(worker?.type).toBe('agent');
      expect(worker?.id).toBe('agent-worker-test');
      expect(worker?.name).toBe('Claude Agent');

      if (worker?.type === 'agent') {
        expect(worker.agentId).toBe('custom-agent-id');
        expect(worker.pid).toBe(99999);
      }
    });

    it('should correctly save and retrieve terminal workers', async () => {
      const terminalWorker = buildPersistedTerminalWorker({
        id: 'terminal-worker-test',
        name: 'Bash Terminal',
        pid: 88888,
      });

      const session = buildPersistedQuickSession({
        id: 'terminal-worker-session',
        workers: [terminalWorker],
      });

      await repository.save(session);

      const found = await repository.findById('terminal-worker-session');
      expect(found?.workers.length).toBe(1);

      const worker = found?.workers[0];
      expect(worker?.type).toBe('terminal');
      expect(worker?.id).toBe('terminal-worker-test');
      expect(worker?.name).toBe('Bash Terminal');

      if (worker?.type === 'terminal') {
        expect(worker.pid).toBe(88888);
      }
    });

    it('should correctly save and retrieve git-diff workers', async () => {
      const gitDiffWorker = buildPersistedGitDiffWorker({
        id: 'git-diff-worker-test',
        name: 'Diff Viewer',
        baseCommit: 'abcdef123456789',
      });

      const session = buildPersistedQuickSession({
        id: 'git-diff-worker-session',
        workers: [gitDiffWorker],
      });

      await repository.save(session);

      const found = await repository.findById('git-diff-worker-session');
      expect(found?.workers.length).toBe(1);

      const worker = found?.workers[0];
      expect(worker?.type).toBe('git-diff');
      expect(worker?.id).toBe('git-diff-worker-test');
      expect(worker?.name).toBe('Diff Viewer');

      if (worker?.type === 'git-diff') {
        expect(worker.baseCommit).toBe('abcdef123456789');
      }
    });

    it('should handle workers with null pid', async () => {
      const agentWithNullPid = buildPersistedAgentWorker({
        id: 'null-pid-agent',
        pid: null,
      });

      const terminalWithNullPid = buildPersistedTerminalWorker({
        id: 'null-pid-terminal',
        pid: null,
      });

      const session = buildPersistedQuickSession({
        id: 'null-pid-session',
        workers: [agentWithNullPid, terminalWithNullPid],
      });

      await repository.save(session);

      const found = await repository.findById('null-pid-session');
      expect(found?.workers.length).toBe(2);

      const agent = found?.workers.find((w) => w.id === 'null-pid-agent');
      const terminal = found?.workers.find((w) => w.id === 'null-pid-terminal');

      if (agent?.type === 'agent') {
        expect(agent.pid).toBeNull();
      }
      if (terminal?.type === 'terminal') {
        expect(terminal.pid).toBeNull();
      }
    });

    it('should handle mixed worker types in same session', async () => {
      const session = buildPersistedQuickSession({
        id: 'mixed-workers-session',
        workers: [
          buildPersistedAgentWorker({ id: 'agent-1', name: 'Agent' }),
          buildPersistedTerminalWorker({ id: 'terminal-1', name: 'Terminal' }),
          buildPersistedGitDiffWorker({ id: 'git-diff-1', name: 'Git Diff' }),
        ],
      });

      await repository.save(session);

      const found = await repository.findById('mixed-workers-session');
      expect(found?.workers.length).toBe(3);

      const types = found?.workers.map((w) => w.type).sort();
      expect(types).toEqual(['agent', 'git-diff', 'terminal']);
    });

    it('correctly upserts a worker whose type FLIPS across two saves with the same id (cross-type restart, Issue #1171)', async () => {
      // First save: an 'agent' worker.
      const agentWorker = buildPersistedAgentWorker({
        id: 'flip-worker',
        name: 'Claude Agent',
        agentId: 'custom-agent-id',
        pid: 12345,
      });
      const session = buildPersistedQuickSession({
        id: 'flip-worker-session',
        workers: [agentWorker],
      });
      await repository.save(session);

      const beforeFlip = await repository.findById('flip-worker-session');
      expect(beforeFlip?.workers[0]?.type).toBe('agent');

      // Second save: SAME worker id, now an 'embedded-agent' worker (the
      // shape WorkerLifecycleManager.restartAgentWorkerAsEmbedded produces).
      // The conflict-update column set must overwrite the type-discriminant
      // fields, not just the fields a same-type restart could ever touch --
      // an omitted column here previously left `embedded_agent_id` as its
      // stale NULL (from the 'agent' row, which always writes null there),
      // making the row unreadable (toPersistedWorker throws DataIntegrityError
      // on a null embedded_agent_id for an 'embedded-agent' row).
      const embeddedWorker = buildPersistedEmbeddedAgentWorker({
        id: 'flip-worker',
        name: 'Ollama qwen3',
        embeddedAgentId: 'def-1',
      });
      const sessionAfterFlip = buildPersistedQuickSession({
        id: 'flip-worker-session',
        workers: [embeddedWorker],
      });
      await repository.save(sessionAfterFlip);

      const afterFlip = await repository.findById('flip-worker-session');
      expect(afterFlip?.workers.length).toBe(1);
      const flipped = afterFlip?.workers[0];
      expect(flipped?.id).toBe('flip-worker');
      expect(flipped?.type).toBe('embedded-agent');
      if (flipped?.type === 'embedded-agent') {
        expect(flipped.embeddedAgentId).toBe('def-1');
      }
    });

    // Polarity: fails against the pre-fix doUpdateSet (bare workerRow.* without
    // ?? null/?? 1 fallbacks) -- measured 2026-09-20 by temporarily reverting
    // the fix in sqlite-session-repository.ts. sdk_session_id, auto_compaction
    // and context_window_tokens survived the flip to 'agent' with their stale
    // 'embedded-agent' values instead of being reset:
    //   error: expect(received).toBeNull()
    //   Received: "sess-cross-type-flip-reverse"
    //   at .../sqlite-session-repository.test.ts:1420:41
    it('correctly resets type-discriminant worker columns when a worker FLIPS from embedded-agent to agent (reverse cross-type restart)', async () => {
      // First save: an 'embedded-agent' worker with non-default values in
      // every field the doUpdateSet fix touches. autoCompaction is
      // deliberately seeded OFF (raw column 0) so the post-flip assertion of
      // `auto_compaction === 1` (the schema's NOT NULL DEFAULT) is evidence
      // of a real reset, not a coincidental match with the seeded value.
      const embeddedWorker = buildPersistedEmbeddedAgentWorker({
        id: 'flip-worker-reverse',
        name: 'Ollama qwen3',
        embeddedAgentId: 'def-1',
        sdkSessionId: 'sess-cross-type-flip-reverse',
        autoCompaction: false,
        model: 'qwen3:32b',
        reasoningEffort: 'high',
        contextWindowTokens: 128000,
      });
      const session = buildPersistedQuickSession({
        id: 'flip-worker-reverse-session',
        workers: [embeddedWorker],
      });
      await repository.save(session);

      // Second save: SAME worker id, now an 'agent' worker. toWorkerRow's
      // 'agent' branch never sets sdk_session_id / auto_compaction /
      // context_window_tokens at all (they are absent from its returned
      // object, i.e. `undefined`), which is exactly the shape that exposed
      // the bug: Kysely's doUpdateSet omits `undefined` columns from the SQL
      // SET clause entirely, silently preserving the previous row's stale
      // 'embedded-agent' values instead of resetting them.
      const agentWorker = buildPersistedAgentWorker({
        id: 'flip-worker-reverse',
        name: 'Claude Agent',
        agentId: 'custom-agent-id',
      });
      const sessionAfterFlip = buildPersistedQuickSession({
        id: 'flip-worker-reverse-session',
        workers: [agentWorker],
      });
      await repository.save(sessionAfterFlip);

      // Read the RAW row directly: the higher-level PersistedWorker type for
      // an 'agent' worker doesn't expose sdkSessionId/autoCompaction/
      // contextWindowTokens at all, so reading through
      // repository.findById()/toPersistedWorker() couldn't observe a stale
      // raw column even if one existed.
      const rawRow = await db
        .selectFrom('workers')
        .where('id', '=', 'flip-worker-reverse')
        .selectAll()
        .executeTakeFirstOrThrow();

      expect(rawRow.type).toBe('agent');
      expect(rawRow.sdk_session_id).toBeNull();
      expect(rawRow.auto_compaction).toBe(1);
      expect(rawRow.model).toBeNull();
      expect(rawRow.reasoning_effort).toBeNull();
      expect(rawRow.context_window_tokens).toBeNull();
    });

    it('correctly resets type-discriminant worker columns via saveAll() (same defect, saveAll caller)', async () => {
      // Same shape as the save()-based test above, but driven through
      // saveAll() -- the new caller introduced alongside upsertSessionInTrx's
      // extraction, which runs at every server boot for every session.
      const embeddedWorker = buildPersistedEmbeddedAgentWorker({
        id: 'flip-worker-reverse-saveall',
        name: 'Ollama qwen3',
        embeddedAgentId: 'def-1',
        sdkSessionId: 'sess-cross-type-flip-reverse-saveall',
        autoCompaction: false,
        model: 'qwen3:32b',
        reasoningEffort: 'high',
        contextWindowTokens: 128000,
      });
      const session = buildPersistedQuickSession({
        id: 'flip-worker-reverse-saveall-session',
        workers: [embeddedWorker],
      });
      await repository.saveAll([session]);

      const agentWorker = buildPersistedAgentWorker({
        id: 'flip-worker-reverse-saveall',
        name: 'Claude Agent',
        agentId: 'custom-agent-id',
      });
      const sessionAfterFlip = buildPersistedQuickSession({
        id: 'flip-worker-reverse-saveall-session',
        workers: [agentWorker],
      });
      await repository.saveAll([sessionAfterFlip]);

      const rawRow = await db
        .selectFrom('workers')
        .where('id', '=', 'flip-worker-reverse-saveall')
        .selectAll()
        .executeTakeFirstOrThrow();

      expect(rawRow.type).toBe('agent');
      expect(rawRow.sdk_session_id).toBeNull();
      expect(rawRow.auto_compaction).toBe(1);
      expect(rawRow.model).toBeNull();
      expect(rawRow.reasoning_effort).toBeNull();
      expect(rawRow.context_window_tokens).toBeNull();
    });
  });

  describe('data integrity handling', () => {
    it('should skip corrupted sessions in findAll instead of failing', async () => {
      // Insert a corrupted session directly (worktree without repository_id)
      await db
        .insertInto('sessions')
        .values({
          id: 'corrupted-session',
          type: 'worktree',
          location_path: '/path',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null, // Missing required field for worktree!
          worktree_id: 'branch',
        })
        .execute();

      // Insert a valid quick session
      await db
        .insertInto('sessions')
        .values({
          id: 'valid-session',
          type: 'quick',
          location_path: '/path',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null,
          worktree_id: null,
        })
        .execute();

      // findAll should succeed, returning only the valid session
      const sessions = await repository.findAll();

      expect(sessions).toHaveLength(1);
      expect(sessions[0].id).toBe('valid-session');
    });

    it('should skip sessions with corrupted workers in findAll', async () => {
      // Insert a valid session
      await db
        .insertInto('sessions')
        .values({
          id: 'session-with-corrupted-worker',
          type: 'quick',
          location_path: '/path',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null,
          worktree_id: null,
        })
        .execute();

      // Insert a corrupted worker (agent without agent_id)
      await db
        .insertInto('workers')
        .values({
          id: 'corrupted-worker',
          session_id: 'session-with-corrupted-worker',
          type: 'agent',
          name: 'Agent',
          created_at: new Date().toISOString(),
          pid: null,
          agent_id: null, // Missing required field for agent!
          base_commit: null,
        })
        .execute();

      // Insert another valid session
      await db
        .insertInto('sessions')
        .values({
          id: 'valid-session',
          type: 'quick',
          location_path: '/path2',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null,
          worktree_id: null,
        })
        .execute();

      // findAll should succeed, returning only the valid session
      const sessions = await repository.findAll();

      expect(sessions).toHaveLength(1);
      expect(sessions[0].id).toBe('valid-session');
    });
  });

  describe('findAllSessionRefs', () => {
    it('returns an empty array for an empty table', async () => {
      expect(await repository.findAllSessionRefs()).toEqual([]);
    });

    it('returns a healthy row, an orphaned row, and a row findAll() skips as corrupted, with their columns as stored', async () => {
      // Healthy row.
      await db
        .insertInto('sessions')
        .values({
          id: 'healthy-session',
          type: 'quick',
          location_path: '/path/healthy',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: 'Healthy Title',
          repository_id: null,
          worktree_id: null,
          created_by: 'user-1',
        })
        .execute();

      // Orphaned row.
      await db
        .insertInto('sessions')
        .values({
          id: 'orphaned-session',
          type: 'worktree',
          location_path: '/path/orphaned',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: 'repo-1',
          worktree_id: 'main',
          recovery_state: 'orphaned',
          orphaned_reason: 'worktree-missing',
        })
        .execute();

      // Corrupted row: findAll() skips it (agent worker with no agent_id).
      await db
        .insertInto('sessions')
        .values({
          id: 'corrupted-session-for-refs',
          type: 'quick',
          location_path: '/path/corrupted',
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null,
          worktree_id: null,
        })
        .execute();
      await db
        .insertInto('workers')
        .values({
          id: 'corrupted-worker-for-refs',
          session_id: 'corrupted-session-for-refs',
          type: 'agent',
          name: 'Agent',
          created_at: new Date().toISOString(),
          pid: null,
          agent_id: null,
          base_commit: null,
        })
        .execute();

      // Control: findAll() omits the corrupted session.
      const all = await repository.findAll();
      expect(all.map((s) => s.id).sort()).toEqual(['healthy-session', 'orphaned-session']);

      const refs = await repository.findAllSessionRefs();
      expect(refs).toHaveLength(3);

      const healthy = refs.find((r) => r.id === 'healthy-session');
      expect(healthy).toEqual({
        id: 'healthy-session',
        title: 'Healthy Title',
        repositoryId: null,
        locationPath: '/path/healthy',
        createdBy: 'user-1',
        recoveryState: 'healthy',
        orphanedReason: null,
      });

      const orphaned = refs.find((r) => r.id === 'orphaned-session');
      expect(orphaned).toEqual({
        id: 'orphaned-session',
        title: null,
        repositoryId: 'repo-1',
        locationPath: '/path/orphaned',
        createdBy: null,
        recoveryState: 'orphaned',
        orphanedReason: 'worktree-missing',
      });

      const corrupted = refs.find((r) => r.id === 'corrupted-session-for-refs');
      expect(corrupted).toEqual({
        id: 'corrupted-session-for-refs',
        title: null,
        repositoryId: null,
        locationPath: '/path/corrupted',
        createdBy: null,
        recoveryState: 'healthy',
        orphanedReason: null,
      });
    });
  });

  describe('listSessionDataScopeSlugs', () => {
    const insertSession = (
      id: string,
      overrides: Partial<{
        type: 'worktree' | 'quick';
        repository_id: string | null;
        data_scope: 'quick' | 'repository' | null;
        data_scope_slug: string | null;
      }> = {},
    ) =>
      db
        .insertInto('sessions')
        .values({
          id,
          type: 'worktree',
          location_path: `/path/${id}`,
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: 'repo-1',
          worktree_id: 'main',
          data_scope: 'repository',
          data_scope_slug: 'org/x',
          ...overrides,
        })
        .execute();

    // Reach (measured): implementing the reader through findAll() again fails
    // this test (the corrupted session's slug is missing from the result).
    it('returns the slug of a session findAll() skips as corrupted, as well as a healthy one', async () => {
      await insertSession('healthy', { repository_id: 'repo-a', data_scope_slug: 'org/healthy' });
      await insertSession('corrupted', { repository_id: 'repo-b', data_scope_slug: 'org/corrupted' });
      // Corrupted worker (agent without agent_id) makes hydrate throw DataIntegrityError.
      await db
        .insertInto('workers')
        .values({
          id: 'corrupted-worker',
          session_id: 'corrupted',
          type: 'agent',
          name: 'Agent',
          created_at: new Date().toISOString(),
          pid: null,
          agent_id: null,
          base_commit: null,
        })
        .execute();

      // Control: findAll() omits the corrupted session.
      expect((await repository.findAll()).map((s) => s.id)).toEqual(['healthy']);

      const rows = await listSessionDataScopeSlugs(db);
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({ repositoryId: 'repo-a', slug: 'org/healthy' });
      expect(rows).toContainEqual({ repositoryId: 'repo-b', slug: 'org/corrupted' });
    });

    // Reach (measured): dropping the `type = 'worktree'` or the
    // `data_scope = 'repository'` filter turns this test red. Dropping the two
    // `IS NOT NULL` filters does NOT: the reader's TypeScript-side null skip
    // covers them, so those two SQL filters are narrowing and efficiency, not
    // a pinned behaviour.
    it('does not return quick-scope, null-slug or null-repository-id rows', async () => {
      await insertSession('kept', { data_scope_slug: 'org/kept' });
      await insertSession('quick-scope', { data_scope: 'quick', data_scope_slug: 'org/quick' });
      await insertSession('null-scope', { data_scope: null, data_scope_slug: 'org/nullscope' });
      await insertSession('null-slug', { data_scope_slug: null });
      await insertSession('null-repo', { repository_id: null, data_scope_slug: 'org/norepo' });
      await insertSession('quick-type', { type: 'quick', data_scope_slug: 'org/quicktype' });

      expect(await listSessionDataScopeSlugs(db)).toEqual([{ repositoryId: 'repo-1', slug: 'org/kept' }]);
    });
  });

  describe('findSessionRefsByRepositoryId', () => {
    const insertSessionRef = (
      id: string,
      overrides: Partial<{
        type: 'worktree' | 'quick';
        repository_id: string | null;
        worktree_id: string | null;
        title: string | null;
      }> = {},
    ) =>
      db
        .insertInto('sessions')
        .values({
          id,
          type: 'worktree',
          location_path: `/path/${id}`,
          server_pid: null,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: 'repo-x',
          worktree_id: 'main',
          ...overrides,
        })
        .execute();

    // Reach (measured): implementing the reader through findAll() again
    // fails this test (the corrupted session is missing from the result).
    it('returns a session findAll() skips as corrupted (corrupt worker row), as well as a healthy one', async () => {
      await insertSessionRef('healthy');
      await insertSessionRef('corrupted');
      // Corrupted worker (agent without agent_id) makes hydrate throw DataIntegrityError.
      await db
        .insertInto('workers')
        .values({
          id: 'corrupted-worker-ref',
          session_id: 'corrupted',
          type: 'agent',
          name: 'Agent',
          created_at: new Date().toISOString(),
          pid: null,
          agent_id: null,
          base_commit: null,
        })
        .execute();

      // Control: findAll() omits the corrupted session.
      expect((await repository.findAll()).map((s) => s.id)).toEqual(['healthy']);

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs.map((r) => r.id).sort()).toEqual(['corrupted', 'healthy']);
    });

    // Reach (measured): the session's own columns (not a worker row) fail
    // hydration here -- a worktree row with a NULL worktree_id.
    it('returns a row whose own columns fail hydration', async () => {
      await insertSessionRef('healthy');
      await insertSessionRef('bad-worktree-id', { worktree_id: null });

      // Control: findAll() omits the row whose own columns fail hydration.
      expect((await repository.findAll()).map((s) => s.id)).toEqual(['healthy']);

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs.map((r) => r.id).sort()).toEqual(['bad-worktree-id', 'healthy']);
    });

    // Reach (measured): adding a `type = 'worktree'` filter to the reader's
    // query turns this test red (per D2).
    it('returns a row whose type is not a known session type', async () => {
      await insertSessionRef('healthy');
      await insertSessionRef('bogus-type', { type: 'bogus-type' as 'worktree' | 'quick' });

      // Control: findAll() omits the unknown-type row.
      expect((await repository.findAll()).map((s) => s.id)).toEqual(['healthy']);

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs.map((r) => r.id).sort()).toEqual(['bogus-type', 'healthy']);
    });

    it('excludes rows of another repository and rows with a NULL repository_id', async () => {
      await insertSessionRef('kept');
      await insertSessionRef('other-repo', { repository_id: 'repo-y' });
      await insertSessionRef('no-repo', { repository_id: null });

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs.map((r) => r.id)).toEqual(['kept']);
    });

    it('returns an empty array when no row references the repository', async () => {
      await insertSessionRef('other-repo', { repository_id: 'repo-y' });

      expect(await repository.findSessionRefsByRepositoryId('repo-x')).toEqual([]);
    });

    it('returns a NULL title as null and a set title as the string', async () => {
      await insertSessionRef('no-title', { title: null });
      await insertSessionRef('with-title', { title: 'My Session' });

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs).toContainEqual({ id: 'no-title', title: null, worktreeId: 'main' });
      expect(refs).toContainEqual({ id: 'with-title', title: 'My Session', worktreeId: 'main' });
    });

    // The bootstrap adopts a session by its repository and branch, so the branch must come back.
    it('returns each row\'s worktree id, null when the column is NULL', async () => {
      await insertSessionRef('on-branch', { worktree_id: 'ops/watch' });
      await insertSessionRef('no-branch', { worktree_id: null });

      const refs = await repository.findSessionRefsByRepositoryId('repo-x');
      expect(refs).toContainEqual({ id: 'on-branch', title: null, worktreeId: 'ops/watch' });
      expect(refs).toContainEqual({ id: 'no-branch', title: null, worktreeId: null });
    });
  });

  describe('update', () => {
    it('should update pausedAt field', async () => {
      const session = buildPersistedWorktreeSession({
        id: 'update-paused-test',
        serverPid: process.pid,
      });
      await repository.save(session);

      const pausedAt = '2025-06-15T12:00:00.000Z';
      const result = await repository.update('update-paused-test', {
        serverPid: null,
        pause: { pausedAt, origin: 'user' },
      });

      expect(result).toBe(true);

      const found = await repository.findById('update-paused-test');
      expect(found).not.toBeNull();
      // Mapper converts SQL null to undefined for serverPid
      expect(found?.serverPid).toBeUndefined();
      expect(found?.pausedAt).toBe(pausedAt);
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

    it('stores no origin without a pause time, on save and on a cleared pause', async () => {
      const originOf = async (id: string) =>
        (await db.selectFrom('sessions').select(['paused_at', 'paused_origin']).where('id', '=', id).executeTakeFirstOrThrow());
      await repository.save(buildPersistedQuickSession({ id: 'stray', pausedOrigin: 'server' }));
      expect(await originOf('stray')).toEqual({ paused_at: null, paused_origin: null });

      await repository.update('stray', { pause: { pausedAt: '2025-01-01T00:00:00.000Z', origin: 'user' } });
      expect(await originOf('stray')).toEqual({ paused_at: '2025-01-01T00:00:00.000Z', paused_origin: 'user' });
      await repository.save(buildPersistedQuickSession({ id: 'stray' }));
      expect(await originOf('stray')).toEqual({ paused_at: null, paused_origin: null });

      await repository.update('stray', { pause: { pausedAt: '2025-01-01T00:00:00.000Z', origin: 'server' } });
      await repository.update('stray', { pause: null });
      expect(await originOf('stray')).toEqual({ paused_at: null, paused_origin: null });
    });

    it('should clear pausedAt when set to null', async () => {
      // Save session with pausedAt set
      const session = buildPersistedWorktreeSession({
        id: 'clear-paused-test',
        serverPid: undefined,
        pausedAt: '2025-06-15T12:00:00.000Z',
      });
      await repository.save(session);

      // Verify pausedAt is set
      const before = await repository.findById('clear-paused-test');
      expect(before?.pausedAt).toBe('2025-06-15T12:00:00.000Z');

      // Clear pausedAt by setting to null
      const result = await repository.update('clear-paused-test', {
        serverPid: process.pid,
        pause: null,
      });

      expect(result).toBe(true);

      const found = await repository.findById('clear-paused-test');
      expect(found).not.toBeNull();
      expect(found?.serverPid).toBe(process.pid);
      expect(found?.pausedAt).toBeUndefined();
    });

    it('should return false if session not found', async () => {
      const result = await repository.update('non-existent', {
        serverPid: null,
        pause: { pausedAt: '2025-06-15T12:00:00.000Z', origin: 'user' },
      });

      expect(result).toBe(false);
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

      const session = buildPersistedWorktreeSession({ id: 'full-coverage-session' });
      await repository.save(session);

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

  describe('edge cases', () => {
    it('should handle session with empty workers array', async () => {
      const session = buildPersistedQuickSession({
        id: 'no-workers',
        workers: [],
      });

      await repository.save(session);

      const found = await repository.findById('no-workers');
      expect(found?.workers).toEqual([]);
    });

    it('should handle sessions with special characters in paths', async () => {
      const session = buildPersistedQuickSession({
        id: 'special-path-session',
        locationPath: '/path/with spaces/and-dashes/and_underscores',
      });

      await repository.save(session);

      const found = await repository.findById('special-path-session');
      expect(found?.locationPath).toBe('/path/with spaces/and-dashes/and_underscores');
    });

    it('should handle sessions with unicode in title', async () => {
      const session = buildPersistedQuickSession({
        id: 'unicode-session',
        title: 'Session with unicode: Hello World',
      });

      await repository.save(session);

      const found = await repository.findById('unicode-session');
      expect(found?.title).toBe('Session with unicode: Hello World');
    });

    it('should handle long initial prompts', async () => {
      const longPrompt = 'A'.repeat(10000);
      const session = buildPersistedQuickSession({
        id: 'long-prompt-session',
        initialPrompt: longPrompt,
      });

      await repository.save(session);

      const found = await repository.findById('long-prompt-session');
      expect(found?.initialPrompt).toBe(longPrompt);
    });

    it('should handle worktree session without optional fields', async () => {
      const session = buildPersistedWorktreeSession({
        id: 'minimal-worktree',
        title: undefined,
        initialPrompt: undefined,
      });

      await repository.save(session);

      const found = await repository.findById('minimal-worktree');
      expect(found?.type).toBe('worktree');
      expect(found?.title).toBeUndefined();
      expect(found?.initialPrompt).toBeUndefined();
    });
  });

  describe('mutable column round-trips on a second persist (Issue #1339)', () => {
    it('writes workers.pid on the UPDATE branch starting from null, not just the INSERT branch', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1339',
        workers: [buildPersistedAgentWorker({ id: 'worker-1339', pid: null })],
      });
      await repository.save(session);

      const updated = buildPersistedQuickSession({
        id: 'session-1339',
        workers: [buildPersistedAgentWorker({ id: 'worker-1339', pid: 4242 })],
      });
      await repository.save(updated);

      const row = await db
        .selectFrom('workers')
        .where('id', '=', 'worker-1339')
        .select('pid')
        .executeTakeFirstOrThrow();
      expect(row.pid).toBe(4242);
    });

    it('writes sessions.title on the UPDATE branch starting from undefined, not just the INSERT branch', async () => {
      const session = buildPersistedQuickSession({ id: 'session-1339-title' });
      await repository.save(session);

      await repository.save({ ...session, title: 'Renamed' });

      const row = await db
        .selectFrom('sessions')
        .where('id', '=', 'session-1339-title')
        .select('title')
        .executeTakeFirstOrThrow();
      expect(row.title).toBe('Renamed');
    });
  });
  describe('executor argument (a caller-held transaction)', () => {
    // A statement issued on the shared connection from inside an open
    // transaction body never completes on this driver (single connection behind
    // a mutex), so a nested `transaction()` or a forgotten executor shows up as
    // 'hung' here instead of as a failure message.
    const settle = (p: Promise<unknown>): Promise<'done' | 'hung'> =>
      Promise.race([
        p.then(() => 'done' as const),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000)),
      ]);

    it('delete(id, trx) is rolled back when the surrounding transaction throws', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'session-keep' }));

      await expect(
        db.transaction().execute(async (trx) => {
          await repository.delete('session-keep', trx);
          throw new Error('injected failure after the delete');
        }),
      ).rejects.toThrow('injected failure after the delete');

      expect(await repository.findById('session-keep')).not.toBeNull();
    });

    it('save(session, trx) joins the open transaction instead of opening a nested one', async () => {
      const outcome = await settle(
        db.transaction().execute(async (trx) => {
          await repository.save(buildPersistedQuickSession({ id: 'session-joined' }), trx);
        }),
      );

      expect(outcome).toBe('done');
      expect(await repository.findById('session-joined')).not.toBeNull();
    });

    it('save(session, trx) is rolled back when the surrounding transaction throws', async () => {
      await expect(
        db.transaction().execute(async (trx) => {
          await repository.save(buildPersistedQuickSession({ id: 'session-rolled-back' }), trx);
          throw new Error('injected failure after the save');
        }),
      ).rejects.toThrow('injected failure after the save');

      expect(await repository.findById('session-rolled-back')).toBeNull();
    });

    it('saveAll(sessions, trx) joins the open transaction and is rolled back with it', async () => {
      await repository.save(buildPersistedQuickSession({ id: 'session-existing' }));

      const joined = await settle(
        db.transaction().execute(async (trx) => {
          await repository.saveAll([buildPersistedQuickSession({ id: 'session-existing' }), buildPersistedQuickSession({ id: 'session-added' })], trx);
        }),
      );
      expect(joined).toBe('done');
      expect(await repository.findById('session-added')).not.toBeNull();

      await expect(
        db.transaction().execute(async (trx) => {
          await repository.saveAll([buildPersistedQuickSession({ id: 'session-existing' })], trx);
          throw new Error('injected failure after the saveAll');
        }),
      ).rejects.toThrow('injected failure after the saveAll');
      // saveAll deletes sessions absent from its input; the rollback restores it.
      expect(await repository.findById('session-added')).not.toBeNull();
    });
  });

});
