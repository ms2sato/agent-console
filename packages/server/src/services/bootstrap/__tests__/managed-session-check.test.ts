/**
 * The keeper's periodic check: a real keeper and a real TimerManager over a fake timer store, with a fake
 * session world and fake bindings. Spec: docs/design/bootstrap-config.md, "Keeping managed sessions
 * running".
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { CreateWorkerParams, Repository, Worker } from '@agent-console/shared';
import { ServerStoppingError, SessionDeletingError, SessionPausingError } from '../../../lib/errors.js';
import type { BootstrapBinding } from '../../../repositories/bootstrap-binding-repository.js';
import type { TimerRepository } from '../../../repositories/timer-repository.js';
import type { WorkerNotificationResult } from '../../session-manager.js';
import { MAX_TIMERS_PER_SESSION, TimerManager } from '../../timer-manager.js';
import { bootstrapEntryPlans, type BootstrapEntryPlan } from '../apply-sessions.js';
import type { BootstrapHandoff } from '../apply.js';
import type { BootstrapTimerEntry } from '../config.js';
import { ManagedSessionCheck } from '../managed-session-check.js';
import {
  ManagedSessionKeeper,
  type ManagedSessionRecord,
  type ManagedSessionState,
  type KeeperTrouble,
} from '../managed-session-keeper.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NOW = 1_800_000_000_000;

const TICK: BootstrapTimerEntry = { key: 'tick', intervalSeconds: 3600, action: 'ACTION TEXT' };

type FakeWorkerType = Exclude<Worker['type'], 'file-viewer'>;

function buildWorker(id: string, type: FakeWorkerType, createdAt: string): Worker {
  const base = { id, name: id, createdAt };
  switch (type) {
    case 'agent':
      return { ...base, type, agentId: 'claude-code', activated: true };
    case 'terminal':
      return { ...base, type, activated: true };
    case 'git-diff':
      return { ...base, type, baseCommit: 'abc' };
    case 'embedded-agent':
      return {
        ...base,
        type,
        embeddedAgentId: 'emb-1',
        activated: true,
        autoCompaction: true,
        reasoningEffort: null,
        hasParameterOverride: false,
      };
  }
}

const REPOSITORY: Repository = {
  id: 'repo-1',
  name: 'app',
  path: '/repos/app',
  createdAt: '2027-01-01T00:00:00.000Z',
  orchestratorSessionIds: [],
  clonedSourceRepoPath: null,
};

interface Line {
  level: 'info' | 'warn' | 'error' | 'debug';
  fields: Record<string, unknown>;
}

interface Options {
  onRestart?: string;
  timers?: BootstrapTimerEntry[];
  agent?: string;
  model?: string;
}

function harness(options: Options = { onRestart: 'PROMPT TEXT' }) {
  const lines: Line[] = [];
  const record = (level: Line['level']) => (fields: unknown) => void lines.push({ level, fields: fields as Line['fields'] });
  const logger = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  let clock = NOW;
  let made = 0;
  const worker = (id: string, type: FakeWorkerType = 'agent', age = 0): Worker =>
    buildWorker(id, type, new Date(clock - age).toISOString());
  const world = {
    state: 'touchable' as ManagedSessionState,
    workers: [worker('w1')],
    repository: true,
    embedded: false,
    resolves: true,
    attached: false,
    liveFails: false,
    bindingsFail: false,
    find: async () => {},
    create: async (_params: CreateWorkerParams): Promise<void> => {},
    activate: async (): Promise<void> => {},
    notice: async (): Promise<WorkerNotificationResult> => ({ ok: true }),
  };
  const created: CreateWorkerParams[] = [];
  const requestedAgents: (string | undefined)[] = [];
  const restores: string[] = [];
  const steps: string[] = [];
  const notices: unknown[][] = [];
  const bindings = new Map<string, BootstrapBinding>();
  const timerStore: TimerRepository = {
    save: async () => {},
    delete: async () => {},
    deleteBySessionId: async () => 0,
    findAll: async () => [],
  };
  const timers = new TimerManager(() => {}, timerStore);

  const records: ManagedSessionRecord[] = [
    { key: 'watch', sessionId: 's1', ...(options.onRestart !== undefined ? { onRestart: options.onRestart } : {}) },
  ];
  const keeper = new ManagedSessionKeeper(records, {
    sessions: {
      managedStartState: () => 'running',
      restoreWorker: async (sessionId, workerId) => {
        restores.push(`${sessionId}/${workerId}`);
        return { success: false, errorCode: 'ACTIVATION_FAILED', message: '' };
      },
      sessionExists: async () => true,
    },
    notices: {
      deliverRestartNotice: (sessionId, workerId, key, prompt, cause) => {
        notices.push([sessionId, workerId, key, prompt, cause]);
        return world.notice();
      },
    },
    logger,
  });
  const plan: BootstrapEntryPlan = {
    key: 'watch',
    repository: 'app',
    orchestrator: false,
    repositoryId: 'repo-1',
    entry: {
      key: 'watch',
      branch: 'ops/watch',
      timers: options.timers ?? [],
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    } as BootstrapEntryPlan['entry'],
  };
  const check = new ManagedSessionCheck({
    keeper,
    entries: new Map([['watch', plan]]),
    ports: {
      bindings: {
        find: async (_kind, key) => {
          await world.find();
          if (world.bindingsFail) throw new TypeError('store unavailable');
          return bindings.get(key) ?? null;
        },
        findByResource: async () => null,
        list: async () => [],
        create: async ({ kind, key, resourceId, now }) => {
          const binding = { kind, key, resourceId, createdAt: now };
          bindings.set(key, binding);
          return binding;
        },
        repoint: async (kind, key, resourceId) => {
          if (!bindings.has(key)) return false;
          bindings.set(key, { kind, key, resourceId, createdAt: '' });
          return true;
        },
      },
      timers,
      now: () => new Date(clock),
      resolveAgent: (agent) => {
        requestedAgents.push(agent);
        if (!world.resolves) return { ok: false };
        return world.embedded
          ? { ok: true, embeddedAgentId: 'emb-1' }
          : { ok: true, agentId: agent ?? 'claude-code' };
      },
      repositories: { getRepository: () => (world.repository ? REPOSITORY : undefined) },
      sessions: {
        getLiveSession: (sessionId) => {
          if (world.liveFails) throw new TypeError('cannot read');
          return { id: sessionId, workers: [...world.workers] };
        },
        activateEmbeddedAgentWorker: (_sessionId, workerId) => {
          steps.push(`activate:${workerId}`);
          return world.activate();
        },
        initialPromptAttached: () => world.attached,
        sessionExists: async () => true,
      },
    },
    sessions: {
      managedSessionState: () => world.state,
      createWorker: async (_sessionId, params) => {
        created.push(params);
        steps.push('create');
        await world.create(params);
        const next = worker(`made-${(made += 1)}`, params.type === 'embedded-agent' ? 'embedded-agent' : 'agent');
        world.workers.push(next);
        return next;
      },
    },
    logger,
  });
  keeper.onStop(() => check.stop());
  check.start();

  const pass = async (ms: number) => {
    clock += ms;
    jest.advanceTimersByTime(ms);
    await check.whenLooked();
    await keeper.whenIdle();
  };
  /** One period: the look. */
  const look = () => pass(MINUTE);
  /** The wait before the second look, and the repair. */
  const confirm = () => pass(5 * SECOND);
  const cycle = async () => {
    await look();
    await confirm();
  };
  const remove = (id: string) => {
    world.workers = world.workers.filter((candidate) => candidate.id !== id);
  };
  const removeAll = () => {
    world.workers = [];
  };
  const events = (name: string) => lines.filter((line) => line.fields.event === name).map((line) => line.fields);
  const noisy = () => lines.filter((line) => line.level === 'warn' || line.level === 'error');
  const boundTimer = () => timers.getTimer(bindings.get('watch/tick')?.resourceId ?? '');
  const bind = (workerId = 'w1') => {
    const info = timers.createTimer({ sessionId: 's1', workerId, intervalSeconds: 3600, action: 'ACTION TEXT' });
    bindings.set('watch/tick', { kind: 'timer', key: 'watch/tick', resourceId: info.id, createdAt: '' });
    return info.id;
  };
  return {
    keeper, check, world, lines, created, requestedAgents, restores, steps, notices, bindings, timers,
    worker, pass, look, confirm, cycle, remove, removeAll, events, noisy, boundTimer, bind,
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('ManagedSessionCheck: when it looks', () => {
  it('looks once a period and looks again 5 s later before it creates', async () => {
    const h = harness();
    h.removeAll();
    await h.pass(MINUTE - 1);
    await h.pass(1);
    expect(h.created).toEqual([]);
    await h.pass(5 * SECOND - 1);
    expect(h.created).toEqual([]);
    await h.pass(1);
    expect(h.created).toHaveLength(1);
  });

  it('does not run a look again while the one before is still running', async () => {
    const h = harness({ timers: [TICK] });
    const slow = Promise.withResolvers<void>();
    let reads = 0;
    h.world.find = () => {
      reads += 1;
      return slow.promise;
    };
    jest.advanceTimersByTime(MINUTE);
    jest.advanceTimersByTime(MINUTE);
    jest.advanceTimersByTime(MINUTE);
    expect(reads).toBe(1);
    slow.resolve();
    await h.check.whenLooked();
  });

  it('makes no look and no second look after the keeper stopped', async () => {
    const h = harness();
    h.removeAll();
    await h.look();
    h.keeper.stop();
    // Neither the period nor the second look is left waiting.
    expect(jest.getTimerCount()).toBe(0);
    await h.confirm();
    await h.cycle();
    expect(h.created).toEqual([]);
  });

  it('repairs nothing and counts nothing when a read fails', async () => {
    const h = harness({ timers: [TICK] });
    h.bind();
    h.removeAll();
    h.world.liveFails = true;
    await h.cycle();
    expect(h.created).toEqual([]);
    expect(h.keeper.recreationOf('s1')).toEqual({ count: 0, gaveUp: null });
    expect(h.noisy()).toEqual([]);
  });

  it('repairs nothing of a record that has no session', async () => {
    const h = harness({ timers: [TICK] });
    h.keeper.record('watch')!.sessionId = undefined;
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toEqual([]);
    expect(h.noisy()).toEqual([]);
  });

  it('creates no timer when its binding cannot be read', async () => {
    const h = harness({ timers: [TICK] });
    h.world.bindingsFail = true;
    await h.cycle();
    await h.cycle();
    expect(h.timers.listTimers('s1')).toEqual([]);
    expect(h.noisy()).toEqual([]);
  });

  it('never starts an agent whose worker exists, also after a give-up', async () => {
    const h = harness();
    h.keeper.handleExit({
      sessionId: 's1',
      workerId: 'w1',
      exit: {
        typedInitialPrompt: false,
        exitCode: 127,
        signal: null,
        exitedAt: NOW,
        uptimeMs: SECOND,
        lastHumanInputAt: null,
      },
    });
    await h.cycle();
    await h.cycle();
    await h.cycle();
    expect(h.restores).toEqual([]);
    expect(h.created).toEqual([]);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'gave-up', reason: 'cannot-run' });
  });
});

describe('ManagedSessionCheck: what holds a session', () => {
  it.each(['not-now', 'not-loaded'] as const)('leaves a session that is %s alone, with no line', async (state) => {
    const h = harness({ timers: [TICK] });
    h.removeAll();
    h.world.state = state;
    await h.cycle();
    expect(h.created).toEqual([]);
    expect(h.timers.listTimers('s1')).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('does nothing when the session is paused between the look and the second look', async () => {
    const h = harness({ timers: [TICK] });
    h.removeAll();
    await h.look();
    h.world.state = 'not-now';
    await h.confirm();
    expect(h.created).toEqual([]);
    expect(h.timers.listTimers('s1')).toEqual([]);
    expect(h.keeper.recreationOf('s1')?.count).toBe(0);
  });

  it('does nothing when the worker is back at the second look', async () => {
    const h = harness();
    h.removeAll();
    await h.look();
    h.world.workers = [h.worker('added')];
    await h.confirm();
    expect(h.created).toEqual([]);
  });

  it('creates no timer when a pause begins while the worker is created', async () => {
    const h = harness({ timers: [TICK] });
    h.removeAll();
    h.world.create = async () => {
      h.world.state = 'not-now';
    };
    await h.cycle();
    expect(h.created).toHaveLength(1);
    expect(h.timers.listTimers('s1')).toEqual([]);
  });

  /** Take the session during the `nth` binding read, counted from now. */
  const holdDuringRead = (h: ReturnType<typeof harness>, nth: number) => {
    const reads = { count: 0 };
    h.world.find = async () => {
      if ((reads.count += 1) === nth) h.world.state = 'not-now';
    };
    return reads;
  };

  // Measured: fails without the question before the creation.
  it('creates no timer when a pause begins during the binding read of the creation', async () => {
    const h = harness({ timers: [TICK] });
    // Read 1 is the look, 2 the second look, 3 the one right before the creation.
    const reads = holdDuringRead(h, 3);
    await h.cycle();
    expect(reads.count).toBe(3);
    expect(h.timers.listTimers('s1')).toEqual([]);
    expect(h.bindings.size).toBe(0);
    expect(h.lines).toEqual([]);

    h.world.state = 'touchable';
    await h.cycle();
    expect(h.timers.listTimers('s1')).toHaveLength(1);
  });

  // Measured: fails without the question before the deletion.
  it('keeps an orphaned timer when a pause begins during the binding read before its deletion', async () => {
    const h = harness({ timers: [TICK] });
    const old = h.bind('deleted-worker');
    const reads = holdDuringRead(h, 2);
    await h.cycle();
    expect(reads.count).toBe(2);
    expect(h.timers.listTimers('s1')).toMatchObject([{ id: old }]);
    expect(h.lines).toEqual([]);
  });

  it('drops nothing and creates nothing for a deleted session', async () => {
    const h = harness();
    h.removeAll();
    await h.look();
    h.keeper.forgetSession('s1');
    await h.confirm();
    expect(h.created).toEqual([]);
  });
});

describe('ManagedSessionCheck: a deleted worker', () => {
  it('creates one of the entry\'s agent and model, logs ids only and hands over the instruction', async () => {
    const h = harness({ onRestart: 'PROMPT TEXT', model: 'opus' });
    h.removeAll();
    await h.cycle();
    expect(h.created).toEqual([{ type: 'agent', agentId: 'claude-code', model: 'opus' }]);
    expect(h.events('managed_worker_recreated')).toEqual([
      { event: 'managed_worker_recreated', key: 'watch', sessionId: 's1', workerId: 'made-1', attempt: 1 },
    ]);
    expect(h.notices).toEqual([['s1', 'made-1', 'watch', 'PROMPT TEXT', 'agent-recreate']]);
    expect(h.events('agent_worker_restart_notice')).toMatchObject([{ workerId: 'made-1', outcome: 'sent' }]);
    expect(JSON.stringify(h.lines)).not.toContain('PROMPT TEXT');
  });

  it('asks for the agent the entry names, not the default one', async () => {
    const h = harness({ agent: 'configured-agent' });
    h.removeAll();
    await h.cycle();
    expect(h.requestedAgents).toEqual(['configured-agent']);
    expect(h.created).toEqual([{ type: 'agent', agentId: 'configured-agent' }]);
  });

  it.each([undefined, '  '])('hands over nothing when onRestart is %j', async (onRestart) => {
    const h = harness({ onRestart });
    h.removeAll();
    await h.cycle();
    expect(h.created).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });

  it('hands over nothing when the creation attached the initial prompt', async () => {
    const h = harness();
    h.world.attached = true;
    h.removeAll();
    await h.cycle();
    expect(h.notices).toEqual([]);
    expect(h.events('agent_worker_restart_notice')).toMatchObject([{ outcome: 'skipped' }]);
  });

  it('keeps the worker and counts nothing more when the instruction is refused', async () => {
    const h = harness();
    h.world.notice = async () => ({ ok: false, error: 'refused', reason: 'not-found' });
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toHaveLength(1);
    expect(h.keeper.recreationOf('s1')).toEqual({ count: 1, gaveUp: null });
    expect(h.events('agent_worker_restart_notice')).toMatchObject([{ outcome: 'failed' }]);
  });

  it('is missing when only a terminal worker is left', async () => {
    const h = harness();
    h.world.workers = [h.worker('t1', 'terminal'), h.worker('d1', 'git-diff')];
    await h.cycle();
    expect(h.created).toHaveLength(1);
  });

  it.each(['agent', 'embedded-agent'] as const)('is not missing while a %s worker is left', async (type) => {
    const h = harness();
    h.world.workers.push(h.worker('other', type));
    h.remove('w1');
    await h.cycle();
    expect(h.created).toEqual([]);
  });

  it('creates three in a row, then gives up once', async () => {
    const h = harness();
    for (let n = 1; n <= 3; n += 1) {
      h.removeAll();
      await h.cycle();
      expect(h.created).toHaveLength(n);
    }
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toHaveLength(3);
    expect(h.events('managed_worker_recreate_gave_up')).toEqual([
      { event: 'managed_worker_recreate_gave_up', key: 'watch', sessionId: 's1', attempts: 3, reason: 'limit' },
    ]);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'gave-up', reason: 'limit' });
  });

  it('counts a creation that fails, and does not try a fourth', async () => {
    const h = harness();
    h.world.create = async () => {
      throw new Error('spawn failed');
    };
    h.removeAll();
    for (let n = 0; n < 5; n += 1) await h.cycle();
    expect(h.created).toHaveLength(3);
    expect(h.events('managed_worker_recreate_gave_up')).toMatchObject([{ attempts: 3, reason: 'limit' }]);
  });

  it.each([
    ['a pause', new SessionPausingError('s1')],
    ['a deletion', new SessionDeletingError('s1')],
    ['the shutdown', new ServerStoppingError()],
  ])('does not count a creation that %s refuses, and logs nothing', async (_what, error) => {
    const h = harness();
    h.world.create = async () => {
      throw error;
    };
    h.removeAll();
    await h.cycle();
    expect(h.created).toHaveLength(1);
    expect(h.keeper.recreationOf('s1')).toEqual({ count: 0, gaveUp: null });
    expect(h.lines).toEqual([]);
  });

  it.each([
    [10 * MINUTE - SECOND, 1],
    [10 * MINUTE, 0],
  ])('a created worker that has existed %i ms at a look leaves a count of %i', async (age, count) => {
    const h = harness();
    h.removeAll();
    await h.cycle();
    // The next look is 55 s from here: date the worker so that it has `age` at that look.
    h.world.workers = [h.worker('made-1', 'agent', age - 55 * SECOND)];
    await h.pass(55 * SECOND);
    expect(h.keeper.recreationOf('s1')?.count).toBe(count);
  });

  it.each([
    [10 * MINUTE - SECOND, 3],
    [10 * MINUTE, 4],
  ])('after a give-up, a worker a person added that has existed %i ms leaves %i creations', async (age, total) => {
    const h = harness();
    for (let n = 0; n < 4; n += 1) {
      h.removeAll();
      await h.cycle();
    }
    h.world.workers = [h.worker('by-hand', 'agent', age - 55 * SECOND)];
    await h.pass(55 * SECOND);
    h.removeAll();
    await h.pass(MINUTE);
    await h.confirm();
    expect(h.created).toHaveLength(total);
  });

  it('gives up with one error line when the agent no longer resolves', async () => {
    const h = harness({ agent: 'gone' });
    h.world.resolves = false;
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toEqual([]);
    expect(h.noisy()).toEqual([
      {
        level: 'error',
        fields: {
          event: 'managed_worker_recreate_gave_up',
          key: 'watch',
          sessionId: 's1',
          attempts: 0,
          reason: 'agent-unresolved',
        },
      },
    ]);
  });

  it('creates and counts nothing while the repository is not registered, and says so once until it changes', async () => {
    const h = harness();
    h.world.repository = false;
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toEqual([]);
    expect(h.keeper.recreationOf('s1')).toEqual({ count: 0, gaveUp: null });
    const line = {
      event: 'managed_worker_recreate_skipped',
      key: 'watch',
      sessionId: 's1',
      reason: 'repository-not-registered',
    };
    expect(h.noisy()).toEqual([{ level: 'warn', fields: line }]);

    // A worker exists again, and is deleted again: news once more.
    h.world.workers = [h.worker('by-hand')];
    await h.look();
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.events('managed_worker_recreate_skipped')).toEqual([line, line]);
  });

  it('starts a re-created embedded agent after its creation, then hands over the instruction', async () => {
    const h = harness();
    h.world.embedded = true;
    h.removeAll();
    await h.cycle();
    expect(h.created).toEqual([{ type: 'embedded-agent', embeddedAgentId: 'emb-1' }]);
    expect(h.steps).toEqual(['create', 'activate:made-1']);
    expect(h.notices).toHaveLength(1);
  });

  it('keeps an embedded worker whose activation fails', async () => {
    const h = harness();
    h.world.embedded = true;
    h.world.activate = async () => {
      throw new Error('no key');
    };
    h.removeAll();
    await h.cycle();
    await h.cycle();
    expect(h.created).toHaveLength(1);
    expect(h.keeper.recreationOf('s1')?.count).toBe(1);
  });

  it('logs no failure when the shutdown refuses the embedded activation', async () => {
    const h = harness();
    h.world.embedded = true;
    h.world.activate = async () => {
      throw new ServerStoppingError();
    };
    h.removeAll();
    await h.cycle();
    expect(h.noisy()).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('starts and sends nothing when the keeper stops while the worker is created', async () => {
    const h = harness();
    h.world.embedded = true;
    h.world.create = async () => h.keeper.stop();
    h.removeAll();
    await h.cycle();
    expect(h.steps).toEqual(['create']);
    expect(h.notices).toEqual([]);
  });

  it('drops the series of an ended terminal whose worker was deleted', async () => {
    const h = harness();
    h.keeper.handleExit({
      sessionId: 's1',
      workerId: 'w1',
      exit: {
        typedInitialPrompt: false,
        exitCode: 127,
        signal: null,
        exitedAt: NOW,
        uptimeMs: SECOND,
        lastHumanInputAt: null,
      },
    });
    h.removeAll();
    await h.cycle();
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'ok' });
  });
});

describe('ManagedSessionCheck: a deleted config timer', () => {
  it('creates it again for the agent worker and logs ids only', async () => {
    const h = harness({ timers: [TICK] });
    const id = h.bind();
    h.timers.deleteTimer(id);
    await h.cycle();
    expect(h.boundTimer()).toMatchObject({ sessionId: 's1', workerId: 'w1', action: 'ACTION TEXT' });
    expect(h.events('managed_timer_recreated')).toEqual([
      { event: 'managed_timer_recreated', key: 'watch/tick', sessionId: 's1', timerId: h.boundTimer()!.id },
    ]);
  });

  it('leaves a bound timer that exists, whatever the config now says', async () => {
    const h = harness({ timers: [{ key: 'tick', intervalSeconds: 60, action: 'changed' }] });
    const id = h.bind();
    await h.cycle();
    await h.cycle();
    expect(h.timers.listTimers('s1')).toMatchObject([{ id, action: 'ACTION TEXT' }]);
  });

  it('never touches a timer the session made itself', async () => {
    const h = harness({ timers: [TICK] });
    // No binding, and registered for a worker that is gone.
    const own = h.timers.createTimer({ sessionId: 's1', workerId: 'gone', intervalSeconds: 60, action: 'own' });
    await h.cycle();
    expect(h.timers.getTimer(own.id)).toBeDefined();
    expect(h.timers.listTimers('s1')).toHaveLength(2);
  });

  it('brings back the worker and the timer left on the deleted one in the same look', async () => {
    const h = harness({ timers: [TICK] });
    const old = h.bind();
    h.removeAll();
    await h.cycle();
    expect(h.timers.getTimer(old)).toBeUndefined();
    expect(h.boundTimer()).toMatchObject({ workerId: 'made-1' });
    expect(h.timers.listTimers('s1')).toHaveLength(1);
  });

  it('moves a timer of a deleted worker to the agent worker that is left', async () => {
    const h = harness({ timers: [TICK] });
    const old = h.bind('deleted-worker');
    await h.cycle();
    expect(h.timers.getTimer(old)).toBeUndefined();
    expect(h.boundTimer()).toMatchObject({ workerId: 'w1' });
  });

  it('keeps a timer of a deleted worker while there is no worker to create it for', async () => {
    const h = harness({ timers: [TICK] });
    const old = h.bind();
    h.world.resolves = false;
    h.removeAll();
    await h.cycle();
    expect(h.timers.getTimer(old)).toBeDefined();
  });

  it('logs a failure once per change of reason, not once per look', async () => {
    const h = harness({ timers: [TICK] });
    const fillers = Array.from({ length: MAX_TIMERS_PER_SESSION }, () =>
      h.timers.createTimer({ sessionId: 's1', workerId: 'w1', intervalSeconds: 3600, action: 'own' }),
    );
    for (let n = 0; n < 5; n += 1) await h.cycle();
    expect(h.events('managed_timer_recreate_failed')).toEqual([
      {
        event: 'managed_timer_recreate_failed',
        key: 'watch/tick',
        sessionId: 's1',
        reason: 'session already has the maximum number of timers',
      },
    ]);
    // Room again, then full again: the same reason is news.
    h.timers.deleteTimer(fillers[0]!.id);
    await h.cycle();
    h.timers.deleteTimer(h.boundTimer()!.id);
    h.timers.createTimer({ sessionId: 's1', workerId: 'w1', intervalSeconds: 3600, action: 'own' });
    await h.cycle();
    expect(h.events('managed_timer_recreate_failed')).toHaveLength(2);
  });
});

describe('bootstrapEntryPlans', () => {
  it('lists sessions and children, a child inheriting its parent\'s repository', () => {
    const handoff: BootstrapHandoff = {
      dryRun: false,
      repositories: new Map([['app', { decision: 'exists', resourceId: 'repo-1' }]]),
      config: {
        repositories: [],
        inboundWebhooks: [],
        sessions: [
          {
            key: 'parent',
            repository: 'app',
            branch: 'a',
            agent: 'x',
            model: 'm',
            timers: [TICK],
            children: [{ key: 'child', branch: 'b' }],
          },
        ],
      },
    };
    expect([...bootstrapEntryPlans(handoff)]).toMatchObject([
      ['parent', { repository: 'app', repositoryId: 'repo-1', entry: { agent: 'x', model: 'm', timers: [TICK] } }],
      ['child', { repository: 'app', repositoryId: 'repo-1', parentKey: 'parent', entry: { key: 'child', branch: 'b' } }],
    ]);
  });
});

describe('telling a person about a worker that is not created again', () => {
  it('reports the give-up once', async () => {
    const h = harness();
    const troubles: KeeperTrouble[] = [];
    h.keeper.onTrouble((trouble) => void troubles.push(trouble));
    h.world.resolves = false;
    h.removeAll();
    await h.cycle();
    await h.cycle();

    expect(troubles).toEqual([{ kind: 'worker-not-created', key: 'watch', sessionId: 's1', reason: 'agent-unresolved' }]);
  });
});
