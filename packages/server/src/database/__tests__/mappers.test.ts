import { describe, it, expect } from 'bun:test';
import {
  toSessionRow,
  toWorkerRow,
  toPersistedSession,
  toPersistedWorker,
  toRepositoryRow,
  toRepository,
  toAgentRow,
  toAgentDefinition,
  toEmbeddedAgentRow,
  toEmbeddedAgentDefinition,
  toBookmark,
  toArtifact,
  toArtifactRecord,
  DataIntegrityError,
  assertNever,
  toTodo,
  toTodoActivity,
} from '../mappers.js';
import type { LegacySessionRow, LegacyAgentRow } from '../mappers.js';
import type { Session, Worker, RepositoryRow, AgentRow, EmbeddedAgentRow, BookmarkRow, ArtifactRow, TodoActivityRow, TodoRowWithCommentCount } from '../schema.js';
import type { EmbeddedAgentDefinition } from '@agent-console/shared';
import type {
  PersistedAgentWorker,
  PersistedTerminalWorker,
  PersistedGitDiffWorker,
  PersistedEmbeddedAgentWorker,
  PersistedWorktreeSession,
} from '../../repositories/persisted-types.js';
import {
  buildPersistedWorktreeSession,
  buildPersistedQuickSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildPersistedGitDiffWorker,
  buildPersistedFileViewerWorker,
  buildPersistedEmbeddedAgentWorker,
  buildPersistedRepository,
  buildAgentDefinition,
} from '../../__tests__/utils/build-test-data.js';

describe('mappers', () => {
  describe('toSessionRow', () => {
    it('should convert worktree session with all fields', () => {
      const session = buildPersistedWorktreeSession({
        id: 'session-1',
        locationPath: '/path/to/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        serverPid: 1234,
        createdAt: '2024-01-01T00:00:00.000Z',
        initialPrompt: 'Test prompt',
        title: 'Test Session',
      });

      const row = toSessionRow(session);

      expect(row.id).toBe('session-1');
      expect(row.type).toBe('worktree');
      expect(row.location_path).toBe('/path/to/worktree');
      expect(row.repository_id).toBe('repo-1');
      expect(row.worktree_id).toBe('feature-branch');
      expect(row.server_pid).toBe(1234);
      expect(row.initial_prompt).toBe('Test prompt');
      expect(row.title).toBe('Test Session');
    });

    it('should convert worktree session with optional fields undefined', () => {
      const session = buildPersistedWorktreeSession({
        id: 'session-1',
        locationPath: '/path/to/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toSessionRow(session);

      expect(row.server_pid).toBeNull();
      expect(row.initial_prompt).toBeNull();
      expect(row.title).toBeNull();
    });

    it('should convert quick session with all fields', () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/path/to/project',
        serverPid: 5678,
        createdAt: '2024-01-01T00:00:00.000Z',
        initialPrompt: 'Quick prompt',
        title: 'Quick Session',
      });

      const row = toSessionRow(session);

      expect(row.id).toBe('session-1');
      expect(row.type).toBe('quick');
      expect(row.repository_id).toBeNull();
      expect(row.worktree_id).toBeNull();
    });

    it('should map pausedAt to paused_at', () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/path/to/project',
        createdAt: '2024-01-01T00:00:00.000Z',
        pausedAt: '2025-06-15T12:00:00.000Z',
      });

      const row = toSessionRow(session);

      expect(row.paused_at).toBe('2025-06-15T12:00:00.000Z');
    });

    for (const origin of ['user', 'agent', 'server'] as const) {
      it(`writes the origin ${origin} with a pause time`, () => {
        const row = toSessionRow(
          buildPersistedQuickSession({ pausedAt: '2025-06-15T12:00:00.000Z', pausedOrigin: origin }),
        );

        expect(row.paused_origin).toBe(origin);
      });
    }

    it('writes no origin without a pause time', () => {
      expect(toSessionRow(buildPersistedQuickSession({ pausedOrigin: 'server' })).paused_origin).toBeNull();
    });

    it('should map undefined pausedAt to null paused_at', () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/path/to/project',
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toSessionRow(session);

      expect(row.paused_at).toBeNull();
    });

    it('should map initialPromptDelivered true/false to 1/0', () => {
      const delivered = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/path/to/project',
        createdAt: '2024-01-01T00:00:00.000Z',
        initialPromptDelivered: true,
      });
      const notDelivered = buildPersistedQuickSession({
        id: 'session-2',
        locationPath: '/path/to/project',
        createdAt: '2024-01-01T00:00:00.000Z',
        initialPromptDelivered: false,
      });

      expect(toSessionRow(delivered).initial_prompt_delivered).toBe(1);
      expect(toSessionRow(notDelivered).initial_prompt_delivered).toBe(0);
    });

    it('should map undefined initialPromptDelivered to null', () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/path/to/project',
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toSessionRow(session);

      expect(row.initial_prompt_delivered).toBeNull();
    });
  });

  describe('toWorkerRow', () => {
    it('should convert agent worker with pid', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        name: 'Claude',
        agentId: 'claude-code-builtin',
        pid: 9999,
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.id).toBe('worker-1');
      expect(row.session_id).toBe('session-1');
      expect(row.type).toBe('agent');
      expect(row.agent_id).toBe('claude-code-builtin');
      expect(row.pid).toBe(9999);
      expect(row.base_commit).toBeNull();
    });

    it('should convert terminal worker', () => {
      const worker = buildPersistedTerminalWorker({
        id: 'worker-1',
        name: 'Terminal',
        pid: 8888,
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.type).toBe('terminal');
      expect(row.agent_id).toBeNull();
      expect(row.base_commit).toBeNull();
    });

    it('should convert git-diff worker', () => {
      const worker = buildPersistedGitDiffWorker({
        id: 'worker-1',
        name: 'Git Diff',
        baseCommit: 'abc123',
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.type).toBe('git-diff');
      expect(row.pid).toBeNull();
      expect(row.agent_id).toBeNull();
      expect(row.base_commit).toBe('abc123');
      expect(row.embedded_agent_id).toBeNull();
    });

    it('should convert file-viewer worker: every type-specific column is empty or default', () => {
      const worker = buildPersistedFileViewerWorker({
        id: 'worker-1',
        name: 'File Viewer',
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.type).toBe('file-viewer');
      expect(row.pid).toBeNull();
      expect(row.agent_id).toBeNull();
      expect(row.base_commit).toBeNull();
      expect(row.embedded_agent_id).toBeNull();
      expect(row.deliver_initial_prompt_on_activation).toBeNull();
      expect(row.sdk_session_id).toBeNull();
      expect(row.model).toBeNull();
      expect(row.reasoning_effort).toBeNull();
      expect(row.context_window_tokens).toBeNull();
    });

    it('sets embedded_agent_id null for agent workers', () => {
      const worker = buildPersistedAgentWorker({ id: 'worker-1' });
      const row = toWorkerRow(worker, 'session-1');
      expect(row.embedded_agent_id).toBeNull();
    });

    it('should convert embedded-agent worker', () => {
      const worker = buildPersistedEmbeddedAgentWorker({
        id: 'worker-1',
        name: 'Embedded Agent',
        embeddedAgentId: 'def-1',
        pid: 4321,
        createdAt: '2024-01-01T00:00:00.000Z',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.type).toBe('embedded-agent');
      expect(row.embedded_agent_id).toBe('def-1');
      expect(row.pid).toBe(4321);
      expect(row.agent_id).toBeNull();
      expect(row.base_commit).toBeNull();
    });

    it('writes deliver_initial_prompt_on_activation: 1 when the persisted worker is eligible', () => {
      const worker = buildPersistedEmbeddedAgentWorker({
        id: 'worker-1',
        embeddedAgentId: 'def-1',
        deliverInitialPromptOnActivation: true,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.deliver_initial_prompt_on_activation).toBe(1);
    });

    it('writes deliver_initial_prompt_on_activation: 0 when the persisted worker is not eligible', () => {
      const worker = buildPersistedEmbeddedAgentWorker({
        id: 'worker-1',
        embeddedAgentId: 'def-1',
        deliverInitialPromptOnActivation: false,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.deliver_initial_prompt_on_activation).toBe(0);
    });

    it('writes deliver_initial_prompt_on_activation: 1 when the persisted agent worker is eligible (Issue #1236)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        deliverInitialPromptOnActivation: true,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.deliver_initial_prompt_on_activation).toBe(1);
    });

    it('writes deliver_initial_prompt_on_activation: 0 when the persisted agent worker is not eligible (Issue #1236)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        deliverInitialPromptOnActivation: false,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.deliver_initial_prompt_on_activation).toBe(0);
    });

    it('writes model and reasoning_effort verbatim when the persisted agent worker has an override (Issue #1541)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.model).toBe('claude-opus-4-6');
      expect(row.reasoning_effort).toBe('high');
    });

    it('writes model: null and reasoning_effort: null when the persisted agent worker has no override (Issue #1541)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        model: null,
        reasoningEffort: null,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.model).toBeNull();
      expect(row.reasoning_effort).toBeNull();
    });

    it('writes sdk_session_id verbatim when the persisted agent worker has a console-minted conversation id (Issue #1387)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        sdkSessionId: 'minted-conversation-id',
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.sdk_session_id).toBe('minted-conversation-id');
    });

    it('writes sdk_session_id: null when the persisted agent worker has no conversation id yet (Issue #1387)', () => {
      const worker = buildPersistedAgentWorker({
        id: 'worker-1',
        sdkSessionId: null,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.sdk_session_id).toBeNull();
    });

    it('writes model, reasoning_effort, and context_window_tokens verbatim when the persisted embedded-agent worker has an override (#1554)', () => {
      const worker = buildPersistedEmbeddedAgentWorker({
        id: 'worker-1',
        embeddedAgentId: 'def-1',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        contextWindowTokens: 200_000,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.model).toBe('gpt-5-codex');
      expect(row.reasoning_effort).toBe('high');
      expect(row.context_window_tokens).toBe(200_000);
    });

    it('writes model/reasoning_effort/context_window_tokens: null when the persisted embedded-agent worker has no override (#1554)', () => {
      const worker = buildPersistedEmbeddedAgentWorker({
        id: 'worker-1',
        embeddedAgentId: 'def-1',
        model: null,
        reasoningEffort: null,
        contextWindowTokens: null,
      });

      const row = toWorkerRow(worker, 'session-1');

      expect(row.model).toBeNull();
      expect(row.reasoning_effort).toBeNull();
      expect(row.context_window_tokens).toBeNull();
    });
  });

  describe('toSessionRow - scope+slug invariants', () => {
    it('should accept legacy session with no dataScope', () => {
      const session = buildPersistedQuickSession({
        id: 'legacy-session',
        // no dataScope, no dataScopeSlug
      });
      // Strip the scope-related fields to simulate legacy state
      const legacy = { ...session };
      delete (legacy as { dataScope?: unknown }).dataScope;
      delete (legacy as { dataScopeSlug?: unknown }).dataScopeSlug;

      const row = toSessionRow(legacy);
      expect(row.data_scope).toBeNull();
      expect(row.data_scope_slug).toBeNull();
    });

    it('should accept quick scope with null slug', () => {
      const session = buildPersistedQuickSession({
        id: 'quick-session',
        dataScope: 'quick',
        dataScopeSlug: null,
      });
      const row = toSessionRow(session);
      expect(row.data_scope).toBe('quick');
      expect(row.data_scope_slug).toBeNull();
    });

    it('should throw DataIntegrityError when quick scope has a non-null slug', () => {
      const session = buildPersistedQuickSession({
        id: 'bad-quick',
        dataScope: 'quick',
        dataScopeSlug: 'unexpected-slug',
      });
      expect(() => toSessionRow(session)).toThrow(DataIntegrityError);
      expect(() => toSessionRow(session)).toThrow(/dataScopeSlug must be null for quick scope/);
    });

    it('should accept repository scope with non-empty slug', () => {
      const session = buildPersistedWorktreeSession({
        id: 'repo-session',
        dataScope: 'repository',
        dataScopeSlug: 'owner/repo',
      });
      const row = toSessionRow(session);
      expect(row.data_scope).toBe('repository');
      expect(row.data_scope_slug).toBe('owner/repo');
    });

    it('should throw DataIntegrityError when repository scope has null slug', () => {
      const session = buildPersistedWorktreeSession({
        id: 'bad-repo',
        dataScope: 'repository',
        dataScopeSlug: null,
      });
      expect(() => toSessionRow(session)).toThrow(DataIntegrityError);
      expect(() => toSessionRow(session)).toThrow(/dataScopeSlug required for repository scope/);
    });

    it('should throw DataIntegrityError when repository scope has empty string slug', () => {
      const session = buildPersistedWorktreeSession({
        id: 'bad-repo-empty',
        dataScope: 'repository',
        dataScopeSlug: '',
      });
      expect(() => toSessionRow(session)).toThrow(DataIntegrityError);
      expect(() => toSessionRow(session)).toThrow(/dataScopeSlug required for repository scope/);
    });
  });

  describe('toPersistedSession - scope+slug invariants', () => {
    function makeSessionRow(overrides: Partial<LegacySessionRow>): LegacySessionRow {
      return {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null,
        worktree_id: null,
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
        ...overrides,
      };
    }

    it('should accept null scope (legacy row) without throwing', () => {
      const row = makeSessionRow({ data_scope: null, data_scope_slug: null });
      const session = toPersistedSession(row, []);
      expect(session.dataScope).toBeUndefined();
    });

    it('should throw when scope=quick has a non-null slug in DB', () => {
      const row = makeSessionRow({ data_scope: 'quick', data_scope_slug: 'unexpected' });
      expect(() => toPersistedSession(row, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(row, [])).toThrow(/inconsistent scope\+slug combination/);
    });

    it('should throw when scope=repository has null slug in DB', () => {
      const row = makeSessionRow({
        type: 'worktree',
        repository_id: 'repo-1',
        worktree_id: 'wt-1',
        data_scope: 'repository',
        data_scope_slug: null,
      });
      expect(() => toPersistedSession(row, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(row, [])).toThrow(/inconsistent scope\+slug combination/);
    });

    it('should throw when scope=repository has empty string slug in DB', () => {
      const row = makeSessionRow({
        type: 'worktree',
        repository_id: 'repo-1',
        worktree_id: 'wt-1',
        data_scope: 'repository',
        data_scope_slug: '',
      });
      expect(() => toPersistedSession(row, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(row, [])).toThrow(/inconsistent scope\+slug combination/);
    });

    it('should throw when data_scope is an unknown value', () => {
      const row = makeSessionRow({
        // Simulate database corruption: column type is wider than the union.
        // Literal-to-literal casts are allowed by TS without an `unknown`
        // bridge (both sides share the `string` base type).
        data_scope: 'unknown' as 'quick' | 'repository' | null,
        data_scope_slug: null,
      });
      expect(() => toPersistedSession(row, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(row, [])).toThrow(/data_scope \(unexpected value: unknown\)/);
    });

    it('should accept valid quick scope (null slug) on read', () => {
      const row = makeSessionRow({ data_scope: 'quick', data_scope_slug: null });
      const session = toPersistedSession(row, []);
      expect(session.dataScope).toBe('quick');
      expect(session.dataScopeSlug).toBeNull();
    });

    it('should accept valid repository scope (non-empty slug) on read', () => {
      const row = makeSessionRow({
        type: 'worktree',
        repository_id: 'repo-1',
        worktree_id: 'wt-1',
        data_scope: 'repository',
        data_scope_slug: 'owner/repo',
      });
      const session = toPersistedSession(row, []);
      expect(session.dataScope).toBe('repository');
      expect(session.dataScopeSlug).toBe('owner/repo');
    });

    it('should throw when recovery_state is an unknown value', () => {
      const row = makeSessionRow({
        // Literal-to-literal cast; see the data_scope test above.
        recovery_state: 'mystery' as 'healthy' | 'orphaned',
      });
      expect(() => toPersistedSession(row, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(row, [])).toThrow(/recovery_state \(unexpected value: mystery\)/);
    });

    it('should treat null recovery_state as healthy (legacy row)', () => {
      const row = makeSessionRow({
        // `recovery_state` (added later, TS-typed as non-null on `Session`)
        // may still hold SQL NULL on a pre-backfill row; `LegacySessionRow`
        // widens the field to `... | null` so this is a plain literal, no
        // cast needed.
        recovery_state: null,
      });
      const session = toPersistedSession(row, []);
      expect(session.recoveryState).toBe('healthy');
    });
  });

  describe('toPersistedWorker - data integrity', () => {
    it('should throw DataIntegrityError when agent_id is missing for agent worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        pid: null,
        agent_id: null, // Missing required field
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      expect(() => toPersistedWorker(dbWorker)).toThrow(DataIntegrityError);
      expect(() => toPersistedWorker(dbWorker)).toThrow(/agent_id/);
    });

    it('should throw DataIntegrityError when base_commit is missing for git-diff worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'git-diff',
        name: 'Git Diff',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        pid: null,
        agent_id: null,
        base_commit: null, // Missing required field
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      expect(() => toPersistedWorker(dbWorker)).toThrow(DataIntegrityError);
      expect(() => toPersistedWorker(dbWorker)).toThrow(/base_commit/);
    });

    it('should convert valid agent worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect(worker.type).toBe('agent');
      expect((worker as PersistedAgentWorker).agentId).toBe('claude-code-builtin');
    });

    it('round-trips a non-null model/reasoning_effort override (Issue #1541)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedAgentWorker;

      expect(worker.model).toBe('claude-opus-4-6');
      expect(worker.reasoningEffort).toBe('high');
    });

    it('round-trips a NULL model/reasoning_effort as null, never as a third empty-string state (Issue #1541)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedAgentWorker;

      expect(worker.model).toBeNull();
      expect(worker.reasoningEffort).toBeNull();
    });

    it('round-trips a non-null sdk_session_id for agent workers (Issue #1387)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: 'minted-conversation-id',
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedAgentWorker;

      expect(worker.sdkSessionId).toBe('minted-conversation-id');
    });

    it('round-trips a NULL sdk_session_id as null for agent workers (Issue #1387)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedAgentWorker;

      expect(worker.sdkSessionId).toBeNull();
    });

    // Mapper-layer analogue of the WorkerManager-layer restore/persist
    // round-trip pin in worker-manager.test.ts -- both mapper directions
    // (toWorkerRow then toPersistedWorker), not just one in isolation.
    it("round-trips an agent worker's sdkSessionId through toWorkerRow -> toPersistedWorker unchanged (Issue #1387)", () => {
      const original = buildPersistedAgentWorker({
        id: 'worker-roundtrip-agent',
        sdkSessionId: 'minted-conversation-id',
      });

      const row = toWorkerRow(original, 'session-1');
      const selectRow = row as Worker;

      const roundTripped = toPersistedWorker(selectRow) as PersistedAgentWorker;

      expect(roundTripped.sdkSessionId).toBe(original.sdkSessionId);
    });

    it('maps deliver_initial_prompt_on_activation: 1 to deliverInitialPromptOnActivation: true for agent workers (Issue #1236)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: 1,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect((worker as PersistedAgentWorker).deliverInitialPromptOnActivation).toBe(true);
    });

    it('maps deliver_initial_prompt_on_activation: null to deliverInitialPromptOnActivation: false for agent workers (Issue #1236)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'agent',
        name: 'Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 1234,
        agent_id: 'claude-code-builtin',
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect((worker as PersistedAgentWorker).deliverInitialPromptOnActivation).toBe(false);
    });

    it('should convert valid terminal worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'terminal',
        name: 'Terminal',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 5678,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect(worker.type).toBe('terminal');
      expect((worker as PersistedTerminalWorker).pid).toBe(5678);
    });

    it('should convert valid git-diff worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'git-diff',
        name: 'Git Diff',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: 'abc123def456',
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect(worker.type).toBe('git-diff');
      expect((worker as PersistedGitDiffWorker).baseCommit).toBe('abc123def456');
    });

    it('should convert a valid file-viewer worker (no type-specific column is required)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'file-viewer',
        name: 'File Viewer',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: null,
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      expect(toPersistedWorker(dbWorker)).toEqual({
        id: 'worker-1',
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: '2024-01-01T00:00:00.000Z',
      });
    });

    it('should throw DataIntegrityError when embedded_agent_id is missing for embedded-agent worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'embedded-agent',
        name: 'Embedded Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: null, // Missing required field
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      expect(() => toPersistedWorker(dbWorker)).toThrow(DataIntegrityError);
      expect(() => toPersistedWorker(dbWorker)).toThrow(/embedded_agent_id/);
    });

    it('should convert valid embedded-agent worker', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'embedded-agent',
        name: 'Embedded Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: 4321,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: 'def-1',
        deliver_initial_prompt_on_activation: 1,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect(worker.type).toBe('embedded-agent');
      expect((worker as PersistedEmbeddedAgentWorker).embeddedAgentId).toBe('def-1');
      expect((worker as PersistedEmbeddedAgentWorker).pid).toBe(4321);
      expect((worker as PersistedEmbeddedAgentWorker).deliverInitialPromptOnActivation).toBe(true);
    });

    it('maps deliver_initial_prompt_on_activation: null to deliverInitialPromptOnActivation: false', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'embedded-agent',
        name: 'Embedded Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: 'def-1',
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker);

      expect((worker as PersistedEmbeddedAgentWorker).deliverInitialPromptOnActivation).toBe(false);
    });

    it('round-trips a non-null model/reasoning_effort/context_window_tokens override for embedded-agent workers (#1554)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'embedded-agent',
        name: 'Embedded Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: 'def-1',
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: 'gpt-5-codex',
        reasoning_effort: 'high',
        context_window_tokens: 200_000,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedEmbeddedAgentWorker;

      expect(worker.model).toBe('gpt-5-codex');
      expect(worker.reasoningEffort).toBe('high');
      expect(worker.contextWindowTokens).toBe(200_000);
    });

    it('round-trips a NULL model/reasoning_effort/context_window_tokens as null for embedded-agent workers (#1554)', () => {
      const dbWorker: Worker = {
        id: 'worker-1',
        session_id: 'session-1',
        type: 'embedded-agent',
        name: 'Embedded Agent',
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        pid: null,
        agent_id: null,
        base_commit: null,
        embedded_agent_id: 'def-1',
        deliver_initial_prompt_on_activation: null,
        sdk_session_id: null,
        auto_compaction: 1,
        model: null,
        reasoning_effort: null,
        context_window_tokens: null,
      };

      const worker = toPersistedWorker(dbWorker) as PersistedEmbeddedAgentWorker;

      expect(worker.model).toBeNull();
      expect(worker.reasoningEffort).toBeNull();
      expect(worker.contextWindowTokens).toBeNull();
    });

    // R2b (pre-pr-completeness.md's mapper round-trip requirement, #1554):
    // a persisted embedded-agent worker's model/reasoningEffort/
    // contextWindowTokens survive a full PersistedWorker -> DB row ->
    // PersistedWorker round trip through BOTH mapper directions
    // (toWorkerRow then toPersistedWorker), not just one direction in
    // isolation. This is the mapper-layer analogue of the
    // WorkerManager-layer restore/persist round-trip pins in
    // worker-manager.test.ts.
    it('round-trips model/reasoningEffort/contextWindowTokens through toWorkerRow -> toPersistedWorker unchanged (#1554, R2b)', () => {
      const original = buildPersistedEmbeddedAgentWorker({
        id: 'worker-roundtrip',
        embeddedAgentId: 'def-1',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        contextWindowTokens: 200_000,
      });

      const row = toWorkerRow(original, 'session-1');
      // toWorkerRow returns a NewWorker (Insertable), whose created_at/
      // updated_at are statically `string | undefined` (Generated<>'s
      // insert-side shape) even though the values it actually writes are
      // always concrete strings. Cast to `Worker` (Selectable) the way a
      // real INSERT-then-SELECT round trip would read the row back, so
      // toPersistedWorker receives what production actually hands it.
      const selectRow = row as Worker;

      const roundTripped = toPersistedWorker(selectRow) as PersistedEmbeddedAgentWorker;

      expect(roundTripped.model).toBe(original.model);
      expect(roundTripped.reasoningEffort).toBe(original.reasoningEffort);
      expect(roundTripped.contextWindowTokens).toBe(original.contextWindowTokens);
    });
  });

  describe('toPersistedSession - data integrity', () => {
    it('should throw DataIntegrityError when repository_id is missing for worktree session', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'worktree',
        location_path: '/path',
        server_pid: 1234,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null, // Missing required field
        worktree_id: 'branch',
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      expect(() => toPersistedSession(dbSession, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(dbSession, [])).toThrow(/repository_id/);
    });

    it('should throw DataIntegrityError when worktree_id is missing for worktree session', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'worktree',
        location_path: '/path',
        server_pid: 1234,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: 'repo-1',
        worktree_id: null, // Missing required field
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      expect(() => toPersistedSession(dbSession, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(dbSession, [])).toThrow(/worktree_id/);
    });

    it('should convert valid quick session', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: 1234,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: 'test',
        initial_prompt_delivered: null,
        title: 'Test',
        repository_id: null,
        worktree_id: null,
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      const session = toPersistedSession(dbSession, []);

      expect(session.type).toBe('quick');
      expect(session.initialPrompt).toBe('test');
    });

    it('should map initial_prompt_delivered 1/0/null to true/false/undefined', () => {
      const base: Omit<Session, 'initial_prompt_delivered'> = {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: 1234,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: 'test',
        title: 'Test',
        repository_id: null,
        worktree_id: null,
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      expect(toPersistedSession({ ...base, initial_prompt_delivered: 1 }, []).initialPromptDelivered).toBe(true);
      expect(toPersistedSession({ ...base, initial_prompt_delivered: 0 }, []).initialPromptDelivered).toBe(false);
      expect(toPersistedSession({ ...base, initial_prompt_delivered: null }, []).initialPromptDelivered).toBeUndefined();
    });

    it('should convert valid worktree session', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'worktree',
        location_path: '/path/to/worktree',
        server_pid: 1234,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: 'test prompt',
        initial_prompt_delivered: null,
        title: 'Test Session',
        repository_id: 'repo-1',
        worktree_id: 'feature-branch',
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      const session = toPersistedSession(dbSession, []);

      expect(session.type).toBe('worktree');
      expect((session as PersistedWorktreeSession).repositoryId).toBe('repo-1');
      expect((session as PersistedWorktreeSession).worktreeId).toBe('feature-branch');
    });

    it('should include provided workers in session', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: 1234,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null,
        worktree_id: null,
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      const workers = [
        buildPersistedAgentWorker({
          id: 'worker-1',
          name: 'Claude',
          agentId: 'claude-code-builtin',
          pid: 1234,
          createdAt: '2024-01-01T00:00:00.000Z',
        }),
      ];

      const session = toPersistedSession(dbSession, workers);

      expect(session.workers).toHaveLength(1);
      expect(session.workers[0].id).toBe('worker-1');
    });

    it('should handle optional fields as undefined when null in database', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null,
        worktree_id: null,
        paused_at: null,
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      const session = toPersistedSession(dbSession, []);

      expect(session.serverPid).toBeUndefined();
      expect(session.initialPrompt).toBeUndefined();
      expect(session.title).toBeUndefined();
      expect(session.pausedAt).toBeUndefined();
    });

    for (const [stored, pausedAt, read] of [
      ['user', '2025-06-15T12:00:00.000Z', 'user'],
      ['agent', '2025-06-15T12:00:00.000Z', 'agent'],
      ['server', '2025-06-15T12:00:00.000Z', 'server'],
      ['someone-else', '2025-06-15T12:00:00.000Z', undefined],
      [null, '2025-06-15T12:00:00.000Z', undefined],
      ['server', null, undefined],
    ] as const) {
      it(`reads the stored origin ${stored} with pause time ${pausedAt} as ${read}`, () => {
        const row = toSessionRow(buildPersistedQuickSession());

        // The stored column can hold a value its type does not name.
        const storedOrigin = stored as Session['paused_origin'];

        const session = toPersistedSession({ ...row, paused_at: pausedAt, paused_origin: storedOrigin }, []);

        expect(session.pausedOrigin).toBe(read);
      });
    }

    it('should map paused_at timestamp to pausedAt', () => {
      const dbSession: Session = {
        id: 'session-1',
        type: 'quick',
        location_path: '/path',
        server_pid: null,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null,
        worktree_id: null,
        paused_at: '2025-06-15T12:00:00.000Z',
        paused_origin: null,
        parent_session_id: null,
        parent_worker_id: null,
        created_by: null,
        initiated_by: null,
        data_scope: null,
        data_scope_slug: null,
        recovery_state: 'healthy',
        orphaned_at: null,
        orphaned_reason: null,
      };

      const session = toPersistedSession(dbSession, []);

      expect(session.pausedAt).toBe('2025-06-15T12:00:00.000Z');
    });
  });

  describe('DataIntegrityError', () => {
    it('should have correct error message format', () => {
      const error = new DataIntegrityError('worker', 'worker-123', 'agent_id (missing required field)');

      expect(error.message).toBe(
        "Data integrity error: worker 'worker-123' has invalid agent_id (missing required field)"
      );
      expect(error.entityType).toBe('worker');
      expect(error.entityId).toBe('worker-123');
      expect(error.issue).toBe('agent_id (missing required field)');
    });

    it('should be instanceof Error', () => {
      const error = new DataIntegrityError('session', 'session-1', 'repository_id (missing required field)');
      expect(error instanceof Error).toBe(true);
      expect(error instanceof DataIntegrityError).toBe(true);
    });

    it('should have correct name property', () => {
      const error = new DataIntegrityError('worker', 'worker-1', 'type (unexpected value: unknown)');
      expect(error.name).toBe('DataIntegrityError');
    });
  });

  describe('toPersistedWorker - type validation', () => {
    /**
     * `Worker` has no private fields, so `Partial<Worker>` retains the same
     * shape and this single-step cast type-checks without bridging through
     * `unknown`.
     */
    function asWorker(stub: Partial<Worker>): Worker {
      return stub as Worker;
    }

    it('should throw DataIntegrityError for unknown worker type', () => {
      // Simulate database corruption where type column has an unexpected value.
      // `type` is deliberately outside `Worker['type']`'s union: a literal-to-
      // literal cast is allowed by TS without an `unknown` bridge (both sides
      // share the `string` base type), so only this one field needs it.
      const dbWorker = asWorker({
        id: 'worker-1',
        session_id: 'session-1',
        type: 'unknown-type' as Worker['type'],
        name: 'Unknown',
        created_at: new Date().toISOString(),
        pid: null,
        agent_id: null,
        base_commit: null,
      });

      expect(() => toPersistedWorker(dbWorker)).toThrow(DataIntegrityError);
      expect(() => toPersistedWorker(dbWorker)).toThrow(/type \(unexpected value: unknown-type\)/);
    });
  });

  describe('toPersistedSession - type validation', () => {
    /**
     * `Session` has no private fields, so `Partial<Session>` retains the
     * same shape and this single-step cast type-checks without bridging
     * through `unknown`.
     */
    function asSession(stub: Partial<Session>): Session {
      return stub as Session;
    }

    it('should throw DataIntegrityError for unknown session type', () => {
      // Simulate database corruption where type column has an unexpected
      // value. Same literal-to-literal reasoning as the worker test above.
      const dbSession = asSession({
        id: 'session-1',
        type: 'invalid-type' as Session['type'],
        location_path: '/path',
        server_pid: 1234,
        created_at: new Date().toISOString(),
        initial_prompt: null,
        initial_prompt_delivered: null,
        title: null,
        repository_id: null,
        worktree_id: null,
      });

      expect(() => toPersistedSession(dbSession, [])).toThrow(DataIntegrityError);
      expect(() => toPersistedSession(dbSession, [])).toThrow(/type \(unexpected value: invalid-type\)/);
    });
  });

  describe('assertNever', () => {
    it('should throw error with message when called', () => {
      // This should never be called in normal code, but we test it for coverage
      expect(() => assertNever('invalid' as never, 'Unexpected value')).toThrow('Unexpected value');
    });

    it('should include the unexpected value in the error message', () => {
      expect(() => assertNever('test-value' as never, 'Unknown type')).toThrow(
        'Unknown type: Unexpected value: "test-value"'
      );
    });

    it('should work without a custom message', () => {
      expect(() => assertNever('some-value' as never)).toThrow('Unexpected value: "some-value"');
    });
  });

  describe('toRepositoryRow', () => {
    it('should convert Repository to database row', () => {
      const repository = buildPersistedRepository({
        id: 'repo-1',
        name: 'my-project',
        path: '/home/user/projects/my-project',
        createdAt: '2024-01-15T10:30:00.000Z',
      });

      const row = toRepositoryRow(repository);

      expect(row.id).toBe('repo-1');
      expect(row.name).toBe('my-project');
      expect(row.path).toBe('/home/user/projects/my-project');
      expect(row.created_at).toBe('2024-01-15T10:30:00.000Z');
      expect(row.updated_at).toBeDefined();
      expect(row.setup_command).toBeNull();
      expect(row.cleanup_command).toBeNull();
      expect(row.default_agent_id).toBeNull();
      // The v40 `orchestrator_session_id` column was dropped in v42 (Issue
      // #1725); `NewRepository` no longer has the field, so the type system
      // rejects a reintroduced write at compile time. No runtime pin needed.
      expect(row.issue_trigger_labels).toBeNull();
    });

    it('should map defaultAgentId to default_agent_id', () => {
      const repository = buildPersistedRepository({
        id: 'repo-default-agent',
        name: 'default-agent-project',
        path: '/home/user/projects/default-agent-project',
        createdAt: '2024-01-15T10:30:00.000Z',
        defaultAgentId: 'custom-agent-1',
      });

      const row = toRepositoryRow(repository);

      expect(row.default_agent_id).toBe('custom-agent-1');
    });

    it('should map cleanupCommand to cleanup_command', () => {
      const repository = buildPersistedRepository({
        id: 'repo-cleanup',
        name: 'cleanup-project',
        path: '/home/user/projects/cleanup-project',
        createdAt: '2024-01-15T10:30:00.000Z',
        cleanupCommand: 'docker compose down',
      });

      const row = toRepositoryRow(repository);

      expect(row.cleanup_command).toBe('docker compose down');
    });

    it('should map pauseCommand and resumeCommand to pause_command and resume_command', () => {
      const repository = buildPersistedRepository({
        id: 'repo-hooks',
        name: 'hooks-project',
        path: '/home/user/projects/hooks-project',
        createdAt: '2024-01-15T10:30:00.000Z',
        pauseCommand: 'docker compose stop',
        resumeCommand: 'docker compose start',
      });

      const row = toRepositoryRow(repository);

      expect(row.pause_command).toBe('docker compose stop');
      expect(row.resume_command).toBe('docker compose start');
    });
  });

  describe('toRepository', () => {
    it('should convert database row to Repository', () => {
      const row: RepositoryRow = {
        id: 'repo-2',
        name: 'another-project',
        path: '/opt/repos/another-project',
        created_at: '2024-02-20T14:00:00.000Z',
        updated_at: '2024-02-20T14:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.id).toBe('repo-2');
      expect(repository.name).toBe('another-project');
      expect(repository.path).toBe('/opt/repos/another-project');
      expect(repository.createdAt).toBe('2024-02-20T14:00:00.000Z');
      expect(repository.setupCommand).toBeNull();
      expect(repository.cleanupCommand).toBeNull();
      expect(repository.envVars).toBeNull();
      expect(repository.defaultAgentId).toBeNull();
      expect(repository.orchestratorSessionIds).toEqual([]);
      expect(repository.issueTriggerLabels).toBeNull();
      expect(repository.sharedAccountUsername).toBeNull();
    });

    it('should default sharedAccountUsername to null when the third argument is omitted', () => {
      const row: RepositoryRow = {
        id: 'repo-shared-account',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: 'user-shared',
      };

      const repository = toRepository(row);

      // reach: a bound `shared_account_user_id` on the row alone must not
      // leak into the output -- resolution is the caller's job (the third
      // argument), not something `toRepository` re-derives from the row.
      expect(repository.sharedAccountUsername).toBeNull();
    });

    it('should use the provided sharedAccountUsername (third argument)', () => {
      const row: RepositoryRow = {
        id: 'repo-shared-account',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: 'user-shared',
      };

      const repository = toRepository(row, [], 'shared-bot');

      expect(repository.sharedAccountUsername).toBe('shared-bot');
    });

    it('should default orchestratorSessionIds to [] when the second argument is omitted', () => {
      const row: RepositoryRow = {
        id: 'repo-orchestrator',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      // reach: `RepositoryRow` no longer has an `orchestrator_session_id`
      // field to read (dropped in v42); `toRepository` must default from
      // the second argument alone.
      expect(repository.orchestratorSessionIds).toEqual([]);
    });

    it('should use the provided orchestratorSessionIds array (Issue #1716)', () => {
      const row: RepositoryRow = {
        id: 'repo-orchestrator',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row, ['session-a', 'session-b']);

      // reach: dropping or reordering the second argument on the way to
      // the returned object fails this test.
      expect(repository.orchestratorSessionIds).toEqual(['session-a', 'session-b']);
    });

    it('should map issue_trigger_labels to issueTriggerLabels', () => {
      const row: RepositoryRow = {
        id: 'repo-issue-labels',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: 'bug, needs-triage',
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.issueTriggerLabels).toBe('bug, needs-triage');
    });

    it('should handle created_at correctly', () => {
      const row: RepositoryRow = {
        id: 'repo-3',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      // Verify createdAt is correctly mapped from created_at
      expect(repository.createdAt).toBe('2024-12-01T00:00:00.000Z');
    });

    it('should map cleanup_command to cleanupCommand', () => {
      const row: RepositoryRow = {
        id: 'repo-cleanup',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: 'docker compose down',
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.cleanupCommand).toBe('docker compose down');
    });

    it('should map pause_command and resume_command to pauseCommand and resumeCommand', () => {
      const row: RepositoryRow = {
        id: 'repo-hooks',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: 'docker compose stop',
        resume_command: 'docker compose start',
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.pauseCommand).toBe('docker compose stop');
      expect(repository.resumeCommand).toBe('docker compose start');
    });

    it('should map setup_command to setupCommand', () => {
      const row: RepositoryRow = {
        id: 'repo-4',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: 'npm install',
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: null,
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.setupCommand).toBe('npm install');
    });

    it('should map env_vars to envVars', () => {
      const row: RepositoryRow = {
        id: 'repo-5',
        name: 'test-repo',
        path: '/tmp/test-repo',
        created_at: '2024-12-01T00:00:00.000Z',
        updated_at: '2024-12-01T00:00:00.000Z',
        setup_command: null,
        cleanup_command: null,
        pause_command: null,
        resume_command: null,
        env_vars: 'FOO=bar\nBAZ=qux',
        description: null,
        default_agent_id: null,
        issue_trigger_labels: null,
        shared_account_user_id: null,
      };

      const repository = toRepository(row);

      expect(repository.envVars).toBe('FOO=bar\nBAZ=qux');
    });
  });

  describe('toAgentRow', () => {
    it('should convert AgentDefinition to database row', () => {
      const agent = buildAgentDefinition({
        id: 'custom-agent-1',
        name: 'My Custom Agent',
        commandTemplate: 'my-agent --prompt {{prompt}} --dir {{cwd}}',
        continueTemplate: 'my-agent --continue --dir {{cwd}}',
        headlessTemplate: 'my-agent --headless --prompt {{prompt}} --dir {{cwd}}',
        description: 'A custom agent for testing',
        isBuiltIn: false,
        createdAt: '2024-03-10T09:00:00.000Z',
        capabilities: {
          supportsContinue: true,
          supportsHeadlessMode: true,
          supportsActivityDetection: false,
        },
      });

      const row = toAgentRow(agent);

      expect(row.id).toBe('custom-agent-1');
      expect(row.name).toBe('My Custom Agent');
      expect(row.command_template).toBe('my-agent --prompt {{prompt}} --dir {{cwd}}');
      expect(row.continue_template).toBe('my-agent --continue --dir {{cwd}}');
      expect(row.headless_template).toBe('my-agent --headless --prompt {{prompt}} --dir {{cwd}}');
      expect(row.description).toBe('A custom agent for testing');
      expect(row.is_built_in).toBe(0);
      expect(row.created_at).toBe('2024-03-10T09:00:00.000Z');
      expect(row.updated_at).toBeDefined();
      expect(row.activity_patterns).toBeNull();
    });

    it('should serialize activityPatterns as JSON', () => {
      const agent = buildAgentDefinition({
        id: 'agent-with-patterns',
        name: 'Agent With Patterns',
        commandTemplate: 'agent-cmd {{prompt}}',
        isBuiltIn: false,
        createdAt: '2024-03-10T09:00:00.000Z',
        activityPatterns: {
          askingPatterns: ['^Question:', '^Input needed:'],
        },
        capabilities: {
          supportsContinue: false,
          supportsHeadlessMode: false,
          supportsActivityDetection: true,
        },
      });

      const row = toAgentRow(agent);

      expect(row.activity_patterns).not.toBeNull();
      const parsed = JSON.parse(row.activity_patterns!);
      expect(parsed.askingPatterns).toEqual(['^Question:', '^Input needed:']);
    });

    it('should handle null optional fields', () => {
      const agent = buildAgentDefinition({
        id: 'minimal-agent',
        name: 'Minimal Agent',
        commandTemplate: 'minimal-cmd {{prompt}}',
        isBuiltIn: false,
        createdAt: '2024-03-10T09:00:00.000Z',
        capabilities: {
          supportsContinue: false,
          supportsHeadlessMode: false,
          supportsActivityDetection: false,
        },
      });

      const row = toAgentRow(agent);

      expect(row.continue_template).toBeNull();
      expect(row.headless_template).toBeNull();
      expect(row.description).toBeNull();
      expect(row.activity_patterns).toBeNull();
    });
  });

  describe('toAgentDefinition', () => {
    /**
     * `AgentRow` has no private fields, so `Partial<LegacyAgentRow>` retains
     * the same shape and this single-step cast type-checks without bridging
     * through `unknown`. `LegacyAgentRow` already widens `created_at` /
     * `updated_at` to `string | null`, so a stub simulating a legacy row
     * with null timestamps needs no `unknown` bridge either.
     */
    function asAgentRow(stub: Partial<LegacyAgentRow>): LegacyAgentRow {
      return stub as LegacyAgentRow;
    }

    it('should convert database row to AgentDefinition', () => {
      const row: AgentRow = {
        id: 'db-agent-1',
        name: 'DB Agent',
        command_template: 'db-agent --prompt {{prompt}}',
        continue_template: 'db-agent --continue',
        headless_template: 'db-agent --headless {{prompt}}',
        description: 'Agent from database',
        is_built_in: 0,
        created_at: '2024-04-01T12:00:00.000Z',
        updated_at: '2024-04-01T12:00:00.000Z',
        activity_patterns: null,
        base_agent_id: null,
      };

      const agent = toAgentDefinition(row);

      expect(agent.id).toBe('db-agent-1');
      expect(agent.name).toBe('DB Agent');
      expect(agent.commandTemplate).toBe('db-agent --prompt {{prompt}}');
      expect(agent.continueTemplate).toBe('db-agent --continue');
      expect(agent.headlessTemplate).toBe('db-agent --headless {{prompt}}');
      expect(agent.description).toBe('Agent from database');
      expect(agent.isBuiltIn).toBe(false);
      expect(agent.createdAt).toBe('2024-04-01T12:00:00.000Z');
      expect(agent.activityPatterns).toBeUndefined();
    });

    it('should parse activityPatterns JSON', () => {
      const row: AgentRow = {
        id: 'agent-patterns',
        name: 'Agent With Patterns',
        command_template: 'cmd {{prompt}}',
        continue_template: null,
        headless_template: null,
        description: null,
        is_built_in: 0,
        created_at: '2024-04-01T12:00:00.000Z',
        updated_at: '2024-04-01T12:00:00.000Z',
        activity_patterns: JSON.stringify({
          askingPatterns: ['^Ask:', '^Input:'],
        }),
        base_agent_id: null,
      };

      const agent = toAgentDefinition(row);

      expect(agent.activityPatterns).toBeDefined();
      expect(agent.activityPatterns!.askingPatterns).toEqual(['^Ask:', '^Input:']);
    });

    it('should recompute capabilities from templates', () => {
      // Agent with continue and headless templates
      const rowWithBoth: AgentRow = {
        id: 'capable-agent',
        name: 'Capable Agent',
        command_template: 'cmd {{prompt}}',
        continue_template: 'cmd --continue',
        headless_template: 'cmd --headless {{prompt}}',
        description: null,
        is_built_in: 0,
        created_at: '2024-04-01T12:00:00.000Z',
        updated_at: '2024-04-01T12:00:00.000Z',
        activity_patterns: null,
        base_agent_id: null,
      };

      const agentWithBoth = toAgentDefinition(rowWithBoth);
      expect(agentWithBoth.capabilities.supportsContinue).toBe(true);
      expect(agentWithBoth.capabilities.supportsHeadlessMode).toBe(true);

      // Agent without templates
      const rowWithout: AgentRow = {
        id: 'basic-agent',
        name: 'Basic Agent',
        command_template: 'basic {{prompt}}',
        continue_template: null,
        headless_template: null,
        description: null,
        is_built_in: 0,
        created_at: '2024-04-01T12:00:00.000Z',
        updated_at: '2024-04-01T12:00:00.000Z',
        activity_patterns: null,
        base_agent_id: null,
      };

      const agentWithout = toAgentDefinition(rowWithout);
      expect(agentWithout.capabilities.supportsContinue).toBe(false);
      expect(agentWithout.capabilities.supportsHeadlessMode).toBe(false);
    });

    it('should handle null/undefined optional fields', () => {
      // Test fallback behavior if DB somehow contains null (defensive test).
      // `created_at`/`updated_at` are deliberately set to `null` here to
      // simulate a legacy (pre-backfill) row; `LegacyAgentRow` widens both
      // fields to `string | null`, so this needs no cast at all.
      const row = asAgentRow({
        id: 'null-fields-agent',
        name: 'Agent With Nulls',
        command_template: 'cmd {{prompt}}',
        continue_template: null,
        headless_template: null,
        description: null,
        is_built_in: 0,
        created_at: null,
        updated_at: null,
        activity_patterns: null,
      });

      const agent = toAgentDefinition(row);

      expect(agent.continueTemplate).toBeUndefined();
      expect(agent.headlessTemplate).toBeUndefined();
      expect(agent.description).toBeUndefined();
      expect(agent.activityPatterns).toBeUndefined();
      // createdAt should have a fallback when null
      expect(agent.createdAt).toBeDefined();
      expect(typeof agent.createdAt).toBe('string');
      expect(agent.createdAt).not.toBeNull();
      expect(new Date(agent.createdAt as string).toISOString()).toBe(agent.createdAt);
    });
  });

  describe('toEmbeddedAgentRow / toEmbeddedAgentDefinition', () => {
    const fullDefinition: EmbeddedAgentDefinition = {
      id: 'def-1',
      name: 'Ollama qwen3:32b',
      description: 'Local model',
      engine: 'openai-api',
      provider: {
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen3:32b',
        apiKeyRef: 'my-key',
      },
      systemPrompt: 'You are helpful.',
      maxToolIterations: 30,
      enabledTools: ['Read', 'Glob'],
      instructions: ['docs/local-note.md', 'CONTRIBUTING.md'],
      contextWindowTokens: 128000,
      compaction: { threshold: 0.75 },
      createdBy: 'user-uuid',
      isBuiltIn: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };

    it('flattens provider fields into provider_* columns', () => {
      const row = toEmbeddedAgentRow(fullDefinition);

      expect(row.id).toBe('def-1');
      expect(row.name).toBe('Ollama qwen3:32b');
      expect(row.description).toBe('Local model');
      expect(row.provider_base_url).toBe('http://localhost:11434/v1');
      expect(row.provider_model).toBe('qwen3:32b');
      expect(row.provider_api_key_ref).toBe('my-key');
      expect(row.system_prompt).toBe('You are helpful.');
      expect(row.max_tool_iterations).toBe(30);
      expect(row.enabled_tools).toBe('["Read","Glob"]');
      expect(row.instructions).toBe('["docs/local-note.md","CONTRIBUTING.md"]');
      expect(row.context_window_tokens).toBe(128000);
      expect(row.compaction_threshold).toBe(0.75);
      expect(row.created_by).toBe('user-uuid');
    });

    it('maps absent optional fields to null columns', () => {
      const minimal: EmbeddedAgentDefinition = {
        id: 'def-2',
        name: 'Minimal',
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        createdBy: 'user-uuid',
        isBuiltIn: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      const row = toEmbeddedAgentRow(minimal);

      expect(row.description).toBeNull();
      expect(row.provider_api_key_ref).toBeNull();
      expect(row.system_prompt).toBeNull();
      expect(row.max_tool_iterations).toBeNull();
      expect(row.enabled_tools).toBeNull();
      expect(row.instructions).toBeNull();
      expect(row.context_window_tokens).toBeNull();
      expect(row.compaction_threshold).toBeNull();
    });

    it('maps an empty compaction object to a null threshold column', () => {
      // `{}` is a legitimate value (the schema allows it) and must round-trip
      // to "unconfigured", not to some invented number.
      const emptyCompaction: EmbeddedAgentDefinition = {
        id: 'def-empty-compaction',
        name: 'EmptyCompaction',
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        compaction: {},
        createdBy: 'user-uuid',
        isBuiltIn: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      expect(toEmbeddedAgentRow(emptyCompaction).compaction_threshold).toBeNull();
    });

    it('maps an explicit empty enabledTools array to a serialized empty-array column', () => {
      const emptyTools: EmbeddedAgentDefinition = {
        id: 'def-4',
        name: 'AllToolsOff',
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        enabledTools: [],
        createdBy: 'user-uuid',
        isBuiltIn: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      const row = toEmbeddedAgentRow(emptyTools);

      expect(row.enabled_tools).toBe('[]');
    });

    it('maps an explicit empty instructions array to a serialized empty-array column', () => {
      const emptyInstructions: EmbeddedAgentDefinition = {
        id: 'def-6',
        name: 'NoInstructions',
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        instructions: [],
        createdBy: 'user-uuid',
        isBuiltIn: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      const row = toEmbeddedAgentRow(emptyInstructions);

      expect(row.instructions).toBe('[]');
    });

    it('round-trips a full definition through row and back', () => {
      const row = toEmbeddedAgentRow(fullDefinition);
      // Simulate a SELECT row: the Generated timestamp columns resolve to the
      // inserted strings, and nullable columns are concrete null (not undefined).
      const selectRow: EmbeddedAgentRow = {
        id: row.id,
        name: row.name,
        description: row.description ?? null,
        engine: 'openai-api',
        provider_base_url: row.provider_base_url ?? null,
        provider_model: row.provider_model,
        provider_api_key_ref: row.provider_api_key_ref ?? null,
        provider_supports_images: row.provider_supports_images ?? null,
        system_prompt: row.system_prompt ?? null,
        max_tool_iterations: row.max_tool_iterations ?? null,
        enabled_tools: row.enabled_tools ?? null,
        instructions: row.instructions ?? null,
        context_window_tokens: row.context_window_tokens ?? null,
        compaction_threshold: row.compaction_threshold ?? null,
        created_by: row.created_by,
        is_built_in: 0,
        created_at: fullDefinition.createdAt,
        updated_at: fullDefinition.updatedAt,
      };

      const restored = toEmbeddedAgentDefinition(selectRow);

      expect(restored).toEqual(fullDefinition);
    });

    it('unflattens null columns to undefined optional fields', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-3',
        name: 'Nulls',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: null,
        instructions: null,
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      const restored = toEmbeddedAgentDefinition(selectRow);

      expect(restored.description).toBeUndefined();
      expect(restored.engine).toBe('openai-api');
      if (restored.engine === 'openai-api') {
        expect(restored.provider.apiKeyRef).toBeUndefined();
        expect(restored.provider.supportsImages).toBeUndefined();
      }
      expect(restored.systemPrompt).toBeUndefined();
      expect(restored.maxToolIterations).toBeUndefined();
      expect(restored.enabledTools).toBeUndefined();
      expect(restored.instructions).toBeUndefined();
      expect(restored.contextWindowTokens).toBeUndefined();
      expect(restored.compaction).toBeUndefined();
    });

    it('unflattens a serialized empty-array column to an explicit empty array', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-5',
        name: 'EmptyTools',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: '[]',
        instructions: '[]',
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      const restored = toEmbeddedAgentDefinition(selectRow);

      expect(restored.enabledTools).toEqual([]);
      expect(restored.instructions).toEqual([]);
    });

    it('does not throw and falls back to undefined when enabled_tools contains malformed JSON', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-malformed',
        name: 'Malformed',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: '["Read"',
        instructions: null,
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      let restored: EmbeddedAgentDefinition | undefined;
      expect(() => {
        restored = toEmbeddedAgentDefinition(selectRow);
      }).not.toThrow();

      expect(restored?.enabledTools).toBeUndefined();
    });

    it('does not throw and falls back to undefined when instructions contains malformed JSON', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-malformed-instructions',
        name: 'Malformed',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: null,
        instructions: '["docs/note.md"',
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      let restored: EmbeddedAgentDefinition | undefined;
      expect(() => {
        restored = toEmbeddedAgentDefinition(selectRow);
      }).not.toThrow();

      expect(restored?.instructions).toBeUndefined();
    });

    it('does not throw and falls back to undefined when enabled_tools parses to a non-array value', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-non-array-tools',
        name: 'NonArray',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: '{}',
        instructions: null,
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      let restored: EmbeddedAgentDefinition | undefined;
      expect(() => {
        restored = toEmbeddedAgentDefinition(selectRow);
      }).not.toThrow();

      expect(restored?.enabledTools).toBeUndefined();
    });

    it('does not throw and falls back to undefined when instructions parses to a non-array value', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-non-array-instructions',
        name: 'NonArray',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: null,
        instructions: '"foo"',
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      let restored: EmbeddedAgentDefinition | undefined;
      expect(() => {
        restored = toEmbeddedAgentDefinition(selectRow);
      }).not.toThrow();

      expect(restored?.instructions).toBeUndefined();
    });

    it('reconstructs compaction from a non-null compaction_threshold column', () => {
      const selectRow: EmbeddedAgentRow = {
        id: 'def-compaction',
        name: 'WithCompaction',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        provider_supports_images: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: null,
        instructions: null,
        context_window_tokens: null,
        compaction_threshold: 0.6,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      const restored = toEmbeddedAgentDefinition(selectRow);

      expect(restored.compaction).toEqual({ threshold: 0.6 });
    });

    describe('provider_supports_images round-trip (Issue #1571)', () => {
      const baseRow: Omit<EmbeddedAgentRow, 'provider_supports_images'> = {
        id: 'def-images',
        name: 'ImagesCapable',
        description: null,
        engine: 'openai-api',
        provider_base_url: 'http://localhost:11434/v1',
        provider_model: 'llama3',
        provider_api_key_ref: null,
        system_prompt: null,
        max_tool_iterations: null,
        enabled_tools: null,
        instructions: null,
        context_window_tokens: null,
        compaction_threshold: null,
        created_by: 'user-uuid',
        is_built_in: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      it('round-trips provider_supports_images: 1 to supportsImages: true', () => {
        const selectRow: EmbeddedAgentRow = { ...baseRow, provider_supports_images: 1 };

        const restored = toEmbeddedAgentDefinition(selectRow);

        expect(restored.engine).toBe('openai-api');
        if (restored.engine === 'openai-api') {
          expect(restored.provider.supportsImages).toBe(true);
        }
      });

      it('round-trips provider_supports_images: 0 to supportsImages: undefined (never a literal false)', () => {
        const selectRow: EmbeddedAgentRow = { ...baseRow, provider_supports_images: 0 };

        const restored = toEmbeddedAgentDefinition(selectRow);

        expect(restored.engine).toBe('openai-api');
        if (restored.engine === 'openai-api') {
          expect(restored.provider.supportsImages).toBeUndefined();
        }
      });

      it('round-trips provider_supports_images: null to supportsImages: undefined', () => {
        const selectRow: EmbeddedAgentRow = { ...baseRow, provider_supports_images: null };

        const restored = toEmbeddedAgentDefinition(selectRow);

        expect(restored.engine).toBe('openai-api');
        if (restored.engine === 'openai-api') {
          expect(restored.provider.supportsImages).toBeUndefined();
        }
      });
    });

    describe('engine/provider round-trip and consistency guard (SDK Engine Phase 1)', () => {
      it('flattens a claude-sdk definition with a null provider_base_url column', () => {
        const sdkDefinition: EmbeddedAgentDefinition = {
          id: 'def-sdk-1',
          name: 'Claude',
          engine: 'claude-sdk',
          provider: { model: 'claude-sonnet-5' },
          isBuiltIn: true,
          createdBy: 'system',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };

        const row = toEmbeddedAgentRow(sdkDefinition);

        expect(row.engine).toBe('claude-sdk');
        expect(row.provider_base_url).toBeNull();
        expect(row.provider_model).toBe('claude-sonnet-5');
        expect(row.provider_api_key_ref).toBeNull();
        expect(row.provider_supports_images).toBeNull();
        expect(row.is_built_in).toBe(1);
      });

      it('writes provider_supports_images null for a claude-sdk row regardless of an (impossible) attempt to set it', () => {
        // claude-sdk's EmbeddedAgentDefinition arm has no supportsImages field
        // at all (it is not representable), so this asserts toEmbeddedAgentRow's
        // own null-for-claude-sdk convention, mirroring provider_base_url /
        // provider_api_key_ref above (Issue #1571).
        const sdkDefinition: EmbeddedAgentDefinition = {
          id: 'def-sdk-images',
          name: 'Claude',
          engine: 'claude-sdk',
          provider: { model: 'claude-sonnet-5' },
          isBuiltIn: true,
          createdBy: 'system',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };

        const row = toEmbeddedAgentRow(sdkDefinition);

        expect(row.provider_supports_images).toBeNull();
      });

      it('round-trips a claude-sdk definition through row and back', () => {
        const sdkDefinition: EmbeddedAgentDefinition = {
          id: 'def-sdk-2',
          name: 'Claude',
          engine: 'claude-sdk',
          provider: { model: 'claude-sonnet-5' },
          isBuiltIn: true,
          createdBy: 'system',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };

        const row = toEmbeddedAgentRow(sdkDefinition);
        const selectRow: EmbeddedAgentRow = {
          id: row.id,
          name: row.name,
          description: row.description ?? null,
          engine: row.engine,
          provider_base_url: row.provider_base_url ?? null,
          provider_model: row.provider_model,
          provider_api_key_ref: row.provider_api_key_ref ?? null,
          provider_supports_images: row.provider_supports_images ?? null,
          system_prompt: row.system_prompt ?? null,
          max_tool_iterations: row.max_tool_iterations ?? null,
          enabled_tools: row.enabled_tools ?? null,
          instructions: row.instructions ?? null,
          context_window_tokens: row.context_window_tokens ?? null,
          compaction_threshold: row.compaction_threshold ?? null,
          is_built_in: row.is_built_in,
          created_by: row.created_by,
          created_at: sdkDefinition.createdAt,
          updated_at: sdkDefinition.updatedAt,
        };

        const restored = toEmbeddedAgentDefinition(selectRow);

        expect(restored).toEqual(sdkDefinition);
      });

      it('throws DataIntegrityError for an openai-api row with a null provider_base_url', () => {
        const selectRow: EmbeddedAgentRow = {
          id: 'def-inconsistent-1',
          name: 'Inconsistent',
          description: null,
          engine: 'openai-api',
          provider_base_url: null,
          provider_model: 'llama3',
          provider_api_key_ref: null,
          provider_supports_images: null,
          system_prompt: null,
          max_tool_iterations: null,
          enabled_tools: null,
          instructions: null,
          context_window_tokens: null,
          compaction_threshold: null,
          created_by: 'user-uuid',
          is_built_in: 0,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        };

        expect(() => toEmbeddedAgentDefinition(selectRow)).toThrow(DataIntegrityError);
        expect(() => toEmbeddedAgentDefinition(selectRow)).toThrow(/provider_base_url/);
      });

      it('throws DataIntegrityError for a claude-sdk row with a non-null provider_base_url', () => {
        const selectRow: EmbeddedAgentRow = {
          id: 'def-inconsistent-2',
          name: 'Inconsistent',
          description: null,
          engine: 'claude-sdk',
          provider_base_url: 'http://localhost:11434/v1',
          provider_model: 'claude-sonnet-5',
          provider_api_key_ref: null,
          provider_supports_images: null,
          system_prompt: null,
          max_tool_iterations: null,
          enabled_tools: null,
          instructions: null,
          context_window_tokens: null,
          compaction_threshold: null,
          created_by: 'system',
          is_built_in: 1,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        };

        expect(() => toEmbeddedAgentDefinition(selectRow)).toThrow(DataIntegrityError);
        expect(() => toEmbeddedAgentDefinition(selectRow)).toThrow(/provider_base_url/);
      });
    });
  });

  describe('toBookmark - origin validation', () => {
    function buildBookmarkRow(
      overrides: Partial<Omit<BookmarkRow, 'origin'>> & { origin?: string } = {}
    ): BookmarkRow {
      return {
        id: 'bookmark-1',
        user_id: 'user-1',
        source_session_id: null,
        url: 'https://example.com',
        title: null,
        created_at: '2026-08-20T00:00:00.000Z',
        origin: 'user',
        ...overrides,
      } as BookmarkRow;
    }

    it("round-trips origin: 'user'", () => {
      const bookmark = toBookmark(buildBookmarkRow({ origin: 'user' }));
      expect(bookmark.origin).toBe('user');
    });

    it("round-trips origin: 'agent'", () => {
      const bookmark = toBookmark(buildBookmarkRow({ origin: 'agent' }));
      expect(bookmark.origin).toBe('agent');
    });

    it('throws DataIntegrityError for an unrecognized origin value', () => {
      const row = buildBookmarkRow({ origin: 'mystery' });
      expect(() => toBookmark(row)).toThrow(DataIntegrityError);
      expect(() => toBookmark(row)).toThrow(/origin \(unexpected value: mystery\)/);
    });
  });

  describe('toArtifact / toArtifactRecord', () => {
    const row: ArtifactRow = {
      id: 'artifact-1',
      user_id: 'user-1',
      title: 'Doc',
      created_at: '2026-01-01T00:00:00.000Z',
      size_bytes: 10,
      updated_at: null,
      source_session_id: 'session-1',
    };

    it('maps a never-updated row to updatedAt: null', () => {
      expect(toArtifact(row)).toEqual({
        id: 'artifact-1',
        title: 'Doc',
        createdAt: '2026-01-01T00:00:00.000Z',
        sizeBytes: 10,
        updatedAt: null,
      });
    });

    it('maps updated_at to updatedAt, and keeps userId / sourceSessionId on the record only', () => {
      const record = toArtifactRecord({ ...row, updated_at: '2026-02-02T00:00:00.000Z' });

      expect(record.updatedAt).toBe('2026-02-02T00:00:00.000Z');
      expect(record.userId).toBe('user-1');
      expect(record.sourceSessionId).toBe('session-1');
      expect('userId' in toArtifact(row)).toBe(false);
    });
  });
});


describe('toTodo', () => {
  function buildTodoRow(overrides: Partial<TodoRowWithCommentCount> = {}): TodoRowWithCommentCount {
    return {
      id: 'todo-1',
      kind: 'action',
      scope: 'session',
      title: 'Do it',
      body: 'details',
      session_id: 'session-1',
      created_worker_id: null,
      created_user_id: 'user-1',
      assignee_user_id: null,
      status: 'open',
      resolution_text: null,
      resolved_by_user_id: null,
      resolved_at: null,
      created_at: '2026-10-15T00:00:00.000Z',
      updated_at: '2026-10-15T00:00:00.000Z',
      resolved_by_worker_id: null,
      comment_count: 0,
      ...overrides,
    };
  }

  it('maps a human-created row to camelCase with createdBy {userId}', () => {
    expect(toTodo(buildTodoRow())).toEqual({
      id: 'todo-1',
      kind: 'action',
      scope: 'session',
      title: 'Do it',
      body: 'details',
      sessionId: 'session-1',
      createdBy: { userId: 'user-1' },
      assigneeUserId: null,
      status: 'open',
      resolutionText: null,
      resolvedByUserId: null,
      resolvedByWorkerId: null,
      resolvedAt: null,
      commentCount: 0,
      createdAt: '2026-10-15T00:00:00.000Z',
      updatedAt: '2026-10-15T00:00:00.000Z',
    });
  });

  it('carries the derived comment_count through as commentCount', () => {
    expect(toTodo(buildTodoRow({ comment_count: 4 })).commentCount).toBe(4);
  });

  it('maps an agent-created row to createdBy {workerId}', () => {
    const todo = toTodo(buildTodoRow({ created_worker_id: 'worker-1', created_user_id: null }));
    expect(todo.createdBy).toEqual({ workerId: 'worker-1' });
  });

  it('keeps a null sessionId for a global item without provenance', () => {
    expect(toTodo(buildTodoRow({ scope: 'global', session_id: null })).sessionId).toBeNull();
  });

  it.each([
    ['kind', { kind: 'reminder' }],
    ['scope', { scope: 'team' }],
    ['status', { status: 'expired' }],
  ])('throws DataIntegrityError for an unrecognized %s', (_name, override) => {
    expect(() => toTodo(buildTodoRow(override))).toThrow(DataIntegrityError);
  });

  it('throws DataIntegrityError when both or neither creator column is set', () => {
    expect(() => toTodo(buildTodoRow({ created_worker_id: 'w', created_user_id: 'u' }))).toThrow(DataIntegrityError);
    expect(() => toTodo(buildTodoRow({ created_worker_id: null, created_user_id: null }))).toThrow(DataIntegrityError);
  });
});

describe('toTodoActivity', () => {
  function buildActivityRow(overrides: Partial<TodoActivityRow> = {}): TodoActivityRow {
    return {
      id: 'a-1',
      todo_id: 'todo-1',
      kind: 'comment',
      actor_user_id: 'user-1',
      actor_worker_id: null,
      text: 'hello',
      from_session_id: null,
      to_session_id: null,
      statement: null,
      attributed_user_id: null,
      created_at: '2026-10-17T00:00:00.000Z',
      ...overrides,
    };
  }

  function buildMoveRow(overrides: Partial<TodoActivityRow> = {}): TodoActivityRow {
    return buildActivityRow({
      id: 'm-1',
      kind: 'moved',
      actor_user_id: null,
      actor_worker_id: 'worker-1',
      text: null,
      from_session_id: 'session-1',
      to_session_id: 'session-2',
      statement: 'take it',
      attributed_user_id: 'user-1',
      ...overrides,
    });
  }

  it('maps a comment row to the comment variant, with no move fields', () => {
    const activity = toTodoActivity(buildActivityRow());
    expect(activity).toEqual({
      id: 'a-1',
      todoId: 'todo-1',
      kind: 'comment',
      actor: { userId: 'user-1' },
      text: 'hello',
      createdAt: '2026-10-17T00:00:00.000Z',
    });
    expect('toSessionId' in activity).toBe(false);
  });

  it('maps a move row to the move variant, with no text field', () => {
    const activity = toTodoActivity(buildMoveRow());
    expect(activity).toEqual({
      id: 'm-1',
      todoId: 'todo-1',
      kind: 'moved',
      actor: { workerId: 'worker-1' },
      fromSessionId: 'session-1',
      toSessionId: 'session-2',
      statement: 'take it',
      attributedUserId: 'user-1',
      createdAt: '2026-10-17T00:00:00.000Z',
    });
    expect('text' in activity).toBe(false);
  });

  it('passes a NULL from_session_id, statement and attribution through as null', () => {
    expect(
      toTodoActivity(buildMoveRow({ from_session_id: null, statement: null, attributed_user_id: null })),
    ).toMatchObject({ fromSessionId: null, statement: null, attributedUserId: null });
  });

  it('throws DataIntegrityError for a comment row whose text is NULL and a move row whose to_session_id is NULL', () => {
    expect(() => toTodoActivity(buildActivityRow({ text: null }))).toThrow(DataIntegrityError);
    expect(() => toTodoActivity(buildMoveRow({ to_session_id: null }))).toThrow(DataIntegrityError);
  });

  it('throws DataIntegrityError when both or neither actor column is set', () => {
    expect(() => toTodoActivity(buildActivityRow({ actor_worker_id: 'w' }))).toThrow(DataIntegrityError);
    expect(() => toTodoActivity(buildActivityRow({ actor_user_id: null }))).toThrow(DataIntegrityError);
  });

  it('throws for an unknown kind (the exhaustive default)', () => {
    expect(() => toTodoActivity(Object.assign(buildActivityRow(), { kind: 'reply' }))).toThrow(/Unexpected value/);
  });
});
