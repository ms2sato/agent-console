/**
 * The bootstrap's session pass when the embedded agent's start gives way (`ActivationSupersededError`): the
 * entry is not flagged as failed to activate. The fakes hold only what creating one embedded session reads.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Repository, Worker } from '@agent-console/shared';
import type { Database } from '../../../database/schema.js';
import { initializeDatabase } from '../../../database/connection.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import { TimerManager } from '../../timer-manager.js';
import { ActivationSupersededError } from '../../worker-manager.js';
import { runBootstrapSessions, type BootstrapSessionDeps } from '../apply-sessions.js';
import { loadBootstrapConfig } from '../config.js';

describe('runBootstrapSessions: an embedded start that gave way', () => {
  let db: Kysely<Database>;
  let timers: TimerManager;

  beforeEach(async () => {
    db = await initializeDatabase(':memory:');
    timers = new TimerManager(() => {});
  });

  afterEach(async () => {
    timers.disposeAll();
    await db.destroy();
  });

  async function runWithActivationError(error: Error) {
    const logs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const record = (obj: unknown, msg: string) => void logs.push({ obj: obj as Record<string, unknown>, msg });
    const loaded = await loadBootstrapConfig('/cfg.yaml', async () =>
      JSON.stringify({
        version: 1,
        repositories: [{ key: 'app', path: '/srv/app' }],
        sessions: [{ key: 'watch', repository: 'app', branch: 'ops/watch', agent: 'embedded-helper' }],
      }),
    );
    if (!loaded.ok) throw new Error(`fixture config rejected: ${loaded.reason}`);
    let activations = 0;
    const repository: Repository = {
      id: 'repo-1',
      name: 'app',
      path: '/srv/app',
      createdAt: '2026-12-20T10:00:00.000Z',
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    };
    const worker: Worker = {
      id: 'worker-1',
      type: 'embedded-agent',
      name: 'Helper',
      createdAt: '2026-12-20T10:00:00.000Z',
      embeddedAgentId: 'embedded-helper',
      activated: false,
      autoCompaction: true,
      reasoningEffort: null,
      hasParameterOverride: false,
    };
    const deps: BootstrapSessionDeps = {
      bindings: new SqliteBootstrapBindingRepository(db),
      repositories: {
        getRepository: () => repository,
        addOrchestratorSession: async () => {},
      },
      sessions: {
        initialPromptAttached: () => false,
        findSession: async () => undefined,
        setParentLink: async () => false,
        sessionExists: async () => false,
        findIdsByBranch: async () => [],
        activateEmbeddedAgentWorker: async () => {
          activations += 1;
          throw error;
        },
        getLiveSession: () => ({ id: 'session-1', workers: [worker] }),
      },
      sendSessionMessage: async () => ({ ok: true }),
      notices: { deliverRestartNotice: async () => ({ ok: true }) },
      branchExists: async () => false,
      locateOldWork: async () => ({ kind: 'none' }),
      resolveAgent: () => ({ ok: true, embeddedAgentId: 'embedded-helper' }),
      createSession: async () => ({ ok: true, sessionId: 'session-1' }),
      timers,
      now: () => new Date('2026-12-20T10:00:00.000Z'),
    };

    await runBootstrapSessions({
      handoff: {
        config: loaded.config,
        dryRun: false,
        repositories: new Map([['app', { decision: 'exists', resourceId: 'repo-1' }]]),
      },
      multiUser: false,
      deps,
      logger: { info: record, warn: record, error: record },
    });

    expect(activations).toBe(1);
    return {
      created: logs.find((l) => l.msg === 'Bootstrap: created' && l.obj.key === 'watch'),
      failures: logs.filter((l) => l.msg === 'Bootstrap: embedded agent activation failed'),
    };
  }

  // Catches: `nullIfSuperseded` removed, which warns and flags the entry for a start that gave way.
  it('does not flag or warn about a start that gave way', async () => {
    const { created, failures } = await runWithActivationError(new ActivationSupersededError());

    expect(created).toBeDefined();
    expect(created!.obj.embeddedActivationFailed).toBeFalsy();
    expect(failures).toHaveLength(0);
  });

  // Control. Catches: every activation error swallowed, not only the superseded one.
  it('still flags and warns about an ordinary activation error', async () => {
    const { created, failures } = await runWithActivationError(new Error('spawn failed'));

    expect(created!.obj.embeddedActivationFailed).toBe(true);
    expect(failures).toHaveLength(1);
  });
});
