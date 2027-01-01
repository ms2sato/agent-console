/**
 * The keeper creating a deleted session again: a real keeper, a real periodic check, the pass's real
 * decision function and a real TimerManager over a fake session world. Spec:
 * docs/design/bootstrap-config.md, "A deleted session".
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { Worker } from '@agent-console/shared';
import type { BootstrapBinding } from '../../../repositories/bootstrap-binding-repository.js';
import type { TimerRepository } from '../../../repositories/timer-repository.js';
import type { AgentExit } from '../../worker-manager.js';
import { TimerManager } from '../../timer-manager.js';
import type { BootstrapHandoff } from '../apply.js';
import { bootstrapEntryPlans, type BootstrapSessionDeps } from '../apply-sessions.js';
import type { BootstrapSessionEntry } from '../config.js';
import { ManagedSessionCheck } from '../managed-session-check.js';
import { ManagedSessionKeeper, type KeeperTrouble } from '../managed-session-keeper.js';
import { ManagedSessionRecreation } from '../managed-session-recreation.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = 1_800_000_000_000;

interface FakeSession {
  id: string;
  repositoryId: string;
  branch: string;
  live: boolean;
  workers: Array<{ id: string; type: Worker['type']; createdAt: string }>;
  parentSessionId?: string;
  parentWorkerId?: string;
}

interface Line {
  level: 'info' | 'warn' | 'error' | 'debug';
  fields: Record<string, unknown>;
}

const TICK = { key: 'tick', intervalSeconds: 3600, action: 'ACTION TEXT' };

const SINGLE: BootstrapSessionEntry[] = [{ key: 'watch', repository: 'app', branch: 'ops/watch', timers: [TICK], prompts: { onCreate: 'CREATE TEXT' } }];
const FAMILY: BootstrapSessionEntry[] = [{ ...SINGLE[0]!, children: [{ key: 'helper', branch: 'ops/helper' }] }];

/** `unapplied`: entries the start-up pass ended without a session for. */
function harness(entries: BootstrapSessionEntry[] = SINGLE, unapplied: readonly string[] = []) {
  const lines: Line[] = [];
  const record = (level: Line['level']) => (fields: unknown) => void lines.push({ level, fields: fields as Line['fields'] });
  const logger = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  let clock = NOW;
  let made = 0;
  const sessions = new Map<string, FakeSession>();
  const bindings = new Map<string, BootstrapBinding>();
  const world = {
    repository: true,
    deletingWorktree: false,
    /** What `createSession` does: make one, refuse, or fail after the session is there. */
    create: 'ok' as 'ok' | 'fails' | 'throws' | 'fails-after',
    /** The first branch look-up after each creation attempt rejects. */
    lookupFailsAfterCreate: false,
    onCreate: (_id: string) => {},
    /** Runs in the follow-up work of a creation, after the new id was taken. */
    onMark: (_id: string) => {},
    existsFails: false,
    messageFails: false,
    linkFails: false,
    /** Sessions the keeper may not add to. */
    untouchable: new Set<string>(),
    /** Runs once, while an attempt is reading what it needs for a creation. */
    duringLookup: undefined as (() => void) | undefined,
  };
  let lookupFails = false;
  const prompts: Array<string | undefined> = [];
  const broadcasts: Array<{ sessionId: string; recorded: string | undefined }> = [];
  const messages: string[] = [];

  const add = (session: Pick<FakeSession, 'branch'> & Partial<FakeSession>) => {
    const id = session.id ?? `new-${(made += 1)}`;
    const full: FakeSession = {
      repositoryId: 'repo-1',
      live: true,
      workers: [{ id: `${id}-w0`, type: 'agent', createdAt: new Date(clock).toISOString() }],
      ...session,
      id,
    };
    sessions.set(id, full);
    return full;
  };

  const timerRepository: TimerRepository = {
    save: async () => {},
    delete: async () => {},
    deleteBySessionId: async () => 0,
    findAll: async () => [],
  };
  const timers = new TimerManager(() => {}, timerRepository);

  const bind = (kind: BootstrapBinding['kind'], key: string, resourceId: string) =>
    void bindings.set(`${kind}:${key}`, { kind, key, resourceId, createdAt: '' });

  const ports: BootstrapSessionDeps = {
    bindings: {
      find: async (kind, key) => bindings.get(`${kind}:${key}`) ?? null,
      findByResource: async (kind, resourceId) =>
        [...bindings.values()].find((b) => b.kind === kind && b.resourceId === resourceId) ?? null,
      list: async () => [...bindings.values()],
      create: async ({ kind, key, resourceId, now }) => {
        const binding = { kind, key, resourceId, createdAt: now };
        bindings.set(`${kind}:${key}`, binding);
        return binding;
      },
      repoint: async (kind, key, resourceId) => {
        if (!bindings.has(`${kind}:${key}`)) return false;
        bind(kind, key, resourceId);
        return true;
      },
    },
    repositories: {
      getRepository: (id) =>
        world.repository ? ({ id, path: '/srv/app', setupCommand: null, orchestratorSessionIds: [] } as never) : undefined,
      addOrchestratorSession: async (_repositoryId, sessionId) => world.onMark(sessionId),
    },
    sessions: {
      sessionExists: async (id) => {
        if (world.existsFails) throw new TypeError('store unavailable');
        return sessions.has(id);
      },
      findIdsByBranch: async (repositoryId, branch) => {
        if (lookupFails) {
          lookupFails = false;
          throw new TypeError('store unavailable');
        }
        return [...sessions.values()].filter((s) => s.repositoryId === repositoryId && s.branch === branch).map((s) => s.id);
      },
      getLiveSession: (id) => {
        const session = sessions.get(id);
        return session?.live ? ({ id, workers: session.workers } as never) : undefined;
      },
      initialPromptAttached: () => false,
      activateEmbeddedAgentWorker: async () => {},
      findSession: async (id) => {
        const session = sessions.get(id);
        return session === undefined ? undefined : ({ ...session, locationPath: `/wt/${session.branch}` } as never);
      },
      setParentLink: async (id, link) => {
        const session = sessions.get(id);
        if (session === undefined || world.linkFails) return false;
        Object.assign(session, link);
        return true;
      },
    },
    sendSessionMessage: async ({ toSessionId }) => {
      messages.push(toSessionId);
      return world.messageFails ? { ok: false, error: 'refused', reason: 'pty-inactive' } : { ok: true };
    },
    notices: { deliverRestartNotice: async () => ({ ok: true }) },
    branchExists: async () => false,
    locateOldWork: async () => {
      const step = world.duringLookup;
      world.duringLookup = undefined;
      step?.();
      return { kind: 'none' };
    },
    resolveAgent: () => ({ ok: true, agentId: 'claude-code' }),
    createSession: async (input) => {
      prompts.push(input.initialPrompt);
      lookupFails = world.lookupFailsAfterCreate;
      if (world.create === 'fails') return { ok: false };
      if (world.create === 'throws') throw new RangeError('no');
      const session = add({
        branch: input.branch,
        ...(input.parent !== undefined
          ? { parentSessionId: input.parent.sessionId, parentWorkerId: input.parent.workerId }
          : {}),
      });
      world.onCreate(session.id);
      return world.create === 'fails-after' ? { ok: false } : { ok: true, sessionId: session.id };
    },
    timers,
    now: () => new Date(clock),
  };

  const handoff: BootstrapHandoff = {
    dryRun: false,
    repositories: new Map([['app', { decision: 'exists', resourceId: 'repo-1' }]]),
    config: { repositories: [], inboundWebhooks: [], sessions: entries },
  };
  const plans = bootstrapEntryPlans(handoff);

  // What a server start leaves: each entry's session, bound, and the keeper's records.
  bind('repository', 'app', 'repo-1');
  const records = [...plans.values()].map((plan) => {
    if (unapplied.includes(plan.key)) return { key: plan.key };
    const session = add({
      id: `old-${plan.key}`,
      branch: plan.entry.branch,
      ...(plan.parentKey !== undefined
        ? { parentSessionId: `old-${plan.parentKey}`, parentWorkerId: `old-${plan.parentKey}-w0` }
        : {}),
    });
    bind('session', plan.key, session.id);
    return { key: plan.key, sessionId: session.id, folder: `/wt/${plan.entry.branch}` };
  });

  const keeper = new ManagedSessionKeeper(records, {
    sessions: {
      managedStartState: () => 'startable',
      restoreWorker: async (sessionId, workerId) => {
        restores.push(`${sessionId}/${workerId}`);
        return { success: true, worker: { type: 'agent' }, wasRestored: true, initialPromptAttached: false };
      },
      sessionExists: async (id) => sessions.has(id),
    },
    notices: ports.notices,
    logger,
  });
  const restores: string[] = [];
  let recreation: ManagedSessionRecreation | undefined;
  const check = new ManagedSessionCheck({
    keeper,
    entries: plans,
    ports,
    sessions: {
      managedSessionState: () => 'touchable',
      createWorker: async () => null,
    },
    logger,
    looked: () => recreation?.requestRun(),
  });
  keeper.onStop(() => check.stop());
  recreation = new ManagedSessionRecreation({
    keeper,
    entries: plans,
    ports,
    timers: check,
    isSessionTouchable: (sessionId) => !world.untouchable.has(sessionId),
    isWorktreeDeletionInProgress: () => world.deletingWorktree,
    broadcastSession: async (sessionId) => {
      broadcasts.push({ sessionId, recorded: keeper.records().find((r) => r.sessionId === sessionId)?.key });
    },
    logger,
  });
  check.start();

  const pass = async (ms: number) => {
    for (let left = ms; ; ) {
      // No step larger than the period, so that each look sees the clock of its own time.
      const step = Math.min(left, SECOND);
      clock += step;
      jest.advanceTimersByTime(step);
      await check.whenLooked();
      await keeper.whenIdle();
      left -= step;
      if (left <= 0) return;
    }
  };
  /** Move the wall clock against the timers. */
  const skew = (ms: number) => {
    clock += ms;
  };
  /** What a deletion does to a session: its row and timers go, and the keeper is told. */
  const destroy = (sessionId: string, told = true) => {
    sessions.delete(sessionId);
    timers.deleteTimersBySession(sessionId);
    if (told) keeper.forgetSession(sessionId);
  };
  const id = (key = 'watch') => keeper.record(key)!.sessionId!;
  const events = (name: string) => lines.filter((line) => line.fields.event === name).map((line) => line.fields);
  const noisy = () => lines.filter((line) => line.level === 'warn' || line.level === 'error');
  return {
    keeper, world, sessions, bindings, timers, lines, prompts, broadcasts, messages, restores,
    add, pass, destroy, id, events, noisy, skew,
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('a deleted managed session is created again', () => {
  it('creates it 5 s after the deletion signal, with onCreate, its timer once, and the record ahead of the clients', async () => {
    const h = harness();
    h.destroy('old-watch');
    expect(h.keeper.getEntryState('old-watch')).toEqual({ state: 'restoring' });
    await h.pass(5 * SECOND - 1);
    expect(h.prompts).toEqual([]);
    await h.pass(1);
    expect(h.prompts).toEqual(['CREATE TEXT']);
    const next = h.id();
    expect(next).not.toBe('old-watch');
    expect(h.bindings.get('session:watch')?.resourceId).toBe(next);
    expect(h.events('managed_session_recreated')).toEqual([
      { event: 'managed_session_recreated', key: 'watch', previousSessionId: 'old-watch', sessionId: next, decision: 'recreate' },
    ]);
    expect(h.broadcasts).toEqual([{ sessionId: next, recorded: 'watch' }]);
    expect(h.timers.listTimers(next).map((t) => t.workerId)).toEqual([`${next}-w0`]);
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(1);
    expect(h.timers.listTimers(next)).toHaveLength(1);
    expect(h.keeper.getEntryState(next)).toEqual({ state: 'ok' });
  });

  it('waits the 5 s also when a periodic look comes right after the deletion', async () => {
    const h = harness();
    await h.pass(59 * SECOND);
    h.destroy(h.id());
    await h.pass(4 * SECOND);
    expect(h.prompts).toEqual([]);
    await h.pass(SECOND);
    expect(h.prompts).toHaveLength(1);
  });

  it('looks again when it is due after a wait that ended a millisecond early', async () => {
    const h = harness();
    h.destroy(h.id());
    h.skew(-1);
    await h.pass(5 * SECOND);
    expect(h.prompts).toEqual([]);
    await h.pass(1);
    expect(h.prompts).toHaveLength(1);
  });

  it('notices a deletion it was not told of at the periodic look; a failed read repairs nothing', async () => {
    const h = harness();
    h.sessions.get('old-watch')!.live = false;
    h.destroy('old-watch', false);
    h.world.existsFails = true;
    await h.pass(3 * MINUTE);
    expect(h.prompts).toEqual([]);
    h.world.existsFails = false;
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(1);
  });

  it('waits for a worktree deletion of the folder to end: one creation, after it', async () => {
    const h = harness();
    // A second, hand-made session on the same folder, deleted by the same worktree deletion.
    h.add({ id: 'hand', branch: 'ops/watch' });
    h.world.deletingWorktree = true;
    h.destroy('old-watch');
    await h.pass(3 * MINUTE);
    // Nothing is made or taken while the folder is being removed: the other session is still there.
    expect(h.id()).toBe('old-watch');
    h.destroy('hand');
    h.world.deletingWorktree = false;
    await h.pass(5 * SECOND);
    expect(h.prompts).toHaveLength(1);
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(1);
  });

  it('creates a deleted paused session again and leaves a hand-made one deleted', async () => {
    const h = harness();
    h.add({ id: 'hand', branch: 'mine' });
    h.keeper.pauseSession('old-watch');
    h.sessions.get('old-watch')!.live = false;
    h.destroy('old-watch');
    h.destroy('hand');
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(1);
    expect(h.sessions.get(h.id())?.live).toBe(true);
    expect([...h.sessions.values()].map((s) => s.branch)).toEqual(['ops/watch']);
  });

  it('adopts a session somebody made on the branch, uncounted and without a prompt', async () => {
    const h = harness();
    h.destroy('old-watch');
    h.add({ id: 'by-hand', branch: 'ops/watch' });
    await h.pass(5 * SECOND);
    expect(h.prompts).toEqual([]);
    expect(h.id()).toBe('by-hand');
    expect(h.events('managed_session_recreated')).toMatchObject([{ decision: 'adopt' }]);
    for (let i = 0; i < 2; i += 1) {
      h.destroy(h.id());
      await h.pass(5 * SECOND);
    }
    expect(h.prompts).toHaveLength(2);
  });
});

describe('the limit of creations', () => {
  it('refuses the third in 24 hours with one line, and makes it 24 hours after the first', async () => {
    const h = harness();
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    const firstAt = 5 * SECOND;
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    const second = h.id();
    h.destroy(second);
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(2);
    expect(h.keeper.getEntryState(second)).toEqual({ state: 'gave-up', reason: 'limit' });
    expect(h.events('managed_session_recreate_gave_up')).toEqual([
      { event: 'managed_session_recreate_gave_up', key: 'watch', previousSessionId: second, count: 2 },
    ]);

    // 10 s have passed at the second creation and 120 s since: one minute short of the window.
    await h.pass(firstAt + 24 * HOUR - (10 * SECOND + 2 * MINUTE) - MINUTE);
    expect(h.prompts).toHaveLength(2);
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(3);
    expect(h.events('managed_session_recreate_gave_up')).toHaveLength(1);
  }, 30_000);

  it('counts a creation that failed after the session was there, and adopts it at the next look', async () => {
    const h = harness();
    h.world.create = 'fails-after';
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.events('managed_session_recreate_failed')).toEqual([]);
    await h.pass(MINUTE);
    expect(h.events('managed_session_recreated')).toMatchObject([{ decision: 'adopt' }]);
    h.world.create = 'ok';
    for (let i = 0; i < 2; i += 1) {
      h.destroy(h.id());
      await h.pass(MINUTE);
    }
    expect(h.prompts).toHaveLength(2);
    expect(h.events('managed_session_recreate_gave_up')).toHaveLength(1);
  });

  it('counts a failed creation when what it left cannot be looked up, so the limit holds', async () => {
    const h = harness();
    h.world.create = 'fails';
    h.world.lookupFailsAfterCreate = true;
    h.destroy(h.id());
    await h.pass(30 * MINUTE);

    expect(h.prompts).toHaveLength(2);
    expect(h.events('managed_session_recreate_gave_up')).toMatchObject([{ key: 'watch', count: 2 }]);
    expect(h.events('managed_session_recreate_failed')).toEqual([
      { event: 'managed_session_recreate_failed', key: 'watch', errorName: 'CreationFailed' },
    ]);
  });

  it.each(['fails', 'finds the session'] as const)(
    'counts a creation once when its session is gone again before the attempt ends and the look-up %s',
    async (lookup) => {
      const h = harness([{ ...SINGLE[0]!, orchestrator: true }]);
      h.world.lookupFailsAfterCreate = lookup === 'fails';
      let made = '';
      h.world.onMark = (sessionId) => {
        h.world.onMark = () => {};
        made = sessionId;
        // The keeper is told in both; in the second the row is still there to be found.
        if (lookup === 'fails') h.destroy(sessionId);
        else h.keeper.forgetSession(sessionId);
      };
      h.destroy(h.id());
      await h.pass(3 * MINUTE);
      if (lookup === 'finds the session') {
        expect(h.id()).toBe(made);
        h.destroy(made);
        await h.pass(3 * MINUTE);
      }

      // The second creation of the two is still allowed.
      expect(h.prompts).toHaveLength(2);
      expect(h.events('managed_session_recreate_gave_up')).toEqual([]);
    },
  );

  it('adopts a session left by a creation whose look-up failed, after the retry distance', async () => {
    const h = harness();
    h.world.create = 'fails-after';
    h.world.lookupFailsAfterCreate = true;
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.events('managed_session_recreate_failed')).toHaveLength(1);
    await h.pass(2 * MINUTE);

    expect(h.events('managed_session_recreated')).toMatchObject([{ decision: 'adopt' }]);
    expect(h.prompts).toHaveLength(1);
  });

  it('does not count a failure that made nothing: two failures a minute apart, then success', async () => {
    const h = harness();
    h.world.create = 'fails';
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.prompts).toHaveLength(1);
    await h.pass(59 * SECOND);
    expect(h.prompts).toHaveLength(1);
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(2);
    expect(h.keeper.getEntryState('old-watch')).toEqual({ state: 'restoring' });
    h.world.create = 'ok';
    await h.pass(6 * MINUTE);
    expect(h.prompts).toHaveLength(3);
    expect(h.id()).not.toBe('old-watch');
    expect(h.events('managed_session_recreate_failed')).toEqual([
      { event: 'managed_session_recreate_failed', key: 'watch', errorName: 'CreationFailed' },
    ]);
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.prompts).toHaveLength(4);
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.prompts).toHaveLength(4);
  });

  it('tries again after 1, 5, 15 and then every 60 minutes, and a success starts the distance over', async () => {
    const h = harness();
    h.world.create = 'throws';
    // The first attempt falls on a periodic look, so every later one can fall exactly on its distance.
    await h.pass(55 * SECOND);
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    const tries = () => h.prompts.length;
    expect(tries()).toBe(1);
    for (const [minutes, expected] of [[1, 2], [5, 3], [15, 4], [60, 5], [60, 6]] as const) {
      await h.pass(minutes * MINUTE - SECOND);
      expect(tries()).toBe(expected - 1);
      await h.pass(SECOND);
      expect(tries()).toBe(expected);
    }
    expect(h.events('managed_session_recreate_failed')).toEqual([
      { event: 'managed_session_recreate_failed', key: 'watch', errorName: 'RangeError' },
    ]);
    h.world.create = 'ok';
    await h.pass(60 * MINUTE);
    expect(h.id()).not.toBe('old-watch');
    h.world.create = 'fails';
    h.destroy(h.id());
    await h.pass(60 * SECOND);
    const before = tries();
    await h.pass(MINUTE);
    expect(tries()).toBe(before + 1);
  }, 30_000);

  it('says once that the repository is not registered, and once per reason that it is blocked', async () => {
    const h = harness();
    h.world.repository = false;
    h.destroy(h.id());
    await h.pass(5 * MINUTE);
    expect(h.events('managed_session_recreate_skipped')).toEqual([
      { event: 'managed_session_recreate_skipped', key: 'watch', previousSessionId: 'old-watch', reason: 'repository-not-registered' },
    ]);
    h.world.repository = true;
    h.add({ id: 'one', branch: 'ops/watch' });
    h.add({ id: 'two', branch: 'ops/watch' });
    await h.pass(30 * MINUTE);
    expect(h.events('managed_session_recreate_blocked')).toEqual([
      { event: 'managed_session_recreate_blocked', key: 'watch', reason: 'more than one session uses this branch' },
    ]);
    expect(h.prompts).toEqual([]);
  });
});

describe('what arrives while the session is being created', () => {
  const exit: AgentExit = {
    typedInitialPrompt: true, exitCode: 1, signal: null, exitedAt: NOW, uptimeMs: SECOND, lastHumanInputAt: null,
  };

  it('judges an exit of the new agent once the record has its id: one relaunch', async () => {
    const h = harness();
    h.world.onCreate = (sessionId) => h.keeper.handleExit({ sessionId, workerId: `${sessionId}-w0`, exit });
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    await h.pass(5 * SECOND);
    expect(h.restores).toEqual([`${h.id()}/${h.id()}-w0`]);
    expect(h.events('agent_worker_relaunched')).toHaveLength(1);
  });

  it('drops it when the creation made no session', async () => {
    const h = harness();
    h.world.create = 'fails-after';
    h.world.onCreate = (sessionId) => {
      h.keeper.handleExit({ sessionId, workerId: `${sessionId}-w0`, exit });
      h.sessions.delete(sessionId);
    };
    h.destroy(h.id());
    await h.pass(30 * SECOND);
    expect(h.restores).toEqual([]);
  });

  /** A creation that fails after its session is there; `during` runs for that session inside the call. */
  async function leaveASession(during: (sessionId: string) => void = () => {}) {
    const h = harness();
    h.world.create = 'fails-after';
    let leftover = '';
    h.world.onCreate = (sessionId) => {
      leftover = sessionId;
      during(sessionId);
    };
    const endAgent = (sessionId: string) => h.keeper.handleExit({ sessionId, workerId: `${sessionId}-w0`, exit });
    h.destroy(h.id());
    await h.pass(5 * SECOND);
    expect(h.keeper.isManagedSession(leftover)).toBe(false);
    h.world.create = 'ok';
    h.world.onCreate = () => {};
    return { h, leftover, endAgent };
  }

  it('starts the agent of a left-behind session once when it ended during the failed creation', async () => {
    const h = harness();
    h.world.create = 'fails-after';
    h.world.onCreate = (sessionId) => h.keeper.handleExit({ sessionId, workerId: `${sessionId}-w0`, exit });
    h.destroy(h.id());
    await h.pass(2 * MINUTE);
    expect(h.events('managed_session_recreated')).toMatchObject([{ decision: 'adopt' }]);
    expect(h.restores).toEqual([`${h.id()}/${h.id()}-w0`]);
  });

  it('starts nothing in a left-behind session whose agent did not end', async () => {
    const { h, leftover } = await leaveASession();
    await h.pass(2 * MINUTE);
    expect(h.id()).toBe(leftover);
    expect(h.restores).toEqual([]);
  });

  it('starts the agent once when it ended after the failed creation, before the session was adopted', async () => {
    const { h, leftover, endAgent } = await leaveASession();
    endAgent(leftover);
    expect(h.keeper.isManagedSession(leftover)).toBe(false);
    await h.pass(2 * MINUTE);
    expect(h.id()).toBe(leftover);
    expect(h.restores).toEqual([`${leftover}/${leftover}-w0`]);
  });

  it('drops the exit of a left-behind session that is gone when the entry takes another', async () => {
    const { h, leftover, endAgent } = await leaveASession();
    endAgent(leftover);
    h.sessions.delete(leftover);
    await h.pass(2 * MINUTE);
    expect(h.id()).not.toBe(leftover);
    expect(h.id()).not.toBe('old-watch');
    expect(h.restores).toEqual([]);
  });
});

describe('children', () => {
  it('points an existing child at the new parent and tells it', async () => {
    const h = harness(FAMILY);
    h.destroy('old-watch');
    await h.pass(5 * SECOND);
    const parent = h.id();
    expect(h.sessions.get('old-helper')).toMatchObject({ parentSessionId: parent, parentWorkerId: `${parent}-w0` });
    expect(h.messages).toEqual(['old-helper']);
    expect(h.events('managed_child_relinked')).toEqual([
      { event: 'managed_child_relinked', key: 'helper', sessionId: 'old-helper', previousParentSessionId: 'old-watch', parentSessionId: parent },
    ]);
  });

  it('warns when the child cannot be told, and when its link cannot be written', async () => {
    const h = harness(FAMILY);
    h.world.messageFails = true;
    h.destroy('old-watch');
    await h.pass(5 * SECOND);
    expect(h.events('managed_child_message_failed')).toMatchObject([{ key: 'helper', reason: 'the message was refused' }]);

    const other = harness(FAMILY);
    other.world.linkFails = true;
    other.destroy('old-watch');
    await other.pass(5 * SECOND);
    expect(other.events('managed_child_link_not_updated')).toMatchObject([{ key: 'helper', sessionId: 'old-helper' }]);
    expect(other.keeper.record('helper')?.parentLinkNotUpdated).toBe(true);
  });

  it('does not take a child linked to a third session for done', async () => {
    const h = harness(FAMILY);
    h.add({ id: 'third', branch: 'third' });
    h.sessions.get('old-helper')!.parentSessionId = 'third';
    h.destroy('old-watch');
    await h.pass(5 * SECOND);
    expect(h.sessions.get('old-helper')?.parentSessionId).toBe('third');
    expect(h.events('managed_child_link_not_updated')).toHaveLength(1);
  });

  it('creates a deleted parent before its deleted child, and gives the child the new parent', async () => {
    const h = harness(FAMILY);
    h.destroy('old-helper');
    h.destroy('old-watch');
    await h.pass(5 * SECOND);
    const parent = h.id();
    expect(h.sessions.get(h.id('helper'))).toMatchObject({ parentSessionId: parent, parentWorkerId: `${parent}-w0` });
    expect(h.messages).toEqual([]);
  });

  it('holds a deleted child until its parent is running, and logs nothing', async () => {
    const h = harness(FAMILY);
    h.sessions.get('old-watch')!.live = false;
    h.destroy('old-helper');
    await h.pass(10 * MINUTE);
    expect(h.prompts).toEqual([]);
    expect(h.noisy()).toEqual([]);
    h.sessions.get('old-watch')!.live = true;
    await h.pass(2 * MINUTE);
    expect(h.prompts).toHaveLength(1);
  });
});

describe('an entry the start-up pass ended without a session', () => {
  it('takes the bound session at the next look: nothing created, counted or logged', async () => {
    const h = harness(SINGLE, ['watch']);
    h.add({ id: 'kept', branch: 'ops/watch' });
    h.bindings.set('session:watch', { kind: 'session', key: 'watch', resourceId: 'kept', createdAt: '' });
    expect(h.keeper.isManagedSession('kept')).toBe(false);
    await h.pass(MINUTE);
    expect(h.keeper.isManagedSession('kept')).toBe(true);
    expect(h.prompts).toEqual([]);
    expect(h.events('managed_session_recreated')).toEqual([]);
    expect(h.broadcasts).toEqual([{ sessionId: 'kept', recorded: 'watch' }]);
    for (let i = 0; i < 2; i += 1) {
      h.destroy(h.id());
      await h.pass(5 * SECOND);
    }
    expect(h.prompts).toHaveLength(2);
  });

  it('creates the session at the next look when there is none', async () => {
    const h = harness(SINGLE, ['watch']);
    await h.pass(MINUTE);
    expect(h.prompts).toEqual(['CREATE TEXT']);
    expect(h.events('managed_session_recreated')).toMatchObject([{ key: 'watch', decision: 'create' }]);
    expect(h.keeper.isManagedSession(h.id())).toBe(true);
  });

  it('takes the bound session of a child also while its parent has none', async () => {
    const h = harness(FAMILY, ['watch', 'helper']);
    h.world.repository = true;
    h.world.create = 'fails';
    h.add({ id: 'child', branch: 'ops/helper' });
    h.bindings.set('session:helper', { kind: 'session', key: 'helper', resourceId: 'child', createdAt: '' });
    await h.pass(MINUTE);
    expect(h.keeper.isManagedSession('child')).toBe(true);
  });
});

describe('a child session that is taken, not created', () => {
  it.each(['bound', 'found on its branch'])('is pointed at its parent when %s with a dead parent link', async (how) => {
    const h = harness(FAMILY, ['helper']);
    h.add({ id: 'child', branch: 'ops/helper', parentSessionId: 'dead', parentWorkerId: 'dead-w0' });
    if (how === 'bound') h.bindings.set('session:helper', { kind: 'session', key: 'helper', resourceId: 'child', createdAt: '' });
    await h.pass(MINUTE);
    expect(h.prompts).toEqual([]);
    expect(h.sessions.get('child')).toMatchObject({ parentSessionId: 'old-watch', parentWorkerId: 'old-watch-w0' });
    expect(h.messages).toEqual(['child']);
    expect(h.events('managed_child_relinked')).toMatchObject([{ key: 'helper', previousParentSessionId: 'dead' }]);
  });

  it('says so when the link cannot be written', async () => {
    const h = harness(FAMILY, ['helper']);
    h.add({ id: 'child', branch: 'ops/helper', parentSessionId: 'dead', parentWorkerId: 'dead-w0' });
    h.world.linkFails = true;
    await h.pass(MINUTE);
    expect(h.events('managed_child_link_not_updated')).toMatchObject([{ key: 'helper', sessionId: 'child' }]);
    expect(h.keeper.record('helper')?.parentLinkNotUpdated).toBe(true);
  });
});

describe('a deleted session and the clients', () => {
  it('is not managed under its old id, and is under the new one before the clients get it', async () => {
    const h = harness();
    h.destroy('old-watch');
    expect(h.keeper.isManagedSession('old-watch')).toBe(false);
    await h.pass(5 * SECOND);
    expect(h.keeper.isManagedSession('old-watch')).toBe(false);
    expect(h.keeper.isManagedSession(h.id())).toBe(true);
    expect(h.broadcasts).toEqual([{ sessionId: h.id(), recorded: 'watch' }]);
  });
});

describe('what changed while an attempt was reading', () => {
  it('creates nothing after the keeper stopped', async () => {
    const h = harness();
    h.world.duringLookup = () => h.keeper.stop();
    h.destroy(h.id());
    await h.pass(2 * MINUTE);
    expect(h.prompts).toEqual([]);
  });

  it('waits for a worktree deletion that began meanwhile', async () => {
    const h = harness();
    h.world.duringLookup = () => {
      h.world.deletingWorktree = true;
    };
    h.destroy(h.id());
    await h.pass(2 * MINUTE);
    expect(h.prompts).toEqual([]);
    expect(h.noisy()).toEqual([]);
    h.world.deletingWorktree = false;
    await h.pass(5 * SECOND);
    expect(h.prompts).toHaveLength(1);
  });

  it.each([
    ['paused', (h: ReturnType<typeof harness>) => void h.world.untouchable.add('old-watch')],
    ['deleted', (h: ReturnType<typeof harness>) => h.keeper.forgetSession('old-watch')],
  ])('creates no child under a parent that was %s meanwhile, and logs nothing', async (_name, change) => {
    const h = harness(FAMILY);
    h.world.duringLookup = () => change(h);
    h.destroy('old-helper');
    await h.pass(5 * SECOND);
    expect(h.prompts).toEqual([]);
    expect(h.noisy()).toEqual([]);
  });
});

describe('telling a person about a managed session', () => {
  function listening(...args: Parameters<typeof harness>) {
    const h = harness(...args);
    const troubles: KeeperTrouble[] = [];
    h.keeper.onTrouble((trouble) => void troubles.push(trouble));
    return { ...h, troubles };
  }

  /** Two creations, then a third deletion that the limit refuses. */
  async function exhaust(h: ReturnType<typeof harness>) {
    for (let n = 0; n < 3; n += 1) {
      h.destroy(h.id());
      await h.pass(10 * SECOND);
    }
  }

  it('says the session is still missing at 20 minutes, not a second before, and once', async () => {
    const h = listening();
    h.world.create = 'fails';
    h.destroy('old-watch');
    await h.pass(20 * MINUTE - SECOND);
    expect(h.troubles).toEqual([]);

    await h.pass(SECOND);
    expect(h.troubles).toEqual([{ kind: 'session-still-missing', key: 'watch', previousSessionId: 'old-watch' }]);
    await h.pass(40 * MINUTE);
    expect(h.troubles).toHaveLength(1);
  });

  it('counts from the start for an entry that never had a session', async () => {
    const h = listening(SINGLE, ['watch']);
    h.world.repository = false;
    await h.pass(20 * MINUTE);

    expect(h.troubles).toEqual([{ kind: 'session-still-missing', key: 'watch', previousSessionId: undefined }]);
  });

  it('says nothing when the entry takes a session first, and counts anew from the next deletion', async () => {
    const h = listening();
    h.destroy('old-watch');
    await h.pass(30 * MINUTE);
    expect(h.troubles).toEqual([]);

    h.world.create = 'fails';
    h.destroy(h.id());
    await h.pass(20 * MINUTE - SECOND);
    expect(h.troubles).toEqual([]);
    await h.pass(SECOND);
    expect(h.troubles.map((t) => t.kind)).toEqual(['session-still-missing']);
  });

  it('a creation given up within 20 minutes is told as that only', async () => {
    const h = listening();
    await exhaust(h);
    await h.pass(30 * MINUTE);

    expect(h.troubles).toEqual([{ kind: 'session-not-created', key: 'watch', previousSessionId: expect.any(String) }]);
  });

  it('a child whose parent has no session is not told, and its 20 minutes start over', async () => {
    const h = listening(FAMILY);
    h.world.create = 'fails';
    h.destroy('old-watch');
    h.destroy('old-helper');
    await h.pass(20 * MINUTE);
    expect(h.troubles.map((t) => t.key)).toEqual(['watch']);

    h.world.create = 'ok';
    h.add({ id: 'later', branch: 'ops/watch' });
    // The parent is adopted at its next retry; the child cannot be made on a parent that is held.
    h.world.untouchable.add('later');
    await h.pass(20 * MINUTE - SECOND);
    expect(h.id()).toBe('later');
    expect(h.troubles).toHaveLength(1);
    await h.pass(SECOND);
    expect(h.troubles.map((t) => t.key)).toEqual(['watch', 'helper']);
  });

  it('says nothing after the keeper stopped', async () => {
    const h = listening();
    h.world.create = 'fails';
    h.destroy('old-watch');
    h.keeper.stop();
    await h.pass(30 * MINUTE);

    expect(h.troubles).toEqual([]);
  });

  it('a throwing listener leaves the give-up as it is', async () => {
    const h = harness();
    h.keeper.onTrouble(() => {
      throw new TypeError('no');
    });
    await exhaust(h);

    expect(h.keeper.record('watch')?.sessionGaveUp).toBe(true);
    expect(h.events('managed_session_recreate_gave_up')).toHaveLength(1);
    expect(h.prompts).toHaveLength(2);
  });

  it('reports a child link that could not be written once, until the entry takes a session', async () => {
    const h = listening(FAMILY);
    h.world.linkFails = true;
    h.destroy('old-watch');
    await h.pass(10 * SECOND);
    const first = h.id();
    h.destroy(first);
    await h.pass(10 * SECOND);

    expect(h.events('managed_child_link_not_updated')).toHaveLength(2);
    expect(h.troubles).toEqual([{ kind: 'child-link', key: 'helper', sessionId: 'old-helper', parentSessionId: first }]);
  });
});
