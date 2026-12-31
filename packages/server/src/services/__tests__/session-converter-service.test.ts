import { describe, it, expect, beforeEach } from 'bun:test';
import type { Worker, EmbeddedAgentDefinition } from '@agent-console/shared';
import type { PersistedWorker } from '../../repositories/persisted-types.js';
import type { InternalWorker, InternalAgentWorker } from '../worker-types.js';
import { SessionConverterService, type SessionConverterDeps, type RepositoryDisplayLookup, type SharedAccountLookup } from '../session-converter-service.js';
import type { UsernameLookup } from '../username-lookup.js';
import {
  buildInternalAgentWorker,
  buildInternalTerminalWorker,
  buildInternalGitDiffWorker,
  buildInternalFileViewerWorker,
  buildInternalWorktreeSession,
  buildInternalQuickSession,
  buildPersistedWorktreeSession,
  buildPersistedQuickSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildPersistedGitDiffWorker,
  buildPersistedFileViewerWorker,
  buildPersistedEmbeddedAgentWorker,
} from '../../__tests__/utils/build-test-data.js';

function buildTestDefinition(contextWindowTokens?: number): EmbeddedAgentDefinition {
  return {
    id: 'def-1',
    name: 'Test Def',
    engine: 'openai-api',
    provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b', apiKeyRef: 'openai' },
    isBuiltIn: false,
    createdBy: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  };
}

// --- Test suite ---

describe('SessionConverterService', () => {
  let service: SessionConverterService;
  let baseDeps: SessionConverterDeps;
  let mockLookup: RepositoryDisplayLookup;
  let mockSharedLookup: SharedAccountLookup;
  let mockUsernameLookup: UsernameLookup;
  let toPublicWorkerResults: Map<string, Worker>;
  let toPersistedWorkerResults: Map<string, PersistedWorker>;

  beforeEach(() => {
    mockLookup = {
      getRepositoryDisplayInfo: (id: string) => {
        if (id === 'repo-1') return { name: 'my-repo', path: '/repos/my-repo' };
        return undefined;
      },
    };

    // Default lookup treats only the specific UUID 'shared-account-uuid' as a
    // shared account. Tests that need the inverse override the deps.
    mockSharedLookup = {
      isSharedUserId: (userId: string) => userId === 'shared-account-uuid',
    };

    // Default username lookup resolves 'user-1' / 'shared-account-uuid' to
    // canonical OS usernames. Anything else returns null (deleted / unknown).
    // Tests override the lookup when they need different behaviour.
    mockUsernameLookup = {
      getUsername: (userId: string) => {
        if (userId === 'user-1') return 'alice';
        if (userId === 'shared-account-uuid') return 'shared-account';
        return null;
      },
    };

    toPublicWorkerResults = new Map();
    toPersistedWorkerResults = new Map();

    const deps: SessionConverterDeps = {
      repositoryDisplayLookup: mockLookup,
      sharedAccountLookup: mockSharedLookup,
      usernameLookup: mockUsernameLookup,
      toPublicWorker: (w: InternalWorker): Worker => {
        const existing = toPublicWorkerResults.get(w.id);
        if (existing) return existing;
        if (w.type === 'agent') {
          return { id: w.id, type: 'agent', name: w.name, agentId: w.agentId, createdAt: w.createdAt, activated: w.pty !== null };
        } else if (w.type === 'terminal') {
          return { id: w.id, type: 'terminal', name: w.name, createdAt: w.createdAt, activated: w.pty !== null };
        } else if (w.type === 'git-diff') {
          return { id: w.id, type: 'git-diff', name: w.name, createdAt: w.createdAt, baseCommit: w.baseCommit };
        } else if (w.type === 'file-viewer') {
          return { id: w.id, type: 'file-viewer', name: w.name, createdAt: w.createdAt };
        } else {
          return { id: w.id, type: 'embedded-agent', name: w.name, createdAt: w.createdAt, embeddedAgentId: w.embeddedAgentId, activated: w.subprocess !== null, autoCompaction: w.autoCompaction, reasoningEffort: null, hasParameterOverride: false };
        }
      },
      toPersistedWorker: (w: InternalWorker): PersistedWorker => {
        const existing = toPersistedWorkerResults.get(w.id);
        if (existing) return existing;
        if (w.type === 'agent') {
          return {
            id: w.id,
            type: 'agent',
            name: w.name,
            agentId: w.agentId,
            createdAt: w.createdAt,
            pid: w.pty?.pid ?? null,
            deliverInitialPromptOnActivation: w.deliverInitialPromptOnActivation,
            model: w.model,
            reasoningEffort: w.reasoningEffort,
            sdkSessionId: w.sdkSessionId,
          };
        } else if (w.type === 'terminal') {
          return { id: w.id, type: 'terminal', name: w.name, createdAt: w.createdAt, pid: w.pty?.pid ?? null };
        } else if (w.type === 'git-diff') {
          return { id: w.id, type: 'git-diff', name: w.name, createdAt: w.createdAt, baseCommit: w.baseCommit };
        } else if (w.type === 'file-viewer') {
          return { id: w.id, type: 'file-viewer', name: w.name, createdAt: w.createdAt };
        } else {
          return {
            id: w.id,
            type: 'embedded-agent',
            name: w.name,
            createdAt: w.createdAt,
            embeddedAgentId: w.embeddedAgentId,
            pid: w.subprocess?.pid ?? null,
            deliverInitialPromptOnActivation: w.deliverInitialPromptOnActivation,
            sdkSessionId: w.sdkSessionId,
            autoCompaction: w.autoCompaction,
            model: w.model,
            reasoningEffort: w.reasoningEffort,
            contextWindowTokens: w.contextWindowTokens,
          };
        }
      },
      getServerPid: () => 12345,
    };

    baseDeps = deps;
    service = new SessionConverterService(deps);
  });

  // --- computeActivationState ---

  describe('computeActivationState', () => {
    it('returns running when at least one PTY worker has an active PTY', () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ pty: { pid: 100 } as InternalAgentWorker['pty'] }),
        buildInternalTerminalWorker({ pty: null }),
      ]);
      expect(service.computeActivationState(session)).toBe('running');
    });

    it('returns hibernated when all PTY workers have null PTY', () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ pty: null }),
        buildInternalTerminalWorker({ pty: null }),
      ]);
      expect(service.computeActivationState(session)).toBe('hibernated');
    });

    it('returns running when there are no PTY workers (only git-diff)', () => {
      const session = buildInternalWorktreeSession([buildInternalGitDiffWorker()]);
      expect(service.computeActivationState(session)).toBe('running');
    });

    it('returns running when the only worker is a file-viewer (it is not a PTY worker)', () => {
      const session = buildInternalWorktreeSession([buildInternalFileViewerWorker()]);
      expect(service.computeActivationState(session)).toBe('running');
    });

    it('returns hibernated when the PTY workers are dormant, regardless of a file-viewer worker beside them', () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ pty: null }),
        buildInternalFileViewerWorker(),
      ]);
      expect(service.computeActivationState(session)).toBe('hibernated');
    });

    it('returns running when there are no workers at all', () => {
      const session = buildInternalWorktreeSession([]);
      expect(service.computeActivationState(session)).toBe('running');
    });

    it('returns running when mix of PTY and non-PTY workers with at least one active PTY', () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ pty: { pid: 100 } as InternalAgentWorker['pty'] }),
        buildInternalGitDiffWorker(),
      ]);
      expect(service.computeActivationState(session)).toBe('running');
    });
  });

  // --- toPublicSession ---

  describe('toPublicSession', () => {
    it('converts a worktree session with correct fields', () => {
      const agent = buildInternalAgentWorker({ agentId: 'agent-def-1', pty: { pid: 100 } as InternalAgentWorker['pty'] });
      const session = buildInternalWorktreeSession([agent], {
        locationPath: '/repos/my-repo/wt-001',
        worktreeId: 'wt-1',
        initialPrompt: 'do something',
        title: 'My Session',
        parentSessionId: 'parent-1',
        parentWorkerId: 'parent-w-1',
        createdBy: 'user-1',
      });

      const result = service.toPublicSession(session);

      expect(result.type).toBe('worktree');
      expect(result.id).toBe('session-1');
      expect(result.locationPath).toBe('/repos/my-repo/wt-001');
      expect(result.status).toBe('active');
      expect(result.activationState).toBe('running');
      expect(result.initialPrompt).toBe('do something');
      expect(result.title).toBe('My Session');
      expect(result.parentSessionId).toBe('parent-1');
      expect(result.parentWorkerId).toBe('parent-w-1');
      expect(result.createdBy).toBe('user-1');
      expect(result.workers).toHaveLength(1);
      if (result.type === 'worktree') {
        expect(result.repositoryId).toBe('repo-1');
        expect(result.repositoryName).toBe('my-repo');
        expect(result.worktreeId).toBe('wt-1');
        expect(result.isMainWorktree).toBe(false);
      }
    });

    it('sets isMainWorktree to true when locationPath matches repository path', () => {
      const session = buildInternalWorktreeSession([], {
        locationPath: '/repos/my-repo', // matches the mock repository path
      });

      const result = service.toPublicSession(session);
      if (result.type === 'worktree') {
        expect(result.isMainWorktree).toBe(true);
      }
    });

    it('converts a quick session correctly', () => {
      const terminal = buildInternalTerminalWorker();
      const session = buildInternalQuickSession([terminal]);

      const result = service.toPublicSession(session);

      expect(result.type).toBe('quick');
      expect(result.id).toBe('session-2');
      expect(result.workers).toHaveLength(1);
    });

    it('sorts workers by createdAt', () => {
      const later = buildInternalAgentWorker({ id: 'w-later', createdAt: '2026-01-01T00:10:00Z' });
      const earlier = buildInternalTerminalWorker({ id: 'w-earlier', createdAt: '2026-01-01T00:01:00Z' });
      // Insert in reverse order
      const session = buildInternalQuickSession([later, earlier]);

      const result = service.toPublicSession(session);

      expect(result.workers[0].id).toBe('w-earlier');
      expect(result.workers[1].id).toBe('w-later');
    });

    it('preserves initialPromptDelivered when set true on the internal session', () => {
      const session = buildInternalQuickSession([], {
        initialPrompt: 'do something',
        initialPromptDelivered: true,
      });

      const result = service.toPublicSession(session);

      expect(result.initialPromptDelivered).toBe(true);
    });

    it('leaves initialPromptDelivered undefined when the internal session omits it', () => {
      const session = buildInternalQuickSession([], {
        initialPrompt: 'do something',
      });

      const result = service.toPublicSession(session);

      expect(result.initialPromptDelivered).toBeUndefined();
    });

    it('preserves initiatedBy when set on the internal session', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'shared-account-uuid',
        initiatedBy: 'caller-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.initiatedBy).toBe('caller-uuid');
      expect(result.createdBy).toBe('shared-account-uuid');
    });

    it('leaves initiatedBy undefined when the internal session omits it', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'user-42',
      });

      const result = service.toPublicSession(session);

      expect(result.initiatedBy).toBeUndefined();
    });

    it('sets isShared to true when createdBy resolves to a shared account', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'shared-account-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.isShared).toBe(true);
    });

    it('sets isShared to false when createdBy is a regular user', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'regular-user-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.isShared).toBe(false);
    });

    it('sets isShared to false (not undefined) when createdBy is undefined', () => {
      const session = buildInternalQuickSession([], {
        createdBy: undefined,
      });

      const result = service.toPublicSession(session);

      expect(result.isShared).toBe(false);
      // Boundary contract: the field is always a concrete boolean on the wire.
      expect(typeof result.isShared).toBe('boolean');
    });

    // Issue #914: createdByUsername derived field
    it('populates createdByUsername from the username lookup when createdBy resolves', () => {
      // The default lookup resolves 'user-1' -> 'alice'.
      const session = buildInternalQuickSession([], {
        createdBy: 'user-1',
      });

      const result = service.toPublicSession(session);

      expect(result.createdByUsername).toBe('alice');
    });

    it('sets createdByUsername to null when createdBy is undefined (legacy session)', () => {
      // No createdBy = no resolution = null. The lookup must not be called
      // with undefined; deriveCreatedByUsername short-circuits.
      const session = buildInternalQuickSession([], {
        createdBy: undefined,
      });

      const result = service.toPublicSession(session);

      expect(result.createdByUsername).toBeNull();
    });

    it('sets createdByUsername to null when the user record is no longer resolvable (deleted user)', () => {
      // The default lookup returns null for any userId other than the
      // canonical fixtures, simulating a deleted user.
      const session = buildInternalQuickSession([], {
        createdBy: 'deleted-user-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.createdByUsername).toBeNull();
    });

    it('populates createdByUsername for shared accounts via the same lookup', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'shared-account-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.createdByUsername).toBe('shared-account');
      // Same session is also flagged as shared via the separate lookup.
      expect(result.isShared).toBe(true);
    });

    it('does not error and produces isShared on a session with empty worker list', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'shared-account-uuid',
      });

      const result = service.toPublicSession(session);

      expect(result.workers).toEqual([]);
      expect(result.isShared).toBe(true);
    });

    it('falls back to Unknown repository name when repository is not found', () => {
      mockLookup = {
        getRepositoryDisplayInfo: () => undefined,
      };
      // Recreate service with empty lookup.
      // toPublicWorker / toPersistedWorker are unreachable for this test
      // because the session has zero workers.
      const deps: SessionConverterDeps = {
        repositoryDisplayLookup: mockLookup,
        sharedAccountLookup: mockSharedLookup,
        usernameLookup: mockUsernameLookup,
        toPublicWorker: ((): Worker => {
          throw new Error('unreachable: session has no workers');
        }) as (w: InternalWorker) => Worker,
        toPersistedWorker: ((): PersistedWorker => {
          throw new Error('unreachable: session has no workers');
        }) as (w: InternalWorker) => PersistedWorker,
        getServerPid: () => 12345,
      };
      service = new SessionConverterService(deps);

      const session = buildInternalWorktreeSession([]);
      const result = service.toPublicSession(session);
      if (result.type === 'worktree') {
        expect(result.repositoryName).toBe('Unknown');
      }
    });
  });

  // --- persistedToPublicSession ---

  describe('persistedToPublicSession', () => {
    it('converts a persisted worktree session with agent worker', () => {
      const persisted = buildPersistedWorktreeSession({
        id: 'ps-1',
        locationPath: '/repos/my-repo/wt-001',
        worktreeId: 'wt-1',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        workers: [
          buildPersistedAgentWorker({ id: 'pw-1', agentId: 'agent-1', createdAt: '2026-01-01T00:00:00Z' }),
        ],
        initialPrompt: 'hello',
        title: 'Persisted Session',
        pausedAt: '2026-01-02T00:00:00Z',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.type).toBe('worktree');
      expect(result.id).toBe('ps-1');
      expect(result.status).toBe('active');
      expect(result.activationState).toBe('hibernated');
      expect(result.pausedAt).toBe('2026-01-02T00:00:00Z');
      expect(result.workers).toHaveLength(1);
      expect(result.workers[0].type).toBe('agent');
      if (result.workers[0].type === 'agent') {
        expect(result.workers[0].activated).toBe(false);
      }
      if (result.type === 'worktree') {
        expect(result.repositoryName).toBe('my-repo');
      }
    });

    it('carries a terminal agent worker\'s stored model override, and omits it when there is none (Issue #2410)', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-model',
        serverPid: null,
        workers: [
          buildPersistedAgentWorker({ id: 'pw-set', model: 'opus-x', reasoningEffort: 'high' }),
          buildPersistedAgentWorker({ id: 'pw-unset', model: null, reasoningEffort: null }),
        ],
      });

      const [set, unset] = service.persistedToPublicSession(persisted).workers;

      expect(set).toMatchObject({ model: 'opus-x', reasoningEffort: 'high' });
      expect(unset).not.toHaveProperty('model');
      expect(unset).not.toHaveProperty('reasoningEffort');
    });

    it('converts a persisted quick session with terminal worker', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-2',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        workers: [
          buildPersistedTerminalWorker({ id: 'pw-2', createdAt: '2026-01-01T00:00:00Z' }),
        ],
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.type).toBe('quick');
      expect(result.workers[0].type).toBe('terminal');
      if (result.workers[0].type === 'terminal') {
        expect(result.workers[0].activated).toBe(false);
      }
    });

    it('converts a persisted session with git-diff worker', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-3',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        workers: [
          buildPersistedGitDiffWorker({ id: 'pw-3', name: 'Diff', baseCommit: 'abc123', createdAt: '2026-01-01T00:00:00Z' }),
        ],
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.workers[0].type).toBe('git-diff');
      if (result.workers[0].type === 'git-diff') {
        expect(result.workers[0].baseCommit).toBe('abc123');
      }
    });

    it('converts a persisted session with a file-viewer worker (no type-specific field, never activated)', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-fv',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        workers: [buildPersistedFileViewerWorker({ id: 'pw-fv', name: 'File Viewer', createdAt: '2026-01-01T00:00:00Z' })],
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.workers[0]).toEqual({
        id: 'pw-fv',
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: '2026-01-01T00:00:00Z',
      });
    });

    describe('embedded-agent worker contextWindowTokens (Issue #1556)', () => {
      function buildServiceWithGetEmbeddedAgent(
        getEmbeddedAgent: SessionConverterDeps['getEmbeddedAgent'],
      ): SessionConverterService {
        return new SessionConverterService({
          repositoryDisplayLookup: mockLookup,
          sharedAccountLookup: mockSharedLookup,
          usernameLookup: mockUsernameLookup,
          toPublicWorker: (() => {
            throw new Error('unreachable');
          }) as (w: InternalWorker) => Worker,
          toPersistedWorker: (() => {
            throw new Error('unreachable');
          }) as (w: InternalWorker) => PersistedWorker,
          getServerPid: () => 12345,
          getEmbeddedAgent,
        });
      }

      it('carries the resolved value when the definition declares a window', () => {
        const withDefinition = buildServiceWithGetEmbeddedAgent(
          (id) => (id === 'def-1' ? buildTestDefinition(128_000) : undefined),
        );
        const persisted = buildPersistedQuickSession({
          id: 'ps-cw',
          locationPath: '/tmp/quick',
          serverPid: null,
          createdAt: '2026-01-01T00:00:00Z',
          workers: [buildPersistedEmbeddedAgentWorker({ id: 'pw-cw', embeddedAgentId: 'def-1' })],
        });

        const result = withDefinition.persistedToPublicSession(persisted);

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].contextWindowTokens).toBe(128_000);
        }
      });

      it('yields undefined when the definition lookup misses (dangling/deleted definition)', () => {
        const missingDefinition = buildServiceWithGetEmbeddedAgent(() => undefined);
        const persisted = buildPersistedQuickSession({
          id: 'ps-cw-miss',
          locationPath: '/tmp/quick',
          serverPid: null,
          createdAt: '2026-01-01T00:00:00Z',
          workers: [buildPersistedEmbeddedAgentWorker({ id: 'pw-cw-miss', embeddedAgentId: 'def-1' })],
        });

        const result = missingDefinition.persistedToPublicSession(persisted);

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].contextWindowTokens).toBeUndefined();
        }
      });

      it('yields undefined when getEmbeddedAgent is omitted from deps entirely (existing call sites)', () => {
        const persisted = buildPersistedQuickSession({
          id: 'ps-cw-nodep',
          locationPath: '/tmp/quick',
          serverPid: null,
          createdAt: '2026-01-01T00:00:00Z',
          workers: [buildPersistedEmbeddedAgentWorker({ id: 'pw-cw-nodep', embeddedAgentId: 'def-1' })],
        });

        const result = service.persistedToPublicSession(persisted);

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].contextWindowTokens).toBeUndefined();
        }
      });
    });

    describe('embedded-agent worker model / reasoningEffort / hasParameterOverride (agent-surface.md Phase 3)', () => {
      function buildServiceWithGetEmbeddedAgent(
        getEmbeddedAgent: SessionConverterDeps['getEmbeddedAgent'],
      ): SessionConverterService {
        return new SessionConverterService({
          repositoryDisplayLookup: mockLookup,
          sharedAccountLookup: mockSharedLookup,
          usernameLookup: mockUsernameLookup,
          toPublicWorker: (() => {
            throw new Error('unreachable');
          }) as (w: InternalWorker) => Worker,
          toPersistedWorker: (() => {
            throw new Error('unreachable');
          }) as (w: InternalWorker) => PersistedWorker,
          getServerPid: () => 12345,
          getEmbeddedAgent,
        });
      }

      function buildPersistedWith(
        id: string,
        overrides: Partial<Parameters<typeof buildPersistedEmbeddedAgentWorker>[0]> = {},
      ) {
        return buildPersistedQuickSession({
          id: `ps-${id}`,
          locationPath: '/tmp/quick',
          serverPid: null,
          createdAt: '2026-01-01T00:00:00Z',
          workers: [
            buildPersistedEmbeddedAgentWorker({ id: `pw-${id}`, embeddedAgentId: 'def-1', ...overrides }),
          ],
        });
      }

      it("carries the definition's model when the worker has no override", () => {
        const withDefinition = buildServiceWithGetEmbeddedAgent(
          (id) => (id === 'def-1' ? buildTestDefinition() : undefined),
        );

        const result = withDefinition.persistedToPublicSession(buildPersistedWith('mp-def'));

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].model).toBe('qwen3:32b');
          expect(result.workers[0].reasoningEffort).toBeNull();
          expect(result.workers[0].hasParameterOverride).toBe(false);
        }
      });

      it("carries the WORKER's override and flags it, even over a resolvable definition", () => {
        const withDefinition = buildServiceWithGetEmbeddedAgent(
          (id) => (id === 'def-1' ? buildTestDefinition() : undefined),
        );

        const result = withDefinition.persistedToPublicSession(
          buildPersistedWith('mp-override', {
            model: 'gpt-5-codex',
            reasoningEffort: 'high',
            contextWindowTokens: 200_000,
          }),
        );

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].model).toBe('gpt-5-codex');
          expect(result.workers[0].reasoningEffort).toBe('high');
          expect(result.workers[0].hasParameterOverride).toBe(true);
        }
      });

      it('yields model: undefined when getEmbeddedAgent is omitted from deps entirely', () => {
        // This converter's definition lookup is optional, which is precisely
        // why `EmbeddedAgentWorker.model` is optional on the wire: absence is
        // UNKNOWN, never a substituted default.
        const result = service.persistedToPublicSession(buildPersistedWith('mp-nodep'));

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].model).toBeUndefined();
          expect(result.workers[0].reasoningEffort).toBeNull();
          expect(result.workers[0].hasParameterOverride).toBe(false);
        }
      });

      it("still yields the worker's own model when the definition lookup misses", () => {
        const result = service.persistedToPublicSession(
          buildPersistedWith('mp-nodep-override', { model: 'gpt-5-codex' }),
        );

        expect(result.workers[0].type).toBe('embedded-agent');
        if (result.workers[0].type === 'embedded-agent') {
          expect(result.workers[0].model).toBe('gpt-5-codex');
          expect(result.workers[0].hasParameterOverride).toBe(true);
        }
      });
    });

    it('includes parentSessionId and parentWorkerId from persisted data', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-4',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        parentSessionId: 'parent-s',
        parentWorkerId: 'parent-w',
        createdBy: 'user-42',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.parentSessionId).toBe('parent-s');
      expect(result.parentWorkerId).toBe('parent-w');
      expect(result.createdBy).toBe('user-42');
    });

    it('preserves initiatedBy from persisted data', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-shared',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'shared-account-uuid',
        initiatedBy: 'caller-uuid',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.initiatedBy).toBe('caller-uuid');
      expect(result.createdBy).toBe('shared-account-uuid');
    });

    it('preserves initialPromptDelivered from persisted data', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-delivered',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        initialPrompt: 'do something',
        initialPromptDelivered: true,
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.initialPromptDelivered).toBe(true);
    });

    it('leaves initiatedBy undefined when persisted data omits it', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-personal',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'user-42',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.initiatedBy).toBeUndefined();
    });

    it('sets isShared to true on a persisted session whose createdBy is shared', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-shared-derive',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'shared-account-uuid',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.isShared).toBe(true);
    });

    it('sets isShared to false on a persisted session whose createdBy is regular', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-regular-derive',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'user-42',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.isShared).toBe(false);
    });

    it('sets isShared to false (not undefined) on a persisted legacy session with no createdBy', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-legacy',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        // createdBy intentionally omitted (legacy row)
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.isShared).toBe(false);
      expect(typeof result.isShared).toBe('boolean');
    });

    // Issue #914: createdByUsername derived field on persisted serialization
    it('populates createdByUsername on a persisted session when createdBy resolves', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-created-by-resolves',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'user-1',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.createdByUsername).toBe('alice');
    });

    it('sets createdByUsername to null on a persisted legacy session with no createdBy', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-legacy-username',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        // createdBy intentionally omitted (legacy row)
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.createdByUsername).toBeNull();
    });

    it('sets createdByUsername to null on a persisted session whose user is deleted', () => {
      const persisted = buildPersistedQuickSession({
        id: 'ps-deleted-user',
        locationPath: '/tmp/quick',
        serverPid: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'deleted-user-uuid',
      });

      const result = service.persistedToPublicSession(persisted);

      expect(result.createdByUsername).toBeNull();
    });
  });

  // --- toPersistedSession / toPersistedSessionWithServerPid ---

  describe('toPersistedSession', () => {
    it('converts an internal worktree session to persisted format with current server PID', () => {
      const agent = buildInternalAgentWorker({ agentId: 'agent-def-1' });
      const session = buildInternalWorktreeSession([agent], {
        locationPath: '/repos/my-repo/wt-001',
        worktreeId: 'wt-1',
        initialPrompt: 'prompt',
        title: 'title',
        parentSessionId: 'ps',
        parentWorkerId: 'pw',
        createdBy: 'user-1',
      });

      const result = service.toPersistedSession(session);

      expect(result.id).toBe('session-1');
      expect(result.type).toBe('worktree');
      expect(result.serverPid).toBe(12345);
      expect(result.locationPath).toBe('/repos/my-repo/wt-001');
      expect(result.initialPrompt).toBe('prompt');
      expect(result.title).toBe('title');
      expect(result.parentSessionId).toBe('ps');
      expect(result.parentWorkerId).toBe('pw');
      expect(result.createdBy).toBe('user-1');
      expect('templateVars' in result).toBe(false);
      expect(result.workers).toHaveLength(1);
      if (result.type === 'worktree') {
        expect(result.repositoryId).toBe('repo-1');
        expect(result.worktreeId).toBe('wt-1');
      }
    });

    it('converts an internal quick session to persisted format', () => {
      const session = buildInternalQuickSession([buildInternalTerminalWorker()]);

      const result = service.toPersistedSession(session);

      expect(result.type).toBe('quick');
      expect(result.serverPid).toBe(12345);
    });

    it('round-trips initiatedBy from internal to persisted', () => {
      const session = buildInternalQuickSession([], {
        createdBy: 'shared-account-uuid',
        initiatedBy: 'caller-uuid',
      });

      const result = service.toPersistedSession(session);

      expect(result.initiatedBy).toBe('caller-uuid');
      expect(result.createdBy).toBe('shared-account-uuid');
    });

    it('round-trips initialPromptDelivered from internal to persisted', () => {
      const session = buildInternalQuickSession([], {
        initialPrompt: 'do something',
        initialPromptDelivered: true,
      });

      const result = service.toPersistedSession(session);

      expect(result.initialPromptDelivered).toBe(true);
    });
  });

  describe('toPersistedSessionWithServerPid', () => {
    it('uses the provided serverPid instead of the current one', () => {
      const session = buildInternalWorktreeSession([]);

      const result = service.toPersistedSessionWithServerPid(session, null);

      expect(result.serverPid).toBeNull();
    });

    it('maps all workers through toPersistedWorker', () => {
      const agent = buildInternalAgentWorker();
      const terminal = buildInternalTerminalWorker();
      const gitDiff = buildInternalGitDiffWorker();
      const session = buildInternalQuickSession([agent, terminal, gitDiff]);

      const result = service.toPersistedSessionWithServerPid(session, 999);

      expect(result.workers).toHaveLength(3);
      expect(result.serverPid).toBe(999);
      const types = result.workers.map(w => w.type).sort();
      expect(types).toEqual(['agent', 'git-diff', 'terminal']);
    });
  });

  describe('prepareForConversion', () => {
    const PREPARE = { startedAt: 'x', workerId: 'w', wakeupCount: 1, runProcessCount: 0, ready: false };

    it('is null without a source and filled from it on both projections', () => {
      const live = buildInternalWorktreeSession([], { id: 'session-p' });
      const persisted = buildPersistedWorktreeSession({ id: 'session-p', serverPid: null });
      expect(service.toPublicSession(live).prepareForConversion).toBeNull();
      expect(service.persistedToPublicSession(persisted).prepareForConversion).toBeNull();

      const withSource = new SessionConverterService({
        ...baseDeps,
        getPrepareForConversion: (id) => (id === 'session-p' ? PREPARE : null),
      });
      expect(withSource.toPublicSession(live).prepareForConversion).toEqual(PREPARE);
      expect(withSource.persistedToPublicSession(persisted).prepareForConversion).toEqual(PREPARE);
    });

    it('is null on a shared session, even while an entry still exists', () => {
      const withSource = new SessionConverterService({ ...baseDeps, getPrepareForConversion: () => PREPARE });
      const owner = { createdBy: 'shared-account-uuid' };

      const live = withSource.toPublicSession(buildInternalWorktreeSession([], owner));
      const persisted = withSource.persistedToPublicSession(
        buildPersistedWorktreeSession({ ...owner, serverPid: null }),
      );

      expect([live.isShared, live.prepareForConversion]).toEqual([true, null]);
      expect([persisted.isShared, persisted.prepareForConversion]).toEqual([true, null]);
    });
  });

  describe('managedByConfig', () => {
    it('is true on a managed session and absent otherwise, on both projections', () => {
      const withSource = new SessionConverterService({ ...baseDeps, isManagedSession: (id) => id === 'session-m' });
      const convert = (converter: SessionConverterService, id: string) => [
        converter.toPublicSession(buildInternalWorktreeSession([], { id })),
        converter.persistedToPublicSession(buildPersistedWorktreeSession({ id, serverPid: null })),
      ];

      for (const session of convert(withSource, 'session-m')) {
        expect(session.managedByConfig).toBe(true);
      }
      for (const session of [...convert(withSource, 'session-by-hand'), ...convert(service, 'session-m')]) {
        expect('managedByConfig' in session).toBe(false);
      }
    });
  });

  describe('while the server is stopping', () => {
    const persisted: PersistedWorker[] = [
      buildPersistedAgentWorker({ id: 'agent', pid: 11 }),
      buildPersistedTerminalWorker({ id: 'terminal', pid: 12 }),
      buildPersistedEmbeddedAgentWorker({ id: 'embedded', pid: 13 }),
      buildPersistedGitDiffWorker({ id: 'diff' }),
      buildPersistedFileViewerWorker({ id: 'viewer' }),
    ];

    function convert(isServerStopping: boolean) {
      const stopping = new SessionConverterService({
        ...baseDeps,
        toPersistedWorker: (w) => persisted.find((p) => p.id === w.id)!,
        isServerStopping: () => isServerStopping,
      });
      const session = buildInternalQuickSession(persisted.map((p) => buildInternalGitDiffWorker({ id: p.id })));
      return [stopping.toPersistedSession(session), stopping.toPersistedSessionWithServerPid(session, 4242)];
    }

    it('persists no server pid and no worker pid, whatever server pid is asked for', () => {
      for (const result of convert(true)) {
        expect(result.serverPid).toBeNull();
        expect(result.workers.map((w) => ('pid' in w ? w.pid : 'none'))).toEqual([null, null, null, 'none', 'none']);
      }
    });

    it('keeps both otherwise', () => {
      const [current, explicit] = convert(false);
      expect(current!.serverPid).toBe(baseDeps.getServerPid());
      expect(explicit!.serverPid).toBe(4242);
      expect(explicit!.workers).toEqual(persisted);
    });
  });
});
