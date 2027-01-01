import { describe, it, expect } from 'bun:test';
import * as v from 'valibot';
import {
  AppServerMessageSchema,
  AgentWorkerSchema,
  TerminalWorkerSchema,
  GitDiffWorkerSchema,
  FileViewerWorkerSchema,
  EmbeddedAgentWorkerSchema,
  WorkerSchema,
  SessionSchema,
  WorkerActivityInfoSchema,
  RepositorySchema,
  WorktreeSchema,
  type AppServerMessage,
} from '../app-server-message';
import type {
  Session,
  WorktreeSession,
  QuickSession,
  SessionBase,
  Worker,
  WorkerBase,
  AgentWorker,
  TerminalWorker,
  GitDiffWorker,
  FileViewerWorker,
  EmbeddedAgentWorker,
  WorkerActivityInfo,
  Repository,
} from '../app-server-message';
import type { WorkerMessage } from '../message';

// Key-set pins. The entity types are derived from their schemas, so the
// schema is the only place a field is edited; each pin compares a member's
// `keyof` with an explicit literal union, so a field added to (or removed
// from) a schema alone is a `tsc` failure (TS2344) naming the difference,
// rather than a silent change to every consumer. `Assert<Equals<...>>` is
// the form that fails under drift; a `declare const x: never` form would
// type-check under it.
//
// Measured reach (`tsc` diagnostics, control clean first): adding a field to
// `SessionBaseSchema` fails `_SessionBaseKeys`, `_WorktreeSessionKeys` and
// `_QuickSessionKeys` (each flags the unexpected key); renaming
// `GitDiffWorkerSchema`'s `baseCommit` fails `_GitDiffWorkerKeys` (plus the
// TS2561 at the one consumer that read the old name); changing
// `QuickSessionSchema`'s `type` literal fails `_SessionNarrowsOnType`.
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type WorkerBaseKeys = 'id' | 'name' | 'createdAt';
export type _WorkerBaseKeys = Assert<Equals<keyof WorkerBase, WorkerBaseKeys>>;
export type _AgentWorkerKeys = Assert<
  Equals<keyof AgentWorker, WorkerBaseKeys | 'type' | 'agentId' | 'activated' | 'model' | 'reasoningEffort'>
>;
export type _TerminalWorkerKeys = Assert<Equals<keyof TerminalWorker, WorkerBaseKeys | 'type' | 'activated'>>;
export type _GitDiffWorkerKeys = Assert<Equals<keyof GitDiffWorker, WorkerBaseKeys | 'type' | 'baseCommit'>>;
export type _FileViewerWorkerKeys = Assert<Equals<keyof FileViewerWorker, WorkerBaseKeys | 'type'>>;
export type _EmbeddedAgentWorkerKeys = Assert<
  Equals<
    keyof EmbeddedAgentWorker,
    | WorkerBaseKeys
    | 'type'
    | 'embeddedAgentId'
    | 'activated'
    | 'autoCompaction'
    | 'contextWindowTokens'
    | 'model'
    | 'reasoningEffort'
    | 'hasParameterOverride'
    | 'mcpServers'
  >
>;
type SessionBaseKeys =
  | 'id'
  | 'locationPath'
  | 'status'
  | 'activationState'
  | 'createdAt'
  | 'workers'
  | 'initialPrompt'
  | 'initialPromptDelivered'
  | 'title'
  | 'pausedAt'
  | 'parentSessionId'
  | 'parentWorkerId'
  | 'createdBy'
  | 'createdByUsername'
  | 'initiatedBy'
  | 'isShared'
  | 'recoveryState'
  | 'prepareForConversion'
  | 'managedByConfig';
export type _SessionBaseKeys = Assert<Equals<keyof SessionBase, SessionBaseKeys>>;
export type _WorktreeSessionKeys = Assert<
  Equals<keyof WorktreeSession, SessionBaseKeys | 'type' | 'repositoryId' | 'repositoryName' | 'worktreeId' | 'isMainWorktree'>
>;
export type _QuickSessionKeys = Assert<Equals<keyof QuickSession, SessionBaseKeys | 'type'>>;
export type _WorkerActivityInfoKeys = Assert<Equals<keyof WorkerActivityInfo, 'sessionId' | 'workerId' | 'activityState'>>;
export type _RepositoryKeys = Assert<
  Equals<
    keyof Repository,
    | 'id'
    | 'name'
    | 'path'
    | 'createdAt'
    | 'remoteUrl'
    | 'setupCommand'
    | 'cleanupCommand'
    | 'pauseCommand'
    | 'resumeCommand'
    | 'envVars'
    | 'description'
    | 'defaultAgentId'
    | 'orchestratorSessionIds'
    | 'issueTriggerLabels'
    | 'sharedAccountUsername'
    | 'clonedSourceRepoPath'
  >
>;

// The unions derive as discriminated unions: narrowing on `type` selects the
// member that carries the variant-only fields.
export type _WorkerNarrowsOnType = Assert<
  Equals<Extract<Worker, { type: 'embedded-agent' }>, EmbeddedAgentWorker>
>;
export type _SessionNarrowsOnType = Assert<Equals<Extract<Session, { type: 'worktree' }>, WorktreeSession>>;
// The `worker-message` frame carries the one and only `WorkerMessage` (the message schema is the
// single writer; the frame schema imports it rather than keeping a private copy).
// Measured reach: (`tsc` diagnostics, control clean first): replacing the frame's
// `message: WorkerMessageSchema` with an object that extends it by one field (a stand-in for a second
// writer) fails this pin (TS2344, and only it); adding a field to `WorkerMessageSchema` itself does NOT
// fail it, because the frame and the type both follow the schema, which is the point of the pin.
export type _WorkerMessageEventCarriesWorkerMessage = Assert<
  Equals<Extract<AppServerMessage, { type: 'worker-message' }>['message'], WorkerMessage>
>;
export type _WorktreeFieldOnlyOnWorktreeMember = Assert<
  Equals<'repositoryId' extends keyof Extract<Session, { type: 'quick' }> ? true : false, false>
>;

// Helper to assert valid parse
function expectValid(data: unknown) {
  const result = v.safeParse(AppServerMessageSchema, data);
  if (!result.success) {
    throw new Error(`Expected valid but got: ${JSON.stringify(result.issues.map(i => i.message))}`);
  }
  return result.output;
}

// Helper to assert invalid parse
function expectInvalid(data: unknown) {
  const result = v.safeParse(AppServerMessageSchema, data);
  expect(result.success).toBe(false);
}

// Reusable test data
const worktreeSession = {
  type: 'worktree' as const,
  id: 'session-1',
  locationPath: '/path/to/worktree',
  status: 'active' as const,
  activationState: 'running' as const,
  createdAt: '2026-01-01T00:00:00Z',
  workers: [],
  repositoryId: 'repo-1',
  repositoryName: 'my-repo',
  worktreeId: 'feature-branch',
  isMainWorktree: false,
  isShared: false,
  prepareForConversion: null,
  recoveryState: 'healthy' as const,
};

const quickSession = {
  type: 'quick' as const,
  id: 'session-2',
  locationPath: '/tmp/quick',
  status: 'active' as const,
  activationState: 'running' as const,
  createdAt: '2026-01-01T00:00:00Z',
  workers: [],
  isShared: false,
  prepareForConversion: null,
  recoveryState: 'healthy' as const,
};

const agentDefinition = {
  id: 'claude-code',
  name: 'Claude Code',
  isBuiltIn: true,
  createdAt: '2026-01-01T00:00:00Z',
  commandTemplate: 'claude {{prompt}}',
  capabilities: {
    supportsContinue: true,
    supportsHeadlessMode: true,
    supportsActivityDetection: true,
  },
};

const repository = {
  id: 'repo-1',
  name: 'my-repo',
  path: '/path/to/repo',
  createdAt: '2026-01-01T00:00:00Z',
  // Issue #1716: required (not optional) on the wire -- the set of
  // sessions designated as this repository's Orchestrators.
  orchestratorSessionIds: [],
  // Issue #905: required (not optional) on the wire so every broadcast
  // carries a defined value; server derives via getSourceReposDir().
  clonedSourceRepoPath: null,
};

describe('AppServerMessageSchema', () => {
  describe('discriminated union resolution', () => {
    it('should resolve by type field', () => {
      const output = expectValid({ type: 'review-queue-updated' });
      expect(output.type).toBe('review-queue-updated');
    });

    it('should reject unknown type', () => {
      expectInvalid({ type: 'unknown-type' });
    });

    it('should reject missing type', () => {
      expectInvalid({ sessionId: 'test' });
    });

    it('should reject non-object', () => {
      expectInvalid('string');
      expectInvalid(42);
      expectInvalid(null);
    });
  });

  describe('sessions-sync', () => {
    it('should accept valid payload', () => {
      const output = expectValid({
        type: 'sessions-sync',
        sessions: [worktreeSession, quickSession],
        activityStates: [
          { sessionId: 'session-1', workerId: 'worker-1', activityState: 'active' },
        ],
      });
      expect(output.type).toBe('sessions-sync');
      if (output.type === 'sessions-sync') {
        expect(output.sessions).toHaveLength(2);
        expect(output.activityStates).toHaveLength(1);
      }
    });

    it('should accept empty arrays', () => {
      const output = expectValid({
        type: 'sessions-sync',
        sessions: [],
        activityStates: [],
      });
      if (output.type === 'sessions-sync') {
        expect(output.sessions).toHaveLength(0);
      }
    });

    it('should reject missing sessions', () => {
      expectInvalid({ type: 'sessions-sync', activityStates: [] });
    });
  });

  describe('session-created / session-updated', () => {
    it('should accept worktree session', () => {
      const output = expectValid({ type: 'session-created', session: worktreeSession });
      expect(output.type).toBe('session-created');
    });

    it('should accept quick session', () => {
      const output = expectValid({ type: 'session-updated', session: quickSession });
      expect(output.type).toBe('session-updated');
    });

    it('should accept session with optional fields', () => {
      expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          title: 'My Session',
          initialPrompt: 'Do something',
          pausedAt: '2026-01-01T01:00:00Z',
          parentSessionId: 'parent-1',
          parentWorkerId: 'parent-w-1',
          createdBy: 'user-uuid',
        },
      });
    });

    it('should accept session with initiatedBy set', () => {
      const output = expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          createdBy: 'shared-account-uuid',
          initiatedBy: 'caller-uuid',
        },
      });
      if (output.type === 'session-created' && 'initiatedBy' in output.session) {
        expect(output.session.initiatedBy).toBe('caller-uuid');
      }
    });

    it('should accept session without initiatedBy (optional)', () => {
      expectValid({
        type: 'session-created',
        session: { ...worktreeSession },
      });
    });

    it('should reject session with non-string initiatedBy', () => {
      expectInvalid({
        type: 'session-created',
        session: { ...worktreeSession, initiatedBy: 123 },
      });
    });

    it('should accept session with isShared: true', () => {
      const output = expectValid({
        type: 'session-created',
        session: { ...worktreeSession, isShared: true },
      });
      if (output.type === 'session-created') {
        expect(output.session.isShared).toBe(true);
      }
    });

    it('should accept session with isShared: false', () => {
      const output = expectValid({
        type: 'session-updated',
        session: { ...quickSession, isShared: false },
      });
      if (output.type === 'session-updated') {
        expect(output.session.isShared).toBe(false);
      }
    });

    it('should reject session with non-boolean isShared', () => {
      expectInvalid({
        type: 'session-created',
        session: { ...worktreeSession, isShared: 'true' },
      });
    });

    it('should reject session missing isShared (now required)', () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { isShared: _omit, ...sessionWithoutIsShared } = worktreeSession;
      expectInvalid({
        type: 'session-created',
        session: sessionWithoutIsShared,
      });
    });

    // Issue #914: createdByUsername derived field must pass through safeParse
    // so the client receives the server-resolved OS username for sidebar
    // display in multi-user mode. Prior to this schema entry the field was
    // silently stripped, leaving the label hidden even when the server emitted
    // it.
    it('should accept session with createdByUsername set to a string', () => {
      const output = expectValid({
        type: 'session-created',
        session: { ...worktreeSession, createdBy: 'user-uuid', createdByUsername: 'ms2sato' },
      });
      if (output.type === 'session-created' && 'createdByUsername' in output.session) {
        expect(output.session.createdByUsername).toBe('ms2sato');
      } else {
        throw new Error('createdByUsername was stripped by the schema');
      }
    });

    it('should accept session with createdByUsername set to null (deleted user / legacy)', () => {
      const output = expectValid({
        type: 'session-updated',
        session: { ...quickSession, createdByUsername: null },
      });
      if (output.type === 'session-updated' && 'createdByUsername' in output.session) {
        expect(output.session.createdByUsername).toBeNull();
      } else {
        throw new Error('createdByUsername was stripped by the schema');
      }
    });

    it('should reject session with non-string non-null createdByUsername', () => {
      expectInvalid({
        type: 'session-created',
        session: { ...worktreeSession, createdByUsername: 123 },
      });
    });

    it('should reject session with managedByConfig set to false', () => {
      expectValid({ type: 'session-created', session: { ...worktreeSession, managedByConfig: true } });
      expectInvalid({
        type: 'session-created',
        session: { ...worktreeSession, managedByConfig: false },
      });
    });

    it('should accept session with initialPromptDelivered set to true', () => {
      const output = expectValid({
        type: 'session-created',
        session: { ...worktreeSession, initialPrompt: 'Do something', initialPromptDelivered: true },
      });
      if (output.type === 'session-created' && 'initialPromptDelivered' in output.session) {
        expect(output.session.initialPromptDelivered).toBe(true);
      } else {
        throw new Error('initialPromptDelivered was stripped by the schema');
      }
    });

    it('should accept session without initialPromptDelivered (optional)', () => {
      const output = expectValid({
        type: 'session-updated',
        session: { ...quickSession },
      });
      if (output.type !== 'session-updated') {
        throw new Error('Expected session-updated message');
      }
      expect(output.session.initialPromptDelivered).toBeUndefined();
    });

    it('should reject session with non-boolean initialPromptDelivered', () => {
      expectInvalid({
        type: 'session-created',
        session: { ...worktreeSession, initialPromptDelivered: 'yes' },
      });
    });

    it('should reject missing session', () => {
      expectInvalid({ type: 'session-created' });
    });
  });

  describe('session-deleted', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'session-deleted', sessionId: 'session-1' });
      expect(output.type).toBe('session-deleted');
    });

    it('should reject missing sessionId', () => {
      expectInvalid({ type: 'session-deleted' });
    });
  });

  describe('session-paused', () => {
    it('should accept payload with full session', () => {
      const output = expectValid({
        type: 'session-paused',
        session: { ...worktreeSession, activationState: 'hibernated', pausedAt: '2026-01-01T01:00:00Z' },
      });
      expect(output.type).toBe('session-paused');
    });

    it('should reject old-style payload with sessionId/pausedAt', () => {
      expectInvalid({ type: 'session-paused', sessionId: 'session-1', pausedAt: '2026-01-01T01:00:00Z' });
    });

    it('should reject session with activationState: running', () => {
      expectInvalid({
        type: 'session-paused',
        session: { ...worktreeSession, activationState: 'running' },
      });
    });

    it('should reject session without pausedAt', () => {
      expectInvalid({
        type: 'session-paused',
        session: { ...worktreeSession, activationState: 'hibernated' },
      });
    });
  });

  describe('session-resumed', () => {
    it('should accept payload with session and activityStates', () => {
      const output = expectValid({
        type: 'session-resumed',
        session: { ...worktreeSession, activationState: 'running' },
        activityStates: [
          { sessionId: 'session-1', workerId: 'worker-1', activityState: 'idle' },
        ],
      });
      expect(output.type).toBe('session-resumed');
    });

    it('should reject missing activityStates', () => {
      expectInvalid({ type: 'session-resumed', session: { ...worktreeSession, activationState: 'running' } });
    });

    it('should reject session with activationState: hibernated', () => {
      expectInvalid({
        type: 'session-resumed',
        session: { ...worktreeSession, activationState: 'hibernated' },
        activityStates: [],
      });
    });
  });

  describe('worker-activity', () => {
    it('should accept valid payload', () => {
      const output = expectValid({
        type: 'worker-activity',
        sessionId: 'session-1',
        workerId: 'worker-1',
        activityState: 'asking',
      });
      expect(output.type).toBe('worker-activity');
    });

    it('should reject invalid activityState', () => {
      expectInvalid({
        type: 'worker-activity',
        sessionId: 'session-1',
        workerId: 'worker-1',
        activityState: 'invalid',
      });
    });
  });

  describe('worker-activated', () => {
    it('should accept valid payload', () => {
      expectValid({ type: 'worker-activated', sessionId: 's1', workerId: 'w1' });
    });
  });

  describe('agent messages', () => {
    it('should accept agents-sync', () => {
      const output = expectValid({ type: 'agents-sync', agents: [agentDefinition] });
      expect(output.type).toBe('agents-sync');
    });

    it('should accept agent-created', () => {
      expectValid({ type: 'agent-created', agent: agentDefinition });
    });

    it('should accept agent-updated', () => {
      expectValid({ type: 'agent-updated', agent: agentDefinition });
    });

    it('should accept agent-deleted', () => {
      expectValid({ type: 'agent-deleted', agentId: 'agent-1' });
    });
  });

  describe('repository messages', () => {
    it('should accept repositories-sync', () => {
      expectValid({ type: 'repositories-sync', repositories: [repository] });
    });

    it('should accept repository-created', () => {
      expectValid({ type: 'repository-created', repository });
    });

    it('should accept repository-updated', () => {
      expectValid({ type: 'repository-updated', repository });
    });

    it('should accept repository-deleted', () => {
      expectValid({ type: 'repository-deleted', repositoryId: 'repo-1' });
    });

    it('should accept repository with optional fields', () => {
      expectValid({
        type: 'repository-created',
        repository: {
          ...repository,
          remoteUrl: 'https://github.com/org/repo',
          setupCommand: 'bun install',
          cleanupCommand: null,
          envVars: 'FOO=bar',
          description: 'A repo',
          defaultAgentId: 'claude-code',
          orchestratorSessionIds: ['session-1', 'session-2'],
          issueTriggerLabels: 'bug, needs-triage',
          sharedAccountUsername: 'shared-bot',
        },
      });
    });

    it('should accept repository omitting sharedAccountUsername entirely (still optional)', () => {
      expectValid({ type: 'repository-created', repository });
    });

    it('should accept repository with sharedAccountUsername set to null (unbound)', () => {
      expectValid({
        type: 'repository-created',
        repository: { ...repository, sharedAccountUsername: null },
      });
    });

    it('should accept repository omitting issueTriggerLabels entirely (still optional)', () => {
      // Boundary case: issueTriggerLabels stays optional, so a repository
      // object that never mentions it must still parse successfully.
      // orchestratorSessionIds is required (Issue #1716) and is present on
      // the shared `repository` fixture as `[]`.
      expectValid({ type: 'repository-created', repository });
    });

    it('should reject a repository missing orchestratorSessionIds entirely (Issue #1716: required, not optional)', () => {
      const { orchestratorSessionIds: _omit, ...withoutDesignation } = repository;
      expectInvalid({ type: 'repository-created', repository: withoutDesignation });
    });

    it('should accept repository with clonedSourceRepoPath set to a string', () => {
      expectValid({
        type: 'repository-created',
        repository: {
          ...repository,
          clonedSourceRepoPath: '/var/lib/agent-console/source-repos/org/repo',
        },
      });
    });

    it('should accept repository with clonedSourceRepoPath set to null', () => {
      expectValid({
        type: 'repository-created',
        repository: { ...repository, clonedSourceRepoPath: null },
      });
    });
  });

  describe('worktree lifecycle messages', () => {
    it('should accept worktree-creation-completed', () => {
      expectValid({
        type: 'worktree-creation-completed',
        taskId: 'task-1',
        worktree: { path: '/wt', branch: 'feat', isMain: false, repositoryId: 'repo-1' },
        session: worktreeSession,
      });
    });

    it('should accept worktree-creation-completed with null session', () => {
      expectValid({
        type: 'worktree-creation-completed',
        taskId: 'task-1',
        worktree: { path: '/wt', branch: 'feat', isMain: false, repositoryId: 'repo-1' },
        session: null,
      });
    });

    it('should accept worktree-creation-failed', () => {
      expectValid({
        type: 'worktree-creation-failed',
        taskId: 'task-1',
        error: 'Branch already exists',
      });
    });

    it('should accept worktree-deletion-completed', () => {
      expectValid({
        type: 'worktree-deletion-completed',
        taskId: 'task-1',
        sessionIds: ['session-1'],
      });
    });

    it('should accept worktree-deletion-failed', () => {
      expectValid({
        type: 'worktree-deletion-failed',
        taskId: 'task-1',
        sessionIds: ['session-1'],
        error: 'Uncommitted changes',
        gitStatus: 'M file.ts',
      });
    });

    it('should accept worktree-pull-completed', () => {
      expectValid({
        type: 'worktree-pull-completed',
        taskId: 'task-1',
        worktreePath: '/wt',
        branch: 'main',
        commitsPulled: 3,
      });
    });

    it('should accept worktree-pull-failed', () => {
      expectValid({
        type: 'worktree-pull-failed',
        taskId: 'task-1',
        worktreePath: '/wt',
        error: 'Merge conflict',
      });
    });
  });

  describe('worker-message', () => {
    it('should accept valid payload', () => {
      expectValid({
        type: 'worker-message',
        message: {
          id: 'msg-1',
          sessionId: 'session-1',
          fromWorkerId: 'w1',
          fromWorkerName: 'Agent 1',
          toWorkerId: 'w2',
          toWorkerName: 'Agent 2',
          content: 'Hello',
          timestamp: '2026-01-01T00:00:00Z',
        },
      });
    });
  });

  describe('inbound-event', () => {
    it('should accept valid payload', () => {
      expectValid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'pr:merged',
          source: 'github',
          summary: 'PR #42 was merged',
          metadata: { repositoryName: 'org/repo', branch: 'main' },
        },
      });
    });

    it('should reject invalid event type', () => {
      expectInvalid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'invalid:type',
          source: 'github',
          summary: 'test',
          metadata: {},
        },
      });
    });

    it('should accept issue:labeled as a valid event type', () => {
      expectValid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'issue:labeled',
          source: 'github',
          summary: 'Issue #42 was labeled "bug"',
          metadata: { repositoryName: 'org/repo' },
        },
      });
    });

    it('should accept metadata.labels as a string array', () => {
      expectValid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'issue:labeled',
          source: 'github',
          summary: 'Issue #42 was labeled "bug"',
          metadata: { repositoryName: 'org/repo', labels: ['bug', 'orchestrator-trigger'] },
        },
      });
    });

    it('should accept the generic webhook event: external:message type, webhook source, routing and rendering metadata', () => {
      expectValid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'external:message',
          source: 'webhook',
          summary: 'A message arrived',
          metadata: {
            repositoryName: 'org/repo',
            targetRepositoryId: 'repo-1',
            deliveryId: 'inbound-webhook:ep-1:w-1',
            instructionExcerpt: 'Run the triage skill',
          },
        },
      });
    });

    describe('attachment counts', () => {
      const frame = (metadata: Record<string, unknown>) => ({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: { type: 'external:message', source: 'webhook', summary: 'A message arrived', metadata },
      });

      it('should accept attachmentsFetched and attachmentsSkipped as zero and as positive integers', () => {
        expectValid(frame({ attachmentsFetched: 0, attachmentsSkipped: 0 }));
        expectValid(frame({ attachmentsFetched: 2, attachmentsSkipped: 1 }));
        expectValid(frame({ attachmentsFetched: 10 }));
        expectValid(frame({ attachmentsSkipped: 3 }));
      });

      it('should keep both counts on the parsed output', () => {
        const output = expectValid(frame({ attachmentsFetched: 2, attachmentsSkipped: 1 }));
        if (output.type !== 'inbound-event') throw new Error('expected an inbound-event frame');
        expect(output.event.metadata).toMatchObject({ attachmentsFetched: 2, attachmentsSkipped: 1 });
      });

      it('should reject a negative, a fractional and a string count, on either key', () => {
        for (const key of ['attachmentsFetched', 'attachmentsSkipped']) {
          for (const bad of [-1, 1.5, '2', null]) {
            expectInvalid(frame({ [key]: bad }));
          }
        }
      });

      it('should reject an unknown extra key next to the counts', () => {
        expectInvalid(frame({ attachmentsFetched: 1, attachmentsSkipped: 0, attachmentsTotal: 1 }));
      });
    });

    it('should reject instructionText in metadata (the full instruction travels as a file)', () => {
      expectInvalid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: { type: 'external:message', source: 'webhook', summary: 's', metadata: { instructionText: 'Run the triage skill' } },
      });
    });

    it('should reject an unknown source and an unknown metadata key next to the new webhook members', () => {
      expectInvalid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: { type: 'external:message', source: 'slack', summary: 's', metadata: {} },
      });
      expectInvalid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: { type: 'external:message', source: 'webhook', summary: 's', metadata: { targetRepositoryID: 'repo-1' } },
      });
    });

    it('should accept metadata omitting labels entirely (optional field boundary)', () => {
      expectValid({
        type: 'inbound-event',
        sessionId: 'session-1',
        event: {
          type: 'ci:completed',
          source: 'github',
          summary: 'CI completed',
          metadata: { repositoryName: 'org/repo' },
        },
      });
    });
  });

  describe('worker-restarted', () => {
    it('should accept payload with activityState', () => {
      const output = expectValid({
        type: 'worker-restarted',
        sessionId: 'session-1',
        workerId: 'worker-1',
        activityState: 'unknown',
      });
      expect(output.type).toBe('worker-restarted');
    });

    it('should reject old-style payload without activityState', () => {
      expectInvalid({
        type: 'worker-restarted',
        sessionId: 'session-1',
        workerId: 'worker-1',
      });
    });
  });

  describe('memo-updated', () => {
    it('should accept valid payload', () => {
      expectValid({ type: 'memo-updated', sessionId: 'session-1', content: '# Notes' });
    });
  });

  describe('review-queue-updated', () => {
    it('should accept valid payload', () => {
      expectValid({ type: 'review-queue-updated' });
    });
  });

  // Realtime refresh triggers. Mutation-reach measured directly (not merely
  // reported): temporarily changed ArtifactCreatedSchema/BookmarkCreatedSchema
  // from v.strictObject to v.object and re-ran this file. Result printed by
  // bun:test: this file went from `78 pass` to `76 pass / 2 fail`; the 2
  // failures were exactly the two "content field" rejection tests below
  // (`artifact-created > should reject a payload carrying a content field
  // (R1 structural pin)` and its bookmark-created sibling), both printing
  // `Expected: false, Received: true` at the shared `expectInvalid` helper
  // (app-server-message.test.ts:17). Reverted; back to `78 pass / 0 fail`.
  describe('artifact-created', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'artifact-created', sessionId: 'session-1', artifactId: 'artifact-1' });
      expect(output.type).toBe('artifact-created');
    });

    it('should reject a payload carrying a content field (R1 structural pin)', () => {
      expectInvalid({ type: 'artifact-created', sessionId: 'session-1', artifactId: 'artifact-1', title: 'leaked content' });
    });
  });

  describe('artifact-updated', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'artifact-updated', sessionId: 'session-1', artifactId: 'artifact-1' });
      expect(output.type).toBe('artifact-updated');
    });

    it('should reject a payload carrying a content field (trigger-only, like artifact-created)', () => {
      expectInvalid({ type: 'artifact-updated', sessionId: 'session-1', artifactId: 'artifact-1', content: '<p>leaked</p>' });
    });

    it('should reject a payload missing the owning sessionId', () => {
      expectInvalid({ type: 'artifact-updated', artifactId: 'artifact-1' });
    });
  });

  describe('artifact-deleted', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'artifact-deleted', sessionId: 'session-1', artifactId: 'artifact-1' });
      expect(output.type).toBe('artifact-deleted');
    });
  });

  describe('bookmark-created', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'bookmark-created', sessionId: 'session-1', bookmarkId: 'bookmark-1' });
      expect(output.type).toBe('bookmark-created');
    });

    it('should reject a payload carrying a content field (R1 structural pin)', () => {
      expectInvalid({ type: 'bookmark-created', sessionId: 'session-1', bookmarkId: 'bookmark-1', url: 'https://leaked.example' });
    });
  });

  describe('bookmark-deleted', () => {
    it('should accept valid payload', () => {
      const output = expectValid({ type: 'bookmark-deleted', sessionId: 'session-1', bookmarkId: 'bookmark-1' });
      expect(output.type).toBe('bookmark-deleted');
    });
  });

  describe('todos-updated', () => {
    it('should accept a session id', () => {
      const output = expectValid({ type: 'todos-updated', sessionId: 'session-1' });
      expect(output.type).toBe('todos-updated');
    });

    it('should accept a null session id (an item with no session)', () => {
      expectValid({ type: 'todos-updated', sessionId: null });
    });

    it('should reject a missing sessionId', () => {
      expectInvalid({ type: 'todos-updated' });
    });

    it('should reject a payload carrying content (trigger-only structural pin)', () => {
      expectInvalid({ type: 'todos-updated', sessionId: 'session-1', todos: [] });
    });
  });

  describe('orchestrator-designation-changed', () => {
    it('should accept a payload for the added action', () => {
      const output = expectValid({
        type: 'orchestrator-designation-changed',
        repositoryId: 'repo-1',
        orchestratorSessionIds: ['session-1'],
        changedSessionId: 'session-1',
        action: 'added',
      });
      expect(output.type).toBe('orchestrator-designation-changed');
    });

    it('should accept a payload for the removed action, including an empty resulting set', () => {
      const output = expectValid({
        type: 'orchestrator-designation-changed',
        repositoryId: 'repo-1',
        orchestratorSessionIds: [],
        changedSessionId: 'session-1',
        action: 'removed',
      });
      expect(output.type).toBe('orchestrator-designation-changed');
    });

    it('should reject an unknown action value', () => {
      expectInvalid({
        type: 'orchestrator-designation-changed',
        repositoryId: 'repo-1',
        orchestratorSessionIds: ['session-1'],
        changedSessionId: 'session-1',
        action: 'set',
      });
    });

    it('should reject the old single-session payload shape (a bare sessionId field)', () => {
      expectInvalid({
        type: 'orchestrator-designation-changed',
        repositoryId: 'repo-1',
        sessionId: 'session-1',
      });
    });

    it('should reject a payload missing orchestratorSessionIds', () => {
      expectInvalid({
        type: 'orchestrator-designation-changed',
        repositoryId: 'repo-1',
        changedSessionId: 'session-1',
        action: 'added',
      });
    });
  });

  describe('schema-version', () => {
    it('should accept the schema-version frame', () => {
      const output = expectValid({ type: 'schema-version', version: 'cf7b17ac06edc357' });
      expect(output.type).toBe('schema-version');
      if (output.type === 'schema-version') {
        expect(output.version).toBe('cf7b17ac06edc357');
      }
    });

    it('should reject a schema-version frame missing version', () => {
      expectInvalid({ type: 'schema-version' });
    });
  });

  describe('strict-parse contract (unknown-key rejection)', () => {
    it('should reject an unknown key at the top level of a message', () => {
      const result = v.safeParse(AppServerMessageSchema, {
        type: 'review-queue-updated',
        unexpectedField: 'leaked',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(JSON.stringify(result.issues)).toContain('unexpectedField');
      }
    });

    it('should reject an unknown key nested inside a session in sessions-sync', () => {
      const result = v.safeParse(AppServerMessageSchema, {
        type: 'sessions-sync',
        sessions: [{ ...worktreeSession, unexpectedField: 'leaked' }],
        activityStates: [],
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(JSON.stringify(result.issues)).toContain('unexpectedField');
      }
    });
  });

  describe('embedded agent messages', () => {
    const embeddedAgentDefinition = {
      id: 'def-1',
      name: 'Ollama qwen3:32b',
      engine: 'openai-api',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      isBuiltIn: false,
      createdBy: 'user-uuid',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };

    it('should accept embedded-agent-created', () => {
      const output = expectValid({ type: 'embedded-agent-created', embeddedAgent: embeddedAgentDefinition });
      expect(output.type).toBe('embedded-agent-created');
    });

    it('should accept embedded-agent-updated', () => {
      expectValid({ type: 'embedded-agent-updated', embeddedAgent: embeddedAgentDefinition });
    });

    it('should accept embedded-agent-deleted', () => {
      const output = expectValid({ type: 'embedded-agent-deleted', embeddedAgentId: 'def-1' });
      expect(output.type).toBe('embedded-agent-deleted');
    });

    it('should reject embedded-agent-deleted missing embeddedAgentId', () => {
      expectInvalid({ type: 'embedded-agent-deleted' });
    });
  });

  describe('session with workers', () => {
    it('should validate session containing all worker types', () => {
      expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          workers: [
            { id: 'w1', type: 'agent', name: 'Agent', agentId: 'claude-code', createdAt: '2026-01-01T00:00:00Z', activated: true },
            { id: 'w2', type: 'terminal', name: 'Terminal', createdAt: '2026-01-01T00:00:00Z', activated: true },
            { id: 'w3', type: 'git-diff', name: 'Diff', createdAt: '2026-01-01T00:00:00Z', baseCommit: 'abc123' },
            { id: 'w5', type: 'file-viewer', name: 'Files', createdAt: '2026-01-01T00:00:00Z' },
            { id: 'w4', type: 'embedded-agent', name: 'Embedded', createdAt: '2026-01-01T00:00:00Z', embeddedAgentId: 'def-1', activated: false, autoCompaction: true, reasoningEffort: null, hasParameterOverride: false },
          ],
        },
      });
    });

    it('should retain embeddedAgentId and activated on an embedded-agent worker', () => {
      const output = expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          workers: [
            { id: 'w4', type: 'embedded-agent', name: 'Embedded', createdAt: '2026-01-01T00:00:00Z', embeddedAgentId: 'def-1', activated: true, autoCompaction: true, reasoningEffort: null, hasParameterOverride: false },
          ],
        },
      });
      if (output.type === 'session-created') {
        const worker = output.session.workers[0];
        expect(worker.type).toBe('embedded-agent');
        if (worker.type === 'embedded-agent') {
          expect(worker.embeddedAgentId).toBe('def-1');
          expect(worker.activated).toBe(true);
          // Compaction's per-worker toggle must survive the strictObject
          // parse -- valibot strips unknown fields silently, so a schema that
          // forgot this field would reach the client as `undefined` with no
          // error anywhere (Gap-Scan Q10).
          expect(worker.autoCompaction).toBe(true);
        }
      }
    });

    it('should retain contextWindowTokens on an embedded-agent worker when present, and allow it to be omitted (#1556)', () => {
      const withWindow = expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          workers: [
            { id: 'w4', type: 'embedded-agent', name: 'Embedded', createdAt: '2026-01-01T00:00:00Z', embeddedAgentId: 'def-1', activated: true, autoCompaction: true, reasoningEffort: null, hasParameterOverride: false, contextWindowTokens: 128_000 },
          ],
        },
      });
      if (withWindow.type === 'session-created') {
        const worker = withWindow.session.workers[0];
        expect(worker.type).toBe('embedded-agent');
        // Server-resolved gauge denominator (#1556) must survive the
        // strictObject parse just like autoCompaction above -- a schema
        // that forgot this field would silently strip it off the wire.
        if (worker.type === 'embedded-agent') expect(worker.contextWindowTokens).toBe(128_000);
      }

      const withoutWindow = expectValid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          workers: [
            { id: 'w4', type: 'embedded-agent', name: 'Embedded', createdAt: '2026-01-01T00:00:00Z', embeddedAgentId: 'def-1', activated: true, autoCompaction: true, reasoningEffort: null, hasParameterOverride: false },
          ],
        },
      });
      if (withoutWindow.type === 'session-created') {
        const worker = withoutWindow.session.workers[0];
        expect(worker.type).toBe('embedded-agent');
        if (worker.type === 'embedded-agent') expect(worker.contextWindowTokens).toBeUndefined();
      }
    });

    /**
     * agent-surface.md Phase 3's three new wire fields, and the OPTIONAL-vs-
     * REQUIRED asymmetry between them, which is the point of this block:
     * `model` may be absent (UNKNOWN -- unresolvable without a definition)
     * while `reasoningEffort` and `hasParameterOverride` may not (always
     * resolvable, so an absence would be a server bug rather than a state).
     * Under `strictObject` an absent required field REJECTS the whole
     * message, so this asymmetry is observable and is asserted in both
     * directions.
     */
    describe('mid-run parameter wire fields (agent-surface.md Phase 3)', () => {
      const embeddedWorker = (overrides: Record<string, unknown>) => ({
        type: 'session-created' as const,
        session: {
          ...worktreeSession,
          workers: [
            {
              id: 'w4',
              type: 'embedded-agent',
              name: 'Embedded',
              createdAt: '2026-01-01T00:00:00Z',
              embeddedAgentId: 'def-1',
              activated: true,
              autoCompaction: true,
              reasoningEffort: null,
              hasParameterOverride: false,
              ...overrides,
            },
          ],
        },
      });

      it('retains model / reasoningEffort / hasParameterOverride through the parse', () => {
        // Same Gap-Scan Q10 pin as autoCompaction above: a schema that
        // forgot any of these would strip it off the wire with no error on
        // either side.
        const output = expectValid(
          embeddedWorker({ model: 'gpt-5', reasoningEffort: 'high', hasParameterOverride: true }),
        );
        if (output.type === 'session-created') {
          const worker = output.session.workers[0];
          expect(worker.type).toBe('embedded-agent');
          if (worker.type === 'embedded-agent') {
            expect(worker.model).toBe('gpt-5');
            expect(worker.reasoningEffort).toBe('high');
            expect(worker.hasParameterOverride).toBe(true);
          }
        }
      });

      it('ACCEPTS a payload with no model at all -- absent means UNKNOWN', () => {
        const output = expectValid(embeddedWorker({}));
        if (output.type === 'session-created') {
          const worker = output.session.workers[0];
          if (worker.type === 'embedded-agent') expect(worker.model).toBeUndefined();
        }
      });

      it('REJECTS a payload missing reasoningEffort, and one missing hasParameterOverride', () => {
        // The asymmetry with `model` above is deliberate, not incidental:
        // these two are always resolvable server-side, so their absence is
        // a defect rather than a legitimate "unknown".
        const withoutEffort = embeddedWorker({});
        delete (withoutEffort.session.workers[0] as Record<string, unknown>).reasoningEffort;
        expectInvalid(withoutEffort);

        const withoutFlag = embeddedWorker({});
        delete (withoutFlag.session.workers[0] as Record<string, unknown>).hasParameterOverride;
        expectInvalid(withoutFlag);
      });

      it('accepts a null reasoningEffort (no effort override in effect)', () => {
        const output = expectValid(embeddedWorker({ reasoningEffort: null }));
        if (output.type === 'session-created') {
          const worker = output.session.workers[0];
          if (worker.type === 'embedded-agent') expect(worker.reasoningEffort).toBeNull();
        }
      });
    });

    describe('mcpServers (epic #1636 Phase 5 PR-2)', () => {
      const embeddedWorker = (overrides: Record<string, unknown>) => ({
        type: 'session-created' as const,
        session: {
          ...worktreeSession,
          workers: [
            {
              id: 'w4',
              type: 'embedded-agent',
              name: 'Embedded',
              createdAt: '2026-01-01T00:00:00Z',
              embeddedAgentId: 'def-1',
              activated: true,
              autoCompaction: true,
              reasoningEffort: null,
              hasParameterOverride: false,
              ...overrides,
            },
          ],
        },
      });

      it('is optional -- absent on an openai-api-style worker with no discovery reading yet', () => {
        const output = expectValid(embeddedWorker({}));
        if (output.type === 'session-created') {
          const worker = output.session.workers[0];
          if (worker.type === 'embedded-agent') expect(worker.mcpServers).toBeUndefined();
        }
      });

      it('round-trips a discovery reading, including the server-computed "denied" decision', () => {
        const output = expectValid(
          embeddedWorker({
            mcpServers: [
              { name: 'agent-console', scope: 'reserved', decision: 'allowed', status: 'connected' },
              { name: 'chrome-devtools', scope: 'project', hash: 'abc', decision: 'denied' },
            ],
          }),
        );
        if (output.type === 'session-created') {
          const worker = output.session.workers[0];
          if (worker.type === 'embedded-agent') {
            expect(worker.mcpServers).toEqual([
              { name: 'agent-console', scope: 'reserved', decision: 'allowed', status: 'connected' },
              { name: 'chrome-devtools', scope: 'project', hash: 'abc', decision: 'denied' },
            ]);
          }
        }
      });

      it('rejects an unknown field on a mcpServers entry (strictObject)', () => {
        expectInvalid(
          embeddedWorker({ mcpServers: [{ name: 'x', scope: 'project', leaked: 'x' }] }),
        );
      });
    });

    it('should reject an embedded-agent worker with an unknown key', () => {
      expectInvalid({
        type: 'session-created',
        session: {
          ...worktreeSession,
          workers: [
            { id: 'w4', type: 'embedded-agent', name: 'Embedded', createdAt: '2026-01-01T00:00:00Z', embeddedAgentId: 'def-1', activated: true, autoCompaction: true, reasoningEffort: null, hasParameterOverride: false, leaked: 'x' },
          ],
        },
      });
    });
  });
});

// -----------------------------------------------------------------------
// Type-level compile pin: `AppServerMessage` (moved here from
// `types/session.ts` to remove a types -> schemas import edge) is still
// genuinely inferred from `AppServerMessageSchema`, not accidentally widened
// to `any`/`unknown` by the relocation. Per `.claude/rules/workflow.md`'s
// "pins include type-level assertions" section, a pin built on `never` as
// the constraint is inert (`declare const x: never` type-checks even when
// the asserted condition is false, since `declare` introduces no assignment
// for `never` to reject). This uses `Assert<T extends true>` instead, which
// genuinely fails `tsc` when the condition is false -- same idiom as
// `packages/shared/src/types/__tests__/session.test.ts`'s `RestoreInfo` pin
// and `packages/shared/src/schemas/embedded-agent.ts`.
//
// MANUAL VERIFICATION (not committed): a first draft of
// `_SessionDeletedHasSessionId` checked `{ type: 'session-deleted';
// sessionId: string } extends AppServerMessage` (source-extends-union) --
// that direction turned out to be inert too: TypeScript's structural
// assignability allows EXTRA properties on the source (no excess-property
// check outside a fresh object literal), so appending a bogus
// `nonExistentField: string` to the source object did NOT fail `tsc`.
// Switching to the `keyof`-based direction below (matching this file's own
// `RestoreInfo` sibling pin) and requiring a field that does not exist on
// the narrowed member (`'nonExistentField' extends keyof
// SessionDeletedMessage`) DID fail `bun run typecheck` with `error TS2344:
// Type 'false' does not satisfy the constraint 'true'` -- confirming this
// direction actually rejects a wrong/widened inference. Reverting restored
// a clean `tsc --noEmit`.
// -----------------------------------------------------------------------
type Assert<T extends true> = T;

type SessionDeletedMessage = Extract<AppServerMessage, { type: 'session-deleted' }>;

// The narrowed discriminated-union member carries the field the schema
// declares, and no field the schema does not.
type _SessionDeletedHasSessionId = Assert<'sessionId' extends keyof SessionDeletedMessage ? true : false>;
type _SessionDeletedHasNoUnknownField = Assert<
  'nonExistentField' extends keyof SessionDeletedMessage ? false : true
>;

// `AppServerMessage` must not have widened to `any` or `unknown` -- both
// would make `Extract` above stop narrowing and every check vacuously pass
// regardless of what `AppServerMessageSchema` actually describes.
type _IsNotAny = Assert<0 extends 1 & AppServerMessage ? false : true>;
type _IsNotUnknown = Assert<unknown extends AppServerMessage ? false : true>;

// `export type` (rather than a `declare const` runtime reference) is what
// satisfies `noUnusedLocals` here -- `Assert<T extends true>` already fails
// `tsc` at the alias's OWN declaration site when T is false, so no runtime
// binding is needed to make the check fire.
export type {
  SessionDeletedMessage,
  _SessionDeletedHasSessionId,
  _SessionDeletedHasNoUnknownField,
  _IsNotAny,
  _IsNotUnknown,
};

describe('exported entity schemas (shared with the REST response schemas)', () => {
  it('SessionSchema accepts both session shapes and rejects an unknown type', () => {
    expect(v.safeParse(SessionSchema, worktreeSession).success).toBe(true);
    expect(v.safeParse(SessionSchema, quickSession).success).toBe(true);
    expect(v.safeParse(SessionSchema, { ...quickSession, type: 'other' }).success).toBe(false);
  });

  it('SessionSchema is strict: an unknown field is rejected, not stripped', () => {
    expect(v.safeParse(SessionSchema, { ...quickSession, extra: 1 }).success).toBe(false);
  });

  it('RepositorySchema parses the repository fixture and rejects an unknown field', () => {
    expect(v.safeParse(RepositorySchema, repository).success).toBe(true);
    expect(v.safeParse(RepositorySchema, { ...repository, extra: 1 }).success).toBe(false);
  });

  it('RepositorySchema accepts pauseCommand and resumeCommand as a string, null or absent', () => {
    expect(
      v.safeParse(RepositorySchema, { ...repository, pauseCommand: 'stop', resumeCommand: 'start' }).success,
    ).toBe(true);
    expect(
      v.safeParse(RepositorySchema, { ...repository, pauseCommand: null, resumeCommand: null }).success,
    ).toBe(true);
    expect(v.safeParse(RepositorySchema, repository).success).toBe(true);
    expect(v.safeParse(RepositorySchema, { ...repository, pauseCommand: 1 }).success).toBe(false);
    expect(v.safeParse(RepositorySchema, { ...repository, resumeCommand: 1 }).success).toBe(false);
  });

  it('WorktreeSchema accepts a worktree with and without an index and rejects an unknown field', () => {
    const worktree = { path: '/wt', branch: 'main', isMain: true, repositoryId: 'r1' };
    expect(v.safeParse(WorktreeSchema, worktree).success).toBe(true);
    expect(v.safeParse(WorktreeSchema, { ...worktree, index: 2 }).success).toBe(true);
    expect(v.safeParse(WorktreeSchema, { ...worktree, extra: 1 }).success).toBe(false);
    expect(v.safeParse(WorktreeSchema, { path: '/wt' }).success).toBe(false);
  });

  it('WorkerActivityInfoSchema requires all three fields and a known activity state', () => {
    const info = { sessionId: 's1', workerId: 'w1', activityState: 'idle' };
    expect(v.safeParse(WorkerActivityInfoSchema, info).success).toBe(true);
    expect(v.safeParse(WorkerActivityInfoSchema, { ...info, activityState: 'bogus' }).success).toBe(false);
    expect(v.safeParse(WorkerActivityInfoSchema, { sessionId: 's1', workerId: 'w1' }).success).toBe(false);
  });

  it.each([
    ['agent', AgentWorkerSchema, { agentId: 'claude-code', activated: true }],
    ['terminal', TerminalWorkerSchema, { activated: false }],
    ['git-diff', GitDiffWorkerSchema, { baseCommit: 'abc' }],
    ['file-viewer', FileViewerWorkerSchema, {}],
  ])('the %s worker-variant schema accepts its own shape and WorkerSchema (the union) accepts it too', (type, schema, extra) => {
    const worker = { id: 'w1', name: 'W', createdAt: '2026-01-01T00:00:00Z', type, ...extra };
    expect(v.safeParse(schema, worker).success).toBe(true);
    expect(v.safeParse(WorkerSchema, worker).success).toBe(true);
  });

  it('a variant schema rejects another variant\'s worker (no accidental widening)', () => {
    const terminal = { id: 'w1', name: 'W', createdAt: '2026-01-01T00:00:00Z', type: 'terminal', activated: true };
    expect(v.safeParse(AgentWorkerSchema, terminal).success).toBe(false);
    expect(v.safeParse(GitDiffWorkerSchema, terminal).success).toBe(false);
    expect(v.safeParse(FileViewerWorkerSchema, terminal).success).toBe(false);
  });

  it('a file-viewer worker rejects any type-specific field (the worker has none)', () => {
    const viewer = { id: 'w1', name: 'W', createdAt: '2026-01-01T00:00:00Z', type: 'file-viewer' };
    expect(v.safeParse(FileViewerWorkerSchema, viewer).success).toBe(true);
    expect(v.safeParse(FileViewerWorkerSchema, { ...viewer, activated: true }).success).toBe(false);
    expect(v.safeParse(FileViewerWorkerSchema, { ...viewer, baseCommit: 'abc' }).success).toBe(false);
    expect(v.safeParse(WorkerSchema, { ...viewer, selectedPath: 'a.ts' }).success).toBe(false);
  });

  it('EmbeddedAgentWorkerSchema is exported and rejects a worker of another type', () => {
    expect(v.safeParse(EmbeddedAgentWorkerSchema, { id: 'w1', name: 'W', createdAt: '2026-01-01T00:00:00Z', type: 'terminal', activated: true }).success).toBe(false);
  });

  it('the exported SessionSchema is the one AppServerMessageSchema embeds (session-created accepts the same fixture)', () => {
    expect(v.safeParse(AppServerMessageSchema, { type: 'session-created', session: quickSession }).success).toBe(true);
  });
});

describe('prepareForConversion on a session', () => {
  const base = {
    id: 's1',
    type: 'quick',
    locationPath: '/p',
    status: 'active',
    activationState: 'running',
    createdAt: '2026-01-01T00:00:00Z',
    workers: [],
    isShared: false,
    recoveryState: 'healthy',
  };
  const prepare = { startedAt: '2026-01-01T00:00:00Z', workerId: 'w1', wakeupCount: 0, runProcessCount: 1, ready: false };
  const accepts = (session: unknown) =>
    v.safeParse(AppServerMessageSchema, { type: 'session-updated', session }).success;

  it('accepts null and the full object', () => {
    expect(accepts({ ...base, prepareForConversion: null })).toBe(true);
    expect(accepts({ ...base, prepareForConversion: prepare })).toBe(true);
  });

  it('rejects a session without the field, a missing member and an unknown one', () => {
    expect(accepts(base)).toBe(false);
    const { ready: _ready, ...withoutReady } = prepare;
    expect(accepts({ ...base, prepareForConversion: withoutReady })).toBe(false);
    expect(accepts({ ...base, prepareForConversion: { ...prepare, sawActive: true } })).toBe(false);
  });
});
