/**
 * The bootstrap's session pass: real SQLite bindings, a real TimerManager over a fake timer store, a fake
 * session world (what exists, what is running, what `createSession` would make) and a capturing logger.
 * Spec: docs/design/bootstrap-config.md.
 *
 * Every test that guards a rule names the branch it guards; the mutation measured for each is recorded in
 * the pull request, by test name.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Repository } from '@agent-console/shared';
import type { Database } from '../../../database/schema.js';
import { initializeDatabase } from '../../../database/connection.js';
import type {
  BootstrapBinding,
  BootstrapBindingKind,
  BootstrapBindingRepository,
} from '../../../repositories/bootstrap-binding-repository.js';
import { SqliteBootstrapBindingRepository } from '../../../repositories/sqlite-bootstrap-binding-repository.js';
import type { TimerRecord, TimerRepository } from '../../../repositories/timer-repository.js';
import { MAX_TIMERS_PER_SESSION, TimerManager } from '../../timer-manager.js';
import type { BootstrapHandoff } from '../apply.js';
import {
  applyTimer,
  runBootstrapSessions,
  type BootstrapCreateSessionInput,
  type BootstrapSessionDeps,
} from '../apply-sessions.js';
import { loadBootstrapConfig } from '../config.js';
import type { BootstrapLogger } from '../report.js';

const REPO_ID = 'repo-1';
const OTHER_REPO_ID = 'repo-2';
const FIXED_NOW = new Date('2026-12-20T10:00:00.000Z');
const LEFTOVER_REASON =
  'a branch with this name already exists and no session uses it; delete the leftover branch and restart';
const PROMPT = 'PROMPT-TEXT-MUST-NOT-BE-LOGGED';
const ACTION = 'ACTION-TEXT-MUST-NOT-BE-LOGGED';
const RESTART = 'RESTART-TEXT-MUST-NOT-BE-LOGGED';

interface LogLine {
  level: 'info' | 'warn' | 'error';
  obj: Record<string, unknown>;
  msg: string;
}

interface FakeSession {
  id: string;
  repositoryId: string;
  branch: string;
  live: boolean;
  workers: Array<{ id: string; type: string }>;
  parentSessionId?: string;
  parentWorkerId?: string;
}

/** The part of the server the pass touches: sessions that exist, branches that exist, what gets created. */
class FakeWorld {
  /** Workers whose current activation attached the session's initial prompt. */
  attachedInitialPrompts = new Set<string>();
  sessions = new Map<string, FakeSession>();
  branches = new Set<string>();
  created: BootstrapCreateSessionInput[] = [];
  orchestratorMarks: Array<{ repositoryId: string; sessionId: string }> = [];
  failCreate = false;
  failMark = false;
  failActivation = false;
  activations: Array<{ sessionId: string; workerId: string }> = [];
  /** Called inside the mark step, so a test can look at what exists at that moment. */
  onMark: (() => Promise<void>) | null = null;
  /** Old worktrees by branch: where a session of that branch can continue. `blocked` stands for any refusal. */
  worktrees = new Map<string, { path: string; blocked?: boolean }>();
  /** Workers a newly created session gets; the default is one agent worker. */
  newSessionWorkers: Array<{ type: string }> = [{ type: 'agent' }];
  private counter = 0;
  /** What was done to sessions, in order: `link:`, `message:`, `restart:` and the session id. */
  events: string[] = [];
  messages: Array<{ fromSessionId: string; toSessionId: string; toWorkerId: string; content: string }> = [];
  messageResult: 'sent' | 'paused' | 'refused' | 'throw' = 'sent';
  /** Session ids whose existence cannot be read. */
  failExistsFor = new Set<string>();
  failLinkWrite = false;
  /** Called inside the message step, so a test can look at what is stored at that moment. */
  onMessage: ((toSessionId: string) => void) | null = null;
  /** Every restart notice, in order. */
  notices: Array<{ sessionId: string; workerId: string; sessionKey: string; prompt: string }> = [];
  /** `refused`: `ok: false`; `throw`; `queued` and `deferred`: recorded, to be delivered later. */
  noticeResult: 'sent' | 'queued' | 'paused' | 'held' | 'refused' | 'throw' = 'sent';
  /** Sessions whose notice throws, whatever `noticeResult` says. */
  failNoticeFor = new Set<string>();
  /** Called inside the notice step, so a test can look at what exists at that moment. */
  onNotice: (() => void) | null = null;

  deps(
    bindings: BootstrapBindingRepository,
    timers: TimerManager,
  ): BootstrapSessionDeps {
    return {
      bindings,
      repositories: {
        getRepository: (id) =>
          id === REPO_ID || id === OTHER_REPO_ID
            ? ({
                id,
                name: id,
                path: id === REPO_ID ? '/srv/app' : '/srv/lib',
                setupCommand: null,
                defaultAgentId: null,
                orchestratorSessionIds: this.orchestratorMarks.filter((m) => m.repositoryId === id).map((m) => m.sessionId),
              } as unknown as Repository)
            : undefined,
        addOrchestratorSession: async (repositoryId, sessionId) => {
          await this.onMark?.();
          if (this.failMark) throw new Error('mark refused');
          this.orchestratorMarks.push({ repositoryId, sessionId });
        },
      },
      sessions: {
        sessionExists: async (id) => {
          if (this.failExistsFor.has(id)) throw new TypeError('store unavailable');
          return this.sessions.has(id);
        },
        findSession: async (id) => {
          const s = this.sessions.get(id);
          return s === undefined ? undefined : ({ ...s, type: 'worktree', worktreeId: s.branch } as never);
        },
        setParentLink: async (id, link) => {
          const s = this.sessions.get(id);
          if (s === undefined || this.failLinkWrite) return false;
          Object.assign(s, link);
          this.events.push(`link:${id}`);
          return true;
        },
        findIdsByBranch: async (repositoryId, branch) =>
          [...this.sessions.values()].filter((s) => s.repositoryId === repositoryId && s.branch === branch).map((s) => s.id),
        initialPromptAttached: (_sessionId, workerId) => this.attachedInitialPrompts.has(workerId),
        activateEmbeddedAgentWorker: async (sessionId, workerId) => {
          this.activations.push({ sessionId, workerId });
          if (this.failActivation) throw new Error('ACTIVATION-ERROR-TEXT');
        },
        getLiveSession: (id) => {
          const s = this.sessions.get(id);
          return s !== undefined && s.live ? ({ id: s.id, workers: s.workers } as never) : undefined;
        },
      },
      sendSessionMessage: async ({ from, toSessionId, toWorkerId, content }) => {
        this.events.push(`message:${toSessionId}`);
        this.messages.push({ fromSessionId: from.id, toSessionId, toWorkerId, content });
        this.onMessage?.(toSessionId);
        if (this.messageResult === 'throw') throw new TypeError(`cannot send ${content}`);
        if (this.messageResult === 'refused') return { ok: false, error: 'refused', reason: 'pty-inactive' };
        return this.messageResult === 'sent' ? { ok: true } : { ok: true, deferred: 'paused' };
      },
      notices: {
        deliverRestartNotice: async (sessionId, workerId, sessionKey, prompt) => {
          this.notices.push({ sessionId, workerId, sessionKey, prompt });
          this.events.push(`restart:${sessionId}`);
          this.onNotice?.();
          if (this.noticeResult === 'throw' || this.failNoticeFor.has(sessionId)) {
            throw new TypeError(`cannot notify about ${prompt}`);
          }
          if (this.noticeResult === 'refused') return { ok: false, error: 'refused', reason: 'pty-inactive' };
          if (this.noticeResult === 'queued') return { ok: true, queued: true };
          return this.noticeResult === 'sent' ? { ok: true } : { ok: true, deferred: this.noticeResult };
        },
      },
      branchExists: async (_repoPath, branch) => this.branches.has(branch),
      locateOldWork: async (_repository, branch) => {
        const worktree = this.worktrees.get(branch);
        if (worktree !== undefined) return worktree.blocked === true ? { kind: 'blocked' } : { kind: 'worktree', path: worktree.path };
        return this.branches.has(branch) ? { kind: 'branch' } : { kind: 'none' };
      },
      resolveAgent: (agentId) => {
        if (agentId === undefined) return { ok: true, agentId: 'claude-code' };
        if (agentId === 'unknown-agent') return { ok: false };
        if (agentId.startsWith('embedded-')) return { ok: true, embeddedAgentId: agentId };
        return { ok: true, agentId };
      },
      createSession: async (input) => {
        this.created.push(input);
        if (this.failCreate) return { ok: false };
        const id = `session-${++this.counter}`;
        this.addSession({
          id,
          repositoryId: input.repositoryId,
          branch: input.branch,
          live: true,
          workers: this.newSessionWorkers.map((w, i) => ({ id: `${id}-w${i}`, type: w.type })),
          ...(input.parent !== undefined
            ? { parentSessionId: input.parent.sessionId, parentWorkerId: input.parent.workerId }
            : {}),
        });
        this.branches.add(input.branch);
        return { ok: true, sessionId: id };
      },
      timers,
      now: () => FIXED_NOW,
    };
  }

  addSession(s: Partial<FakeSession> & { id: string; branch: string }): FakeSession {
    const full: FakeSession = {
      repositoryId: REPO_ID,
      live: true,
      workers: [{ id: `${s.id}-w0`, type: 'agent' }],
      ...s,
    };
    this.sessions.set(full.id, full);
    return full;
  }
}

/** A timer store in memory whose save can be made to fail. */
class FakeTimerStore implements TimerRepository {
  rows = new Map<string, TimerRecord>();
  failSave = false;
  failDelete = false;
  /** When set, `save` does not settle until `releaseSave()` is called. */
  private gate: Promise<void> | null = null;
  private release: (() => void) | null = null;
  saveStarted = 0;
  holdSaves(): void {
    this.gate = new Promise<void>((resolve) => (this.release = resolve));
  }
  releaseSave(): void {
    this.release?.();
    this.gate = null;
  }
  async save(record: TimerRecord): Promise<void> {
    this.saveStarted += 1;
    if (this.gate) await this.gate;
    if (this.failSave) throw new Error('disk full');
    this.rows.set(record.id, record);
  }
  async delete(id: string): Promise<void> {
    if (this.failDelete) throw new Error('disk full');
    this.rows.delete(id);
  }
  async deleteBySessionId(sessionId: string): Promise<number> {
    let n = 0;
    for (const [id, r] of this.rows) if (r.sessionId === sessionId) (this.rows.delete(id), (n += 1));
    return n;
  }
  async findAll(): Promise<TimerRecord[]> {
    return [...this.rows.values()];
  }
}

/** Bindings whose `create` can be made to fail for one kind. */
class FlakyBindings implements BootstrapBindingRepository {
  failCreateFor: BootstrapBindingKind | null = null;
  constructor(private inner: SqliteBootstrapBindingRepository) {}
  find(kind: BootstrapBindingKind, key: string) {
    return this.inner.find(kind, key);
  }
  findByResource(kind: BootstrapBindingKind, resourceId: string) {
    return this.inner.findByResource(kind, resourceId);
  }
  list(kind: BootstrapBindingKind) {
    return this.inner.list(kind);
  }
  async create(params: { kind: BootstrapBindingKind; key: string; resourceId: string; now: string }): Promise<BootstrapBinding> {
    if (this.failCreateFor === params.kind) throw new Error('binding store unavailable');
    return this.inner.create(params);
  }
  repoint(kind: BootstrapBindingKind, key: string, resourceId: string) {
    return this.inner.repoint(kind, key, resourceId);
  }
}

type SessionYaml = Record<string, unknown>;

function session(over: SessionYaml = {}): SessionYaml {
  return { key: 'watch', repository: 'app', branch: 'ops/watch', ...over };
}

describe('runBootstrapSessions', () => {
  let db: Kysely<Database>;
  let world: FakeWorld;
  let store: FakeTimerStore;
  let timers: TimerManager;
  let bindings: FlakyBindings;
  let logs: LogLine[];
  /** Every line of every `run` in the test, for assertions that must hold over the whole test. */
  let allLogs: LogLine[];

  const logger: BootstrapLogger = {
    info: (obj, msg) => void logs.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj, msg) => void logs.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => void logs.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };

  /** A handoff the way the repositories pass leaves it, built from a real parsed config. */
  async function handoffFor(
    sessions: SessionYaml[],
    opts: { dryRun?: boolean; repository?: { decision: 'exists' | 'create' | 'failed'; resourceId?: string } } = {},
  ): Promise<BootstrapHandoff> {
    const text = JSON.stringify({ version: 1, repositories: [{ key: 'app', path: '/srv/app' }, { key: 'lib', path: '/srv/lib' }], sessions });
    const loaded = await loadBootstrapConfig('/cfg.yaml', async () => text);
    if (!loaded.ok) throw new Error(`fixture config rejected: ${loaded.reason}`);
    const repository = opts.repository ?? { decision: 'exists', resourceId: REPO_ID };
    return {
      config: loaded.config,
      dryRun: opts.dryRun ?? false,
      repositories: new Map([['app', repository], ['lib', { decision: 'exists' as const, resourceId: OTHER_REPO_ID }]]),
    };
  }

  async function run(
    sessions: SessionYaml[],
    opts: { dryRun?: boolean; multiUser?: boolean; repository?: { decision: 'exists' | 'create' | 'failed'; resourceId?: string } } = {},
  ) {
    logs = [];
    const managed = await runBootstrapSessions({
      handoff: await handoffFor(sessions, opts),
      multiUser: opts.multiUser ?? false,
      deps: world.deps(bindings, timers),
      logger,
    });
    allLogs.push(...logs);
    return managed;
  }

  const lines = (msg: string) => logs.filter((l) => l.msg === msg);
  const entryLine = (msg: string, key: string) => lines(msg).find((l) => l.obj.key === key);
  const countRows = async (table: 'bootstrap_bindings') => (await db.selectFrom(table).selectAll().execute()).length;
  const bindingOf = (kind: BootstrapBindingKind, key: string) => bindings.find(kind, key);

  beforeEach(async () => {
    db = await initializeDatabase(':memory:');
    world = new FakeWorld();
    store = new FakeTimerStore();
    timers = new TimerManager(() => {}, store);
    bindings = new FlakyBindings(new SqliteBootstrapBindingRepository(db));
    allLogs = [];
  });

  afterEach(async () => {
    timers.disposeAll();
    await db.destroy();
  });

  describe('the timer step on its own', () => {
    it('applyTimer under a dry run says a missing timer would be created, and creates and binds nothing', async () => {
      const live = world.addSession({ id: 'by-hand', branch: 'ops/watch' });

      const outcome = await applyTimer(
        { key: 'watch' },
        { decision: 'exists', resourceId: live.id },
        { key: 'tick', intervalSeconds: 60, action: ACTION },
        { deps: world.deps(bindings, timers), dryRun: true, logger },
      );

      expect(outcome).toMatchObject({ kind: 'timer', key: 'watch/tick', decision: 'create' });
      expect(timers.listTimers(live.id)).toEqual([]);
      expect(store.saveStarted).toBe(0);
      expect(await bindingOf('timer', 'watch/tick')).toBeNull();
    });
  });

  describe('sessions', () => {
    it('a missing session is created with its entry fields and its first prompt, then bound', async () => {
      await run([
        session({
          baseBranch: 'develop',
          title: 'Watch',
          agent: 'my-agent',
          model: 'opus',
          prompts: { onCreate: PROMPT },
        }),
      ]);

      expect(world.created).toEqual([
        {
          repositoryId: REPO_ID,
          repoPath: '/srv/app',
          setupCommand: null,
          branch: 'ops/watch',
          baseBranch: 'develop',
          title: 'Watch',
          agentId: 'my-agent',
          model: 'opus',
          initialPrompt: PROMPT,
        },
      ]);
      const binding = await bindingOf('session', 'watch');
      expect(binding?.resourceId).toBe('session-1');
      expect(entryLine('Bootstrap: created', 'watch')?.obj.resourceId).toBe('session-1');
    });

    it('an embedded agent entry is passed as an embedded agent id, and the default agent when none is named', async () => {
      await run([session({ key: 'a', branch: 'b/a', agent: 'embedded-x' }), session({ key: 'b', branch: 'b/b' })]);

      expect(world.created[0]).toMatchObject({ embeddedAgentId: 'embedded-x' });
      expect(world.created[0]!.agentId).toBeUndefined();
      expect(world.created[1]).toMatchObject({ agentId: 'claude-code' });
    });

    it('a second run finds the bound session, creates nothing and sends no second prompt', async () => {
      await run([session({ prompts: { onCreate: PROMPT } })]);
      expect(world.created).toHaveLength(1);

      await run([session({ prompts: { onCreate: PROMPT } })]);

      expect(world.created).toHaveLength(1);
      expect(entryLine('Bootstrap: exists', 'watch')?.obj.resourceId).toBe('session-1');
    });

    it('a bound session that is not running (paused or orphaned) is left alone: not resumed, not prompted, not created again', async () => {
      await run([session({ prompts: { onCreate: PROMPT } })]);
      world.sessions.get('session-1')!.live = false;
      world.sessions.get('session-1')!.workers = [];

      await run([session({ prompts: { onCreate: PROMPT } })]);

      expect(world.created).toHaveLength(1);
      expect(lines('Bootstrap: exists')).toHaveLength(1);
      expect(lines('Bootstrap: recreated')).toEqual([]);
    });

    it('a session found by repository and branch is adopted: bound, not changed, not created, no prompt', async () => {
      world.addSession({ id: 'by-hand', branch: 'ops/watch', live: false, workers: [] });

      await run([session({ prompts: { onCreate: PROMPT } })]);

      expect(world.created).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('by-hand');
      expect(entryLine('Bootstrap: adopted', 'watch')?.obj.resourceId).toBe('by-hand');
    });

    it('R4 with a stale binding and a session found by repository and branch: reported adopt (would adopt in a dry run), binding repointed, nothing created, no recreated line', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.addSession({ id: 'by-hand', branch: 'ops/watch' });
      world.created = [];

      await run([session()], { dryRun: true });
      expect(entryLine('Bootstrap: would adopt', 'watch')?.obj.resourceId).toBe('by-hand');
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');

      await run([session()]);

      expect(entryLine('Bootstrap: adopted', 'watch')?.obj.resourceId).toBe('by-hand');
      expect(lines('Bootstrap: recreated')).toEqual([]);
      expect(world.created).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('by-hand');
    });

    it('a session of another repository on the same branch is not adopted', async () => {
      world.addSession({ id: 'other-repo', repositoryId: 'repo-2', branch: 'ops/watch' });

      await run([session()]);

      expect(world.created).toHaveLength(1);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('a session on the branch that is already bound to another key fails the entry and is not taken over', async () => {
      world.addSession({ id: 'taken', branch: 'ops/watch' });
      await bindings.create({ kind: 'session', key: 'other', resourceId: 'taken', now: FIXED_NOW.toISOString() });

      await run([session()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('already bound to session "other"');
      expect(await bindingOf('session', 'watch')).toBeNull();
      expect(world.created).toEqual([]);
    });

    it('two sessions on the branch fail the entry instead of guessing', async () => {
      world.addSession({ id: 's-a', branch: 'ops/watch' });
      world.addSession({ id: 's-b', branch: 'ops/watch' });

      await run([session()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('more than one session uses this branch');
      expect(world.created).toEqual([]);
    });

    it('a bound session that is gone is created again, the binding is repointed (created_at kept) and one warn line says so', async () => {
      await run([session()]);
      const before = await bindingOf('session', 'watch');
      world.sessions.delete('session-1');
      world.branches.delete('ops/watch');

      await run([session()]);

      const after = await bindingOf('session', 'watch');
      expect(after?.resourceId).toBe('session-2');
      expect(after?.createdAt).toBe(before!.createdAt);
      expect(lines('Bootstrap: recreated')).toHaveLength(1);
      expect(lines('Bootstrap: recreated')[0]!.level).toBe('warn');
      expect(await countRows('bootstrap_bindings')).toBe(1);
    });

    it('a bound session that is gone while its branch holds another session is repointed to it, not created', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.addSession({ id: 'hand-made', branch: 'ops/watch' });

      await run([session()]);

      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('hand-made');
      expect(world.created).toHaveLength(1);
    });

    it('a branch that already exists with no session fails the entry (no reuse of a leftover), and children and timers are skipped', async () => {
      world.branches.add('ops/watch');

      await run([
        session({
          timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }],
          children: [{ key: 'helper', branch: 'ops/helper' }],
        }),
      ]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe(LEFTOVER_REASON);
      expect(world.created).toEqual([]);
      expect(entryLine('Bootstrap: entry skipped', 'helper')?.obj.reason).toBe('parent session "watch" failed');
      expect(entryLine('Bootstrap: entry skipped', 'watch/hourly')?.obj.reason).toBe('session "watch" failed');
      expect(timers.listTimers()).toEqual([]);
    });

    it('an agent that does not exist fails the entry before anything is created', async () => {
      await run([session({ agent: 'unknown-agent' })]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('agent not found');
      expect(world.created).toEqual([]);
    });

    it('a failed creation fails the entry with a fixed reason and writes no binding', async () => {
      world.failCreate = true;

      await run([session()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('worktree creation failed');
      expect(await countRows('bootstrap_bindings')).toBe(0);
    });

    it('a session whose repository failed is skipped', async () => {
      await run([session()], { repository: { decision: 'failed' } });

      expect(entryLine('Bootstrap: entry skipped', 'watch')?.obj.reason).toBe('repository "app" failed');
      expect(world.created).toEqual([]);
    });

    it('R4 with the old branch still there: the new worktree is attached to it (reuseBranch), reported as branchReused, binding repointed', async () => {
      await run([session({ baseBranch: 'develop' })]);
      world.sessions.delete('session-1');
      expect(world.branches.has('ops/watch')).toBe(true);
      world.created = [];

      await run([session({ baseBranch: 'develop' })]);

      expect(world.created).toHaveLength(1);
      expect(world.created[0]!.reuseBranch).toBe(true);
      const recreated = lines('Bootstrap: recreated')[0]!;
      expect(recreated.obj.branchReused).toBe(true);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-2');
    });

    it('R4 with the old branch gone: created from the base branch like the first time, not marked branchReused', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.branches.delete('ops/watch');
      world.created = [];

      await run([session()]);

      expect(world.created[0]!.reuseBranch).toBeUndefined();
      expect(lines('Bootstrap: recreated')[0]!.obj.branchReused).toBeUndefined();
    });

    it('R4 with the old branch there but git refusing the attach: the entry fails with a fixed reason, children and timers are skipped', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.failCreate = true;

      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }], children: [{ key: 'helper', branch: 'ops/helper' }] })]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('the existing branch could not be attached to a new worktree');
      expect(entryLine('Bootstrap: entry skipped', 'helper')).toBeDefined();
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('a first-time entry (no binding) whose branch exists is never reused: failed, nothing created', async () => {
      world.branches.add('ops/watch');

      await run([session()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe(LEFTOVER_REASON);
      expect(world.created).toEqual([]);
    });

    it('dry run reports the same R4 decision, branchReused included, and writes nothing', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.created = [];

      await run([session()], { dryRun: true });

      expect(lines('Bootstrap: would recreate')[0]!.obj.branchReused).toBe(true);
      expect(world.created).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('rollback: when the binding cannot be written the session is complete, the entry fails with its id, and the next start adopts it by branch', async () => {
      bindings.failCreateFor = 'session';
      await run([session({ orchestrator: true, prompts: { onCreate: PROMPT } })]);

      const failed = entryLine('Bootstrap: entry failed', 'watch');
      expect(failed?.obj.reason).toBe('session created, but the binding could not be written');
      expect(failed?.obj.resourceId).toBe('session-1');
      expect(await bindingOf('session', 'watch')).toBeNull();
      // The binding is written before the mark, so a failed binding leaves nothing marked.
      expect(world.orchestratorMarks).toEqual([]);

      bindings.failCreateFor = null;
      await run([session({ orchestrator: true, prompts: { onCreate: PROMPT } })]);

      expect(world.created).toHaveLength(1);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
      expect(entryLine('Bootstrap: adopted', 'watch')?.obj.resourceId).toBe('session-1');
      expect(world.orchestratorMarks).toEqual([]);
    });

    it('the binding exists and points at the new session when the mark step runs', async () => {
      let seen: string | null | undefined;
      world.onMark = async () => {
        seen = (await bindingOf('session', 'watch'))?.resourceId ?? null;
      };

      await run([session({ orchestrator: true })]);

      expect(seen).toBe('session-1');
    });

    it('the binding exists and points at the new session when the mark step throws', async () => {
      world.failMark = true;

      await run([session({ orchestrator: true })]);

      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('a failed mark does not stop the timers and the children of the entry, and is reported as orchestratorMarkFailed on a created entry', async () => {
      world.failMark = true;

      await run([
        session({
          orchestrator: true,
          timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }],
          children: [{ key: 'helper', branch: 'ops/helper' }],
        }),
      ]);

      expect(lines('Bootstrap: orchestrator mark failed')).toHaveLength(1);
      expect(lines('Bootstrap: created').find((l) => l.obj.key === 'watch')?.obj.orchestratorMarkFailed).toBe(true);
      expect(timers.listTimers()).toHaveLength(1);
      expect((await bindingOf('session', 'helper'))?.resourceId).toBe('session-2');
      expect(entryLine('Bootstrap: entry failed', 'watch')).toBeUndefined();
    });

    it('an existing session with orchestrator: true and no mark is not marked: one info line, no call to the mark', async () => {
      await run([session({ orchestrator: true })]);
      world.orchestratorMarks = [];
      let calls = 0;
      world.onMark = async () => {
        calls += 1;
      };
      logs.length = 0;

      await run([session({ orchestrator: true })]);

      expect(calls).toBe(0);
      expect(lines('Bootstrap: orchestrator mark absent, not changed')).toHaveLength(1);
      expect(lines('Bootstrap: orchestrator mark absent, not changed')[0]!.level).toBe('info');
    });

    it('an existing session that is marked logs no mark line', async () => {
      await run([session({ orchestrator: true })]);
      logs.length = 0;

      await run([session({ orchestrator: true })]);

      expect(lines('Bootstrap: orchestrator mark absent, not changed')).toEqual([]);
    });
  });

  describe('embedded agent activation', () => {
    const EMBEDDED = 'embedded-helper';

    it('activates the embedded worker of a created session, after the binding, with the session and worker ids', async () => {
      world.newSessionWorkers = [{ type: 'embedded-agent' }];

      await run([session({ agent: EMBEDDED })]);

      expect(world.activations).toEqual([{ sessionId: 'session-1', workerId: 'session-1-w0' }]);
    });

    it('does not activate for a terminal agent, nor for an adopted or existing session', async () => {
      world.addSession({ id: 'by-hand', branch: 'ops/watch', workers: [{ id: 'by-hand-w0', type: 'embedded-agent' }] });
      await run([session({ agent: EMBEDDED })]);
      await run([session({ agent: EMBEDDED })]);
      world.newSessionWorkers = [{ type: 'agent' }];
      await run([session({ key: 'plain', branch: 'ops/plain' })]);

      expect(world.activations).toEqual([]);
    });

    it('a failed activation keeps the session and binding, is one warn line with the flag, leaks no error text, and the timer is still created', async () => {
      world.newSessionWorkers = [{ type: 'embedded-agent' }];
      world.failActivation = true;

      await run([session({ agent: EMBEDDED, timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }] })]);

      expect(lines('Bootstrap: embedded agent activation failed')).toHaveLength(1);
      expect(lines('Bootstrap: embedded agent activation failed')[0]!.level).toBe('warn');
      expect(JSON.stringify(logs)).not.toContain('ACTIVATION-ERROR-TEXT');
      expect(lines('Bootstrap: created').find((l) => l.obj.key === 'watch')?.obj.embeddedActivationFailed).toBe(true);
      expect(entryLine('Bootstrap: entry failed', 'watch')).toBeUndefined();
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
      expect(world.sessions.has('session-1')).toBe(true);
      expect(timers.listTimers()).toHaveLength(1);
    });
  });

  describe('R4 on the old worktree', () => {
    it('(i) the worktree is still there: the session is made on that path, no branch is attached, reported worktreeReused', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.worktrees.set('ops/watch', { path: '/wt/old' });
      world.created = [];

      await run([session()]);

      expect(world.created).toHaveLength(1);
      expect(world.created[0]!.reuseWorktreePath).toBe('/wt/old');
      expect(world.created[0]!.reuseBranch).toBeUndefined();
      const recreated = lines('Bootstrap: recreated')[0]!;
      expect(recreated.obj.worktreeReused).toBe(true);
      expect(recreated.obj.branchReused).toBeUndefined();
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-2');
    });

    it('(i) takes precedence over (ii): worktree and branch both there, the worktree is used', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.worktrees.set('ops/watch', { path: '/wt/old' });
      expect(world.branches.has('ops/watch')).toBe(true);
      world.created = [];

      await run([session()]);

      expect(world.created[0]!.reuseWorktreePath).toBe('/wt/old');
    });

    it('(iv) a worktree that cannot be reused fails the entry, the binding keeps the old id, nothing is created', async () => {
      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }], children: [{ key: 'helper', branch: 'ops/helper' }] })]);
      world.sessions.delete('session-1');
      world.worktrees.set('ops/watch', { path: '/wt/old', blocked: true });
      world.created = [];

      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }], children: [{ key: 'helper', branch: 'ops/helper' }] })]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toContain('cannot be reused');
      expect(world.created).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('a request refused on the old worktree fails the entry with a fixed reason', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.worktrees.set('ops/watch', { path: '/wt/old' });
      world.failCreate = true;

      await run([session()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('a session could not be created on the old worktree');
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });

    it('dry run reports the same decision with worktreeReused and writes nothing', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.worktrees.set('ops/watch', { path: '/wt/old' });
      world.created = [];

      await run([session()], { dryRun: true });

      expect(lines('Bootstrap: would recreate')[0]!.obj.worktreeReused).toBe(true);
      expect(world.created).toEqual([]);
    });
  });

  describe('bindings and ports', () => {
    it('a stale binding that vanished before it was repointed is created instead, and the entry still succeeds', async () => {
      await run([session()]);
      world.sessions.delete('session-1');
      world.branches.delete('ops/watch');
      const original = bindings.repoint.bind(bindings);
      // The binding row vanishes between the read and the repoint: the repoint finds nothing to update.
      bindings.repoint = async (kind, key) => {
        await db.deleteFrom('bootstrap_bindings').where('kind', '=', kind).where('key', '=', key).execute();
        return false;
      };
      try {
        await run([session()]);
      } finally {
        bindings.repoint = original;
      }

      expect(lines('Bootstrap: recreated')).toHaveLength(1);
      expect(lines('Bootstrap: entry failed')).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-2');
    });

    it('a binding write failure is logged by error name only', async () => {
      bindings.failCreateFor = 'session';

      await run([session({ prompts: { onCreate: PROMPT } })]);

      const warn = lines('Bootstrap: binding could not be written')[0]!;
      expect(warn.level).toBe('warn');
      expect(warn.obj).toEqual({ kind: 'session', key: 'watch', errorName: 'Error' });
      expect(JSON.stringify(logs)).not.toContain('binding store unavailable');
    });

    it('deps built by a function that throws: one error line, nothing thrown', async () => {
      logs = [];

      await runBootstrapSessions({
        handoff: await handoffFor([session()]),
        multiUser: false,
        deps: () => {
          throw new TypeError('cannot build');
        },
        logger,
      });

      expect(logs).toEqual([{ level: 'error', obj: { errorName: 'TypeError' }, msg: 'Bootstrap: sessions failed unexpectedly' }]);
    });

    it('a session creation that reports its own fixed reason keeps it', async () => {
      const deps = world.deps(bindings, timers);
      logs = [];

      await runBootstrapSessions({
        handoff: await handoffFor([session()]),
        multiUser: false,
        deps: { ...deps, createSession: async () => ({ ok: false, reason: 'the server user could not be resolved' }) },
        logger,
      });

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('the server user could not be resolved');
    });
  });

  describe('Orchestrator mark', () => {
    it('is applied once at creation, and not again to an existing session whose mark a human removed', async () => {
      await run([session({ orchestrator: true })]);
      expect(world.orchestratorMarks).toEqual([{ repositoryId: REPO_ID, sessionId: 'session-1' }]);

      world.orchestratorMarks = [];
      await run([session({ orchestrator: true })]);

      expect(world.orchestratorMarks).toEqual([]);
    });

    it('is not applied to an adopted session', async () => {
      world.addSession({ id: 'by-hand', branch: 'ops/watch' });

      await run([session({ orchestrator: true })]);

      expect(world.orchestratorMarks).toEqual([]);
      expect(lines('Bootstrap: orchestrator mark absent, not changed')).toHaveLength(1);
    });

    it('two sessions of one repository that both say orchestrator are both designated', async () => {
      await run([session({ key: 'one', branch: 'b/one', orchestrator: true }), session({ key: 'two', branch: 'b/two', orchestrator: true })]);

      expect(world.orchestratorMarks.map((m) => m.sessionId)).toEqual(['session-1', 'session-2']);
    });

    it('a session without the flag is not marked', async () => {
      await run([session()]);

      expect(world.orchestratorMarks).toEqual([]);
    });

    it('a failed mark is a warn line, the session is still bound and the entry is not failed', async () => {
      world.failMark = true;

      await run([session({ orchestrator: true })]);

      expect(lines('Bootstrap: orchestrator mark failed')).toHaveLength(1);
      expect(lines('Bootstrap: entry failed')).toEqual([]);
      expect((await bindingOf('session', 'watch'))?.resourceId).toBe('session-1');
    });
  });

  describe('children', () => {
    const withChild = (childOver: SessionYaml = {}, parentOver: SessionYaml = {}) =>
      session({
        prompts: { onCreate: 'parent first' },
        children: [{ key: 'helper', branch: 'ops/helper', prompts: { onCreate: PROMPT }, ...childOver }],
        ...parentOver,
      });

    it('is created after its parent with the parent ids and the callback instructions around its prompt', async () => {
      await run([withChild()]);

      expect(world.created).toHaveLength(2);
      const child = world.created[1]!;
      expect(child.parent).toEqual({ sessionId: 'session-1', workerId: 'session-1-w0' });
      expect(child.repositoryId).toBe(REPO_ID);
      expect(child.initialPrompt).toStartWith(PROMPT);
      expect(child.initialPrompt).toContain('[Message Callback Instructions]');
      expect(child.initialPrompt).toContain('toSessionId: "session-1"');
      expect(child.initialPrompt).toContain('toWorkerId: "session-1-w0"');
      expect(world.created[0]!.parent).toBeUndefined();
      expect(world.created[0]!.initialPrompt).toBe('parent first');
      expect((await bindingOf('session', 'helper'))?.resourceId).toBe('session-2');
    });

    it('a child without a prompt still gets the callback instructions', async () => {
      await run([session({ children: [{ key: 'helper', branch: 'ops/helper' }] })]);

      expect(world.created[1]!.initialPrompt).toContain('[Message Callback Instructions]');
    });

    it('whose parent failed is skipped', async () => {
      world.failCreate = true;

      await run([withChild()]);

      expect(entryLine('Bootstrap: entry failed', 'watch')).toBeDefined();
      expect(entryLine('Bootstrap: entry skipped', 'helper')?.obj.reason).toBe('parent session "watch" failed');
      expect(world.created).toHaveLength(1);
    });

    it('whose parent exists but is paused is deferred with an info line, not failed, and created at a later start', async () => {
      await run([session({ prompts: { onCreate: 'parent first' } })]);
      world.sessions.get('session-1')!.live = false;
      world.created = [];

      await run([withChild()]);

      expect(world.created).toEqual([]);
      const deferred = entryLine('Bootstrap: entry deferred', 'helper');
      expect(deferred?.level).toBe('info');
      expect(deferred?.obj.reason).toBe('parent session is not running');
      expect(lines('Bootstrap: entry failed')).toEqual([]);

      world.sessions.get('session-1')!.live = true;
      await run([withChild()]);

      expect(world.created).toHaveLength(1);
      expect(world.created[0]!.parent?.sessionId).toBe('session-1');
    });

    it('whose parent has no agent worker is failed', async () => {
      world.newSessionWorkers = [{ type: 'terminal' }];

      await run([withChild()]);

      expect(entryLine('Bootstrap: entry failed', 'helper')?.obj.reason).toBe('parent session has no agent worker');
      expect(world.created).toHaveLength(1);
    });

    it('that already exists is left alone even while its parent is paused', async () => {
      await run([withChild()]);
      world.sessions.get('session-1')!.live = false;
      world.created = [];

      await run([withChild()]);

      expect(world.created).toEqual([]);
      expect(entryLine('Bootstrap: exists', 'helper')).toBeDefined();
      expect(lines('Bootstrap: entry deferred')).toEqual([]);
    });

    it('uses the repository of its own entry when it names one, and its parent repository when it does not', async () => {
      await run([withChild({ repository: 'lib' })]);
      expect(world.created.map((c) => c.repositoryId)).toEqual([REPO_ID, OTHER_REPO_ID]);
      expect(world.created[1]!.repoPath).toBe('/srv/lib');

      world.created = [];
      await run([withChild({ key: 'helper-2', branch: 'ops/helper-2' })]);
      expect(world.created.map((c) => c.repositoryId)).toEqual([REPO_ID]);
    });

    it('a failed child does not stop its siblings', async () => {
      world.branches.add('ops/helper-1');

      await run([
        session({
          children: [
            { key: 'helper-1', branch: 'ops/helper-1' },
            { key: 'helper-2', branch: 'ops/helper-2' },
          ],
        }),
      ]);

      expect(entryLine('Bootstrap: entry failed', 'helper-1')).toBeDefined();
      expect(entryLine('Bootstrap: created', 'helper-2')).toBeDefined();
    });
  });

  describe('a child of a parent that was created again', () => {
    const MESSAGE =
      'Sent by the server: your parent session was created again. Report to the session named in the reply instructions of this message from now on.';
    const child = (key: string, over: SessionYaml = {}): SessionYaml => ({ key, branch: `ops/${key}`, ...over });
    const config = (...children: SessionYaml[]) => [session({ children })];
    const bound = async (key: string) => (await bindingOf('session', key))!.resourceId;
    const stored = (id: string) => world.sessions.get(id)!;

    /** First start makes everything; then the parent session is deleted (its binding and branch stay). */
    async function startThenDeleteParent(sessions: SessionYaml[]): Promise<string> {
      await run(sessions);
      const oldParent = await bound('watch');
      world.sessions.delete(oldParent);
      world.events = [];
      world.messages = [];
      return oldParent;
    }

    it('parent exists: no link write and no message', async () => {
      await run(config(child('helper')));
      world.events = [];

      await run(config(child('helper')));

      expect(world.events).toEqual([]);
      expect(entryLine('Bootstrap: exists', 'helper')?.obj).not.toHaveProperty('parentLinkUpdated');
    });

    it('parent recreated with no children: no link write and no message', async () => {
      await startThenDeleteParent([session()]);

      await run([session()]);

      expect(entryLine('Bootstrap: recreated', 'watch')).toBeDefined();
      expect(world.events).toEqual([]);
    });

    it('one child exists: its link names the new parent and its worker, then it is told once', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      const childId = await bound('helper');
      let linkWhenTold: string | undefined;
      world.onMessage = (id) => void (linkWhenTold = stored(id).parentSessionId);

      await run(config(child('helper')));

      const newParent = await bound('watch');
      expect(newParent).not.toBe(oldParent);
      expect(stored(childId)).toMatchObject({ parentSessionId: newParent, parentWorkerId: `${newParent}-w0` });
      expect(world.messages).toEqual([
        { fromSessionId: newParent, toSessionId: childId, toWorkerId: `${childId}-w0`, content: MESSAGE },
      ]);
      expect(linkWhenTold).toBe(newParent);
      expect(entryLine('Bootstrap: exists', 'helper')?.obj).toMatchObject({
        parentLinkUpdated: true,
        previousParentSessionId: oldParent,
        parentSessionId: newParent,
      });
      expect(JSON.stringify(allLogs)).not.toContain(MESSAGE);
    });

    it('two children, one exists and one recreated: only the one that existed is re-linked and told', async () => {
      const sessions = config(child('helper'), child('other'));
      await startThenDeleteParent(sessions);
      const helper = await bound('helper');
      world.sessions.delete(await bound('other'));

      await run(sessions);

      const newParent = await bound('watch');
      const other = await bound('other');
      expect(world.messages.map((m) => m.toSessionId)).toEqual([helper]);
      expect(world.events.filter((e) => e.startsWith('link:'))).toEqual([`link:${helper}`]);
      expect(stored(other).parentSessionId).toBe(newParent);
      expect(entryLine('Bootstrap: recreated', 'other')?.obj).not.toHaveProperty('parentLinkUpdated');
    });

    it('a paused child: the link is updated and the message goes to it for its resume', async () => {
      await startThenDeleteParent(config(child('helper')));
      const helper = await bound('helper');
      stored(helper).live = false;
      world.messageResult = 'paused';

      await run(config(child('helper')));

      expect(stored(helper).parentSessionId).toBe(await bound('watch'));
      expect(world.messages.map((m) => m.toSessionId)).toEqual([helper]);
      expect(entryLine('Bootstrap: exists', 'helper')?.obj).not.toHaveProperty('parentMessageFailed');
    });

    it('a child whose session is gone and cannot be recreated is skipped, the other child proceeds', async () => {
      const sessions = config(child('broken'), child('helper'));
      await startThenDeleteParent(sessions);
      world.sessions.delete(await bound('broken'));
      world.worktrees.set('ops/broken', { path: '/srv/wt', blocked: true });
      const helper = await bound('helper');

      await run(sessions);

      expect(entryLine('Bootstrap: entry failed', 'broken')).toBeDefined();
      expect(world.messages.map((m) => m.toSessionId)).toEqual([helper]);
    });

    it('dry run: a parent with no agent worker is reported as the real run would report it', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      const helper = await bound('helper');
      // Another session already on the parent's branch: the pass would adopt it, and it has no agent worker.
      world.addSession({ id: 'other-parent', branch: stored(helper).branch.replace('helper', 'watch'), workers: [] });
      world.events = [];

      await run(config(child('helper')), { dryRun: true });

      const line = entryLine('Bootstrap: exists', 'helper')!;
      expect(line.obj).toMatchObject({ parentLinkFailed: true });
      expect(line.obj).not.toHaveProperty('parentLinkWouldChange');
      expect(stored(helper).parentSessionId).toBe(oldParent);
      expect(world.events).toEqual([]);
    });

    it('dry run: nothing is written or sent and the report says the link would change', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      const helper = await bound('helper');

      await run(config(child('helper')), { dryRun: true });

      expect(world.events).toEqual([]);
      expect(stored(helper).parentSessionId).toBe(oldParent);
      const line = entryLine('Bootstrap: exists', 'helper')!;
      expect(line.obj).toMatchObject({ parentLinkWouldChange: true, previousParentSessionId: oldParent });
      expect(line.obj).not.toHaveProperty('parentSessionId');
      expect(line.obj).not.toHaveProperty('parentLinkUpdated');
    });

    it('a hand-made child of the old parent is not touched', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      world.addSession({ id: 'by-hand', branch: 'mine', parentSessionId: oldParent });

      await run(config(child('helper')));

      expect(stored('by-hand').parentSessionId).toBe(oldParent);
      expect(world.messages.map((m) => m.toSessionId)).not.toContain('by-hand');
    });

    it('a parent adopted under a changed id: the child is re-linked and told', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      world.addSession({ id: 'adopted-parent', branch: 'ops/watch' });
      const helper = await bound('helper');

      await run(config(child('helper')));

      expect(entryLine('Bootstrap: adopted', 'watch')).toBeDefined();
      expect(stored(helper).parentSessionId).toBe('adopted-parent');
      expect(entryLine('Bootstrap: exists', 'helper')?.obj.previousParentSessionId).toBe(oldParent);
      expect(world.messages.map((m) => m.fromSessionId)).toEqual(['adopted-parent']);
    });

    it('an adopted child that names a deleted parent is re-linked and told', async () => {
      await run([session()]);
      const parent = await bound('watch');
      world.addSession({ id: 'adopted-child', branch: 'ops/helper', parentSessionId: 'deleted-session' });

      await run(config(child('helper')));

      expect(stored('adopted-child').parentSessionId).toBe(parent);
      expect(world.messages.map((m) => m.toSessionId)).toEqual(['adopted-child']);
    });

    it('a start that stopped before the re-link heals on the next one: the parent exists, the child names a deleted session', async () => {
      await run(config(child('helper')));
      const parent = await bound('watch');
      const helper = await bound('helper');
      stored(helper).parentSessionId = 'deleted-session';
      world.events = [];

      await run(config(child('helper')));

      expect(entryLine('Bootstrap: exists', 'watch')).toBeDefined();
      expect(stored(helper).parentSessionId).toBe(parent);
      expect(world.messages.map((m) => m.toSessionId)).toEqual([helper]);
    });

    it('a child linked to another session that still exists, or to none, is left alone', async () => {
      const sessions = config(child('helper'), child('other'));
      await run(sessions);
      // Paused: it is in the store and not running.
      world.addSession({ id: 'someone-else', branch: 'x', live: false });
      stored(await bound('helper')).parentSessionId = 'someone-else';
      stored(await bound('other')).parentSessionId = undefined;
      world.events = [];

      await run(sessions);

      expect(world.events).toEqual([]);
      expect(stored(await bound('helper')).parentSessionId).toBe('someone-else');
    });

    it('a linked session that cannot be read is not taken for gone: no write, no message', async () => {
      await run(config(child('helper')));
      const helper = await bound('helper');
      stored(helper).parentSessionId = 'unreadable-session';
      world.failExistsFor.add('unreadable-session');
      world.events = [];

      await run(config(child('helper')));

      expect(world.events).toEqual([]);
      expect(stored(helper).parentSessionId).toBe('unreadable-session');
      expect(entryLine('Bootstrap: exists', 'helper')?.obj.parentLinkFailed).toBe(true);
    });

    it('a link that could not be written: no message, and the next start tries again', async () => {
      await startThenDeleteParent(config(child('helper')));
      world.failLinkWrite = true;

      await run(config(child('helper')));

      expect(world.messages).toEqual([]);
      expect(entryLine('Bootstrap: exists', 'helper')?.obj.parentLinkFailed).toBe(true);

      world.failLinkWrite = false;
      await run(config(child('helper')));

      expect(world.messages).toHaveLength(1);
    });

    it('a parent without an agent worker: nothing is written or sent', async () => {
      const oldParent = await startThenDeleteParent(config(child('helper')));
      world.addSession({ id: 'adopted-parent', branch: 'ops/watch', workers: [] });
      const helper = await bound('helper');

      await run(config(child('helper')));

      expect(stored(helper).parentSessionId).toBe(oldParent);
      expect(world.messages).toEqual([]);
      expect(entryLine('Bootstrap: exists', 'helper')?.obj.parentLinkFailed).toBe(true);
    });

    for (const failure of ['refused', 'throw'] as const) {
      it(`a message that is ${failure === 'throw' ? 'thrown on' : 'refused'}: one warn line, a flag, the link stays and the restart prompt is still sent`, async () => {
        const sessions = config(child('helper', { prompts: { onRestart: RESTART } }));
        await startThenDeleteParent(sessions);
        const helper = await bound('helper');
        world.messageResult = failure;

        await run(sessions);

        const newParent = await bound('watch');
        expect(stored(helper).parentSessionId).toBe(newParent);
        expect(lines('Bootstrap: parent message not sent')).toHaveLength(1);
        expect(lines('Bootstrap: parent message not sent')[0]?.level).toBe('warn');
        expect(entryLine('Bootstrap: exists', 'helper')?.obj).toMatchObject({
          parentLinkUpdated: true,
          parentMessageFailed: true,
          restartPromptSent: true,
        });
        expect(JSON.stringify(allLogs)).not.toContain(MESSAGE);
      });
    }

    it('order: the link, then the message, then the restart prompt', async () => {
      const sessions = config(child('helper', { prompts: { onRestart: RESTART } }));
      await startThenDeleteParent(sessions);
      const helper = await bound('helper');

      await run(sessions);

      expect(world.events).toEqual([`link:${helper}`, `message:${helper}`, `restart:${helper}`]);
    });
  });

  describe('timers', () => {
    const withTimer = (over: SessionYaml = {}) =>
      session({ timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION, ...over }] });

    it('a missing timer is created for the session agent worker, saved, and bound as <session>/<timer>', async () => {
      await run([withTimer()]);

      const [info] = timers.listTimers();
      expect(info).toMatchObject({ sessionId: 'session-1', workerId: 'session-1-w0', intervalSeconds: 3600, action: ACTION });
      expect(store.rows.has(info!.id)).toBe(true);
      expect((await bindingOf('timer', 'watch/hourly'))?.resourceId).toBe(info!.id);
    });

    it('a bound timer that is present is untouched even when the interval in the file changed', async () => {
      await run([withTimer()]);
      const [before] = timers.listTimers();

      await run([withTimer({ intervalSeconds: 7200 })]);

      expect(timers.listTimers()).toHaveLength(1);
      expect(timers.listTimers()[0]!.id).toBe(before!.id);
      expect((timers.listTimers()[0] as { intervalSeconds: number }).intervalSeconds).toBe(3600);
      expect(entryLine('Bootstrap: exists', 'watch/hourly')).toBeDefined();
    });

    it('a timer the agent deleted is created again and the binding repointed', async () => {
      await run([withTimer()]);
      const [before] = timers.listTimers();
      timers.deleteTimer(before!.id);

      await run([withTimer()]);

      const [after] = timers.listTimers();
      expect(after!.id).not.toBe(before!.id);
      expect((await bindingOf('timer', 'watch/hourly'))?.resourceId).toBe(after!.id);
      expect(lines('Bootstrap: recreated')).toHaveLength(1);
    });

    it('a bound timer that belongs to another session (the session was re-created) is treated as gone and created again for the new one', async () => {
      await run([withTimer()]);
      const [old] = timers.listTimers();
      world.sessions.delete('session-1');
      world.branches.delete('ops/watch');

      await run([withTimer()]);

      const forNew = timers.listTimers('session-2');
      expect(forNew).toHaveLength(1);
      expect((await bindingOf('timer', 'watch/hourly'))?.resourceId).toBe(forNew[0]!.id);
      expect(forNew[0]!.id).not.toBe(old!.id);
    });

    it('a bound timer of a paused session is exists, not deferred (R2 holds in any state)', async () => {
      await run([withTimer()]);
      world.sessions.get('session-1')!.live = false;

      await run([withTimer()]);

      expect(entryLine('Bootstrap: exists', 'watch/hourly')).toBeDefined();
      expect(lines('Bootstrap: entry deferred')).toEqual([]);
    });

    it('a missing timer of a paused session is deferred with an info line and nothing is created', async () => {
      world.addSession({ id: 'by-hand', branch: 'ops/watch', live: false, workers: [] });

      await run([withTimer()]);

      const deferred = entryLine('Bootstrap: entry deferred', 'watch/hourly');
      expect(deferred?.level).toBe('info');
      expect(deferred?.obj.reason).toBe('session is not running');
      expect(timers.listTimers()).toEqual([]);
      expect(await bindingOf('timer', 'watch/hourly')).toBeNull();
    });

    it('a timer skips a plain terminal and goes to the embedded-agent worker', async () => {
      world.newSessionWorkers = [{ type: 'terminal' }, { type: 'embedded-agent' }];

      await run([withTimer()]);

      expect(timers.listTimers()[0]).toMatchObject({ workerId: 'session-1-w1' });
    });

    it('a session with no agent worker fails the timer entry', async () => {
      world.newSessionWorkers = [{ type: 'terminal' }];

      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('session has no agent worker');
    });

    it('a session already at the timer limit fails the entry', async () => {
      await run([session()]);
      for (let i = 0; i < MAX_TIMERS_PER_SESSION; i += 1) {
        timers.createTimer({ sessionId: 'session-1', workerId: 'session-1-w0', intervalSeconds: 60, action: 'x' });
      }

      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('session already has the maximum number of timers');
      expect(timers.listTimers()).toHaveLength(MAX_TIMERS_PER_SESSION);
    });

    it('an interval outside the timer manager bounds fails the entry', async () => {
      await run([withTimer({ intervalSeconds: 5 })]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('interval is out of range');
      expect(timers.listTimers()).toEqual([]);
    });

    it('persistence: a timer whose row cannot be saved is removed again, fails the entry and is never bound', async () => {
      store.failSave = true;

      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('timer could not be saved');
      expect(timers.listTimers()).toEqual([]);
      expect(await bindingOf('timer', 'watch/hourly')).toBeNull();
    });

    it('persistence: while the timer save is pending no timer binding exists; it appears only after the save settles', async () => {
      store.holdSaves();

      const pass = run([withTimer()]);
      while (store.saveStarted === 0) await new Promise((r) => setTimeout(r, 1));
      await new Promise((r) => setTimeout(r, 20));

      expect(timers.listTimers()).toHaveLength(1);
      expect(await bindingOf('timer', 'watch/hourly')).toBeNull();
      expect(await bindingOf('session', 'watch')).not.toBeNull();

      store.releaseSave();
      await pass;

      const binding = await bindingOf('timer', 'watch/hourly');
      expect(binding?.resourceId).toBe(timers.listTimers()[0]!.id);
      expect(store.rows.size).toBe(1);
    });

    it('persistence: when the binding cannot be written the durable timer is removed with its row, so the next start creates exactly one', async () => {
      bindings.failCreateFor = 'timer';
      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('timer created, but the binding could not be written');
      expect(timers.listTimers()).toEqual([]);
      expect(store.rows.size).toBe(0);

      bindings.failCreateFor = null;
      await run([withTimer()]);

      expect(timers.listTimers()).toHaveLength(1);
      expect(store.rows.size).toBe(1);
      expect([...store.rows.keys()]).toEqual([(await bindingOf('timer', 'watch/hourly'))!.resourceId]);
    });

    it('persistence: when the binding cannot be written and the row cannot be removed either, the entry fails with its own reason', async () => {
      bindings.failCreateFor = 'timer';
      store.failDelete = true;

      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe(
        'timer created, the binding could not be written, and the timer could not be removed',
      );
      expect(timers.listTimers()).toEqual([]);
      expect(store.rows.size).toBe(1);
    });

    it('persistence: the rollback of an unbound timer waits for the row delete (the row is gone when the entry reports)', async () => {
      bindings.failCreateFor = 'timer';

      await run([withTimer()]);

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('timer created, but the binding could not be written');
      expect(store.rows.size).toBe(0);
    });

    it('a timer manager with no store behind it (volatile) is not bound: the timer is removed again and the entry fails', async () => {
      const volatile = new TimerManager(() => {});
      logs = [];

      await runBootstrapSessions({
        handoff: await handoffFor([withTimer()]),
        multiUser: false,
        deps: world.deps(bindings, volatile),
        logger,
      });

      expect(entryLine('Bootstrap: entry failed', 'watch/hourly')?.obj.reason).toBe('timer could not be saved');
      expect(volatile.listTimers()).toEqual([]);
      expect(await bindingOf('timer', 'watch/hourly')).toBeNull();
      volatile.disposeAll();
    });

    it('a child timer is bound under the child key', async () => {
      await run([session({ children: [{ key: 'helper', branch: 'ops/helper', timers: [{ key: 'tick', intervalSeconds: 60, action: ACTION }] }] })]);

      expect(await bindingOf('timer', 'helper/tick')).not.toBeNull();
      expect(timers.listTimers().map((t) => t.sessionId)).toEqual(['session-2']);
    });

    it('the timers of a deferred child are deferred too', async () => {
      await run([session()]);
      world.sessions.get('session-1')!.live = false;

      await run([session({ children: [{ key: 'helper', branch: 'ops/helper', timers: [{ key: 'tick', intervalSeconds: 60, action: ACTION }] }] })]);

      expect(entryLine('Bootstrap: entry deferred', 'helper')).toBeDefined();
      expect(entryLine('Bootstrap: entry deferred', 'helper/tick')?.obj.reason).toBe('session "helper" is not created yet');
    });
  });

  describe('B3: multi-user mode', () => {
    it('refuses a config with sessions: one error line, nothing created', async () => {
      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 60, action: ACTION }] })], { multiUser: true });

      expect(logs.filter((l) => l.level === 'error')).toHaveLength(1);
      expect(logs).toHaveLength(1);
      expect(world.created).toEqual([]);
      expect(timers.listTimers()).toEqual([]);
      expect(await countRows('bootstrap_bindings')).toBe(0);
    });

    it('does not complain about a config without sessions', async () => {
      await run([], { multiUser: true });

      expect(logs).toEqual([]);
    });
  });

  describe('dry run', () => {
    const FULL = (): SessionYaml[] => [
      session({
        orchestrator: true,
        prompts: { onCreate: PROMPT },
        timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }],
        children: [{ key: 'helper', branch: 'ops/helper', timers: [{ key: 'tick', intervalSeconds: 60, action: ACTION }] }],
      }),
    ];

    it('logs would-create for parents, children and timers and creates no session, no timer, no binding and no mark', async () => {
      await run(FULL(), { dryRun: true });

      expect(['watch', 'helper'].map((k) => entryLine('Bootstrap: would create', k)?.obj.kind)).toEqual(['session', 'session']);
      expect(['watch/hourly', 'helper/tick'].map((k) => entryLine('Bootstrap: would create', k)?.obj.kind)).toEqual(['timer', 'timer']);
      expect(world.created).toEqual([]);
      expect(world.orchestratorMarks).toEqual([]);
      expect(timers.listTimers()).toEqual([]);
      expect(store.rows.size).toBe(0);
      expect(await countRows('bootstrap_bindings')).toBe(0);
      expect(lines('Bootstrap: sessions report')[0]!.obj.dryRun).toBe(true);
    });

    it('a timer of a live session that exists is only reported, not created, in a dry run', async () => {
      await run([session()]);

      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }] })], { dryRun: true });

      expect(entryLine('Bootstrap: would create', 'watch/hourly')?.obj.kind).toBe('timer');
      expect(timers.listTimers()).toEqual([]);
      expect(store.rows.size).toBe(0);
      expect(await bindingOf('timer', 'watch/hourly')).toBeNull();
    });

    it('with a repository that would be created, every session below it would be created', async () => {
      await run(FULL(), { dryRun: true, repository: { decision: 'create' } });

      expect(lines('Bootstrap: would create')).toHaveLength(4);
      expect(world.created).toEqual([]);
    });

    it('reports the failure a real run would: a leftover branch', async () => {
      world.branches.add('ops/watch');

      await run(FULL(), { dryRun: true });

      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe(LEFTOVER_REASON);
    });

    it('reports exists, adopt and would-recreate from what is there, and writes nothing', async () => {
      await run(FULL());
      world.sessions.delete('session-2');
      world.branches.delete('ops/helper');
      const bindingRows = await countRows('bootstrap_bindings');
      const createdBefore = world.created.length;

      await run(FULL(), { dryRun: true });

      expect(entryLine('Bootstrap: exists', 'watch')).toBeDefined();
      expect(entryLine('Bootstrap: would recreate', 'helper')).toBeDefined();
      expect(world.created).toHaveLength(createdBefore);
      expect(await countRows('bootstrap_bindings')).toBe(bindingRows);
    });
  });

  describe('restart prompt', () => {
    const WITH_PROMPT = { prompts: { onRestart: RESTART } };

    /** A session bound under `key`, as an earlier start left it. */
    async function bound(key = 'watch', over: Partial<FakeSession> = {}): Promise<FakeSession> {
      const existing = world.addSession({ id: `old-${key}`, branch: `ops/${key}`, ...over });
      await bindings.create({ kind: 'session', key, resourceId: existing.id, now: FIXED_NOW.toISOString() });
      return existing;
    }

    function expectNothingSent(): void {
      expect(world.notices).toEqual([]);
    }

    function restartFlags(key = 'watch'): Record<string, unknown> {
      const obj = logs.find((l) => l.obj.key === key && 'kind' in l.obj && !l.msg.startsWith('Bootstrap: restart prompt'))!.obj;
      return Object.fromEntries(Object.entries(obj).filter(([name]) => name.startsWith('restartPrompt')));
    }

    it('a session that existed and is running is sent the text once, to its agent worker', async () => {
      await bound('watch', { workers: [{ id: 'term', type: 'terminal' }, { id: 'agent', type: 'agent' }] });

      await run([session(WITH_PROMPT)]);

      expect(world.notices).toEqual([{ sessionId: 'old-watch', workerId: 'agent', sessionKey: 'watch', prompt: RESTART }]);
      expect(entryLine('Bootstrap: exists', 'watch')).toBeDefined();
      expect(restartFlags()).toEqual({ restartPromptSent: true });
      expect(world.activations).toEqual([]);
      expect(world.orchestratorMarks).toEqual([]);
    });

    it('is skipped when this start delivered the initial prompt to that worker', async () => {
      await bound('watch', { workers: [{ id: 'agent', type: 'agent' }] });
      world.attachedInitialPrompts.add('agent');

      await run([session(WITH_PROMPT)]);

      expectNothingSent();
      expect(restartFlags()).toEqual({ restartPromptSkipped: true });
      expect(lines('Bootstrap: restart prompt skipped, this start delivered the initial prompt').map((l) => l.level)).toEqual(['info']);
    });

    it('the pass hands over the managed sessions with their restart prompts', async () => {
      await bound();

      expect(await run([session(WITH_PROMPT)])).toEqual([{ key: 'watch', sessionId: 'old-watch', onRestart: RESTART }]);
      expect(await run([session()])).toEqual([{ key: 'watch', sessionId: 'old-watch' }]);
    });

    it('the pass hands over a child link it could not write, with the parent it was to name', async () => {
      const withChild = [session({ children: [{ key: 'helper', branch: 'ops/helper' }] })];
      await bound();
      await run(withChild);
      const helper = (await bindingOf('session', 'helper'))!.resourceId;
      world.sessions.get(helper)!.parentSessionId = 'gone-parent';
      world.failLinkWrite = true;

      expect(await run(withChild)).toContainEqual({ key: 'helper', sessionId: helper, unlinkedParentSessionId: 'old-watch' });
    });

    it('the pass hands over nothing on a dry run or in multi-user mode, also with no sessions listed', async () => {
      await bound();

      expect(await run([session(WITH_PROMPT)], { dryRun: true })).toBeNull();
      expect(await run([session(WITH_PROMPT)], { multiUser: true })).toBeNull();
      expect(await run([], { multiUser: true })).toBeNull();
      expect(await run([], { dryRun: true })).toBeNull();
    });

    it('an embedded agent session is sent it through the same carrier, without an activation of its own', async () => {
      await bound('watch', { workers: [{ id: 'emb', type: 'embedded-agent' }] });

      await run([session(WITH_PROMPT)]);

      expect(world.notices.map((n) => n.workerId)).toEqual(['emb']);
      expect(world.activations).toEqual([]);
    });

    // Mutation: returning `restartPromptSent` for a stored result fails the cases below and, in
    // bootstrap-config-boundary.test.ts, "a running bound session gets exactly one internal-restart-prompt
    // notification holding the text".
    it.each(['queued', 'paused', 'held'] as const)('a notice that is %s is reported as queued, not sent', async (result) => {
      await bound();
      world.noticeResult = result;

      await run([session(WITH_PROMPT)]);

      expect(restartFlags()).toEqual({ restartPromptQueued: true });
    });

    it('a session that is not running is left alone: flag, one info line, nothing sent, not resumed', async () => {
      const existing = await bound('watch', { live: false });

      await run([session(WITH_PROMPT)]);

      expectNothingSent();
      expect(restartFlags()).toEqual({ restartPromptSkipped: true });
      expect(lines('Bootstrap: restart prompt skipped, session is not running').map((l) => l.level)).toEqual(['info']);
      expect(existing.live).toBe(false);
      expect(world.created).toEqual([]);
    });

    it.each([
      ['empty', ''],
      ['whitespace only', ' \n\t '],
    ])('%s text is the same as no prompt: nothing sent and no flag', async (_name, text) => {
      await bound();

      await run([session({ prompts: { onRestart: text } })]);

      expectNothingSent();
      expect(restartFlags()).toEqual({});
    });

    it('a session created at this start gets onCreate only', async () => {
      await run([session({ prompts: { onCreate: PROMPT, onRestart: RESTART } })]);

      expect(world.created.map((c) => c.initialPrompt)).toEqual([PROMPT]);
      expectNothingSent();
      expect(restartFlags()).toEqual({});
    });

    it('a recreated session gets no restart prompt', async () => {
      await bindings.create({ kind: 'session', key: 'watch', resourceId: 'gone', now: FIXED_NOW.toISOString() });

      await run([session(WITH_PROMPT)]);

      expect(entryLine('Bootstrap: recreated', 'watch')).toBeDefined();
      expectNothingSent();
    });

    it('an adopted session gets no restart prompt', async () => {
      world.addSession({ id: 'human', branch: 'ops/watch' });

      await run([session(WITH_PROMPT)]);

      expect(entryLine('Bootstrap: adopted', 'watch')).toBeDefined();
      expectNothingSent();
    });

    it('a failed and a skipped entry send nothing', async () => {
      world.branches.add('ops/watch');
      await run([session(WITH_PROMPT)]);
      expect(entryLine('Bootstrap: entry failed', 'watch')).toBeDefined();
      expectNothingSent();

      await bound();
      await run([session(WITH_PROMPT)], { repository: { decision: 'failed' } });
      expect(entryLine('Bootstrap: entry skipped', 'watch')).toBeDefined();
      expectNothingSent();
    });

    it('a deferred child sends nothing', async () => {
      await bound('watch', { live: false });

      await run([session({ children: [{ key: 'helper', branch: 'ops/helper', ...WITH_PROMPT }] })]);

      expect(entryLine('Bootstrap: entry deferred', 'helper')).toBeDefined();
      expectNothingSent();
    });

    it('a running child that existed is sent its own prompt', async () => {
      await bound('watch');
      await bound('helper');

      await run([session({ children: [{ key: 'helper', branch: 'ops/helper', ...WITH_PROMPT }] })]);

      expect(world.notices).toEqual([
        { sessionId: 'old-helper', workerId: 'old-helper-w0', sessionKey: 'helper', prompt: RESTART },
      ]);
      expect(restartFlags('helper')).toEqual({ restartPromptSent: true });
    });

    it('a session with no worker that can receive messages fails the prompt only', async () => {
      await bound('watch', { workers: [{ id: 'term', type: 'terminal' }] });

      await run([session(WITH_PROMPT)]);

      expectNothingSent();
      expect(restartFlags()).toEqual({ restartPromptFailed: true });
      expect(lines('Bootstrap: restart prompt failed').map((l) => l.obj.reason)).toEqual(['session has no agent worker']);
    });

    it.each([
      ['the notice throws', () => (world.noticeResult = 'throw'), { errorName: 'TypeError' }],
      ['the notice is refused', () => (world.noticeResult = 'refused'), { reason: 'the notice was refused' }],
    ])('%s: the entry stays exists, one warn line, timers and children continue', async (_name, arrange, why) => {
      await bound();
      arrange();

      await run([
        session({
          ...WITH_PROMPT,
          timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }],
          children: [{ key: 'helper', branch: 'ops/helper' }],
        }),
      ]);

      expect(entryLine('Bootstrap: exists', 'watch')).toBeDefined();
      expect(restartFlags()).toEqual({ restartPromptFailed: true });
      const warns = logs.filter((l) => l.level === 'warn');
      expect(warns.map((l) => l.msg)).toEqual(['Bootstrap: restart prompt failed']);
      expect(warns[0]!.obj).toMatchObject(why);
      expect(entryLine('Bootstrap: created', 'watch/hourly')).toBeDefined();
      expect(entryLine('Bootstrap: created', 'helper')).toBeDefined();
      expect(JSON.stringify(logs)).not.toContain(RESTART);
    });

    it('a failed prompt of one session does not stop the next one', async () => {
      await bound('watch');
      await bound('two');
      world.failNoticeFor.add('old-watch');

      await run([session(WITH_PROMPT), session({ key: 'two', branch: 'ops/two', ...WITH_PROMPT })]);

      expect(restartFlags('watch')).toEqual({ restartPromptFailed: true });
      expect(restartFlags('two')).toEqual({ restartPromptSent: true });
      expect(world.notices.map((n) => n.sessionId)).toEqual(['old-watch', 'old-two']);
    });

    it('is sent before the entry\'s timers and children', async () => {
      await bound();
      const seen: Array<{ timers: number; created: number }> = [];
      world.onNotice = () => seen.push({ timers: timers.listTimers().length, created: world.created.length });

      await run([
        session({
          ...WITH_PROMPT,
          timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }],
          children: [{ key: 'helper', branch: 'ops/helper' }],
        }),
      ]);

      expect(seen).toEqual([{ timers: 0, created: 0 }]);
    });

    it('a dry run sends no notice, and reports no flag for running or paused sessions', async () => {
      await bound('watch');
      await bound('two', { live: false });

      await run([session(WITH_PROMPT), session({ key: 'two', branch: 'ops/two', ...WITH_PROMPT })], { dryRun: true });

      expectNothingSent();
      expect(restartFlags('watch')).toEqual({});
      expect(restartFlags('two')).toEqual({});
      expect(lines('Bootstrap: restart prompt skipped, session is not running')).toEqual([]);
    });
  });

  describe('R5 and the report', () => {
    it('a session and a timer removed from the config are one info line each, and binding and resource stay', async () => {
      await run([session({ timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }] })]);

      await run([]);

      const notices = lines('Bootstrap: bound but no longer in the config, left as is');
      expect(notices.map((n) => `${n.obj.kind}:${n.obj.key}`).sort()).toEqual(['session:watch', 'timer:watch/hourly']);
      expect(notices.every((n) => n.level === 'info')).toBe(true);
      expect(await countRows('bootstrap_bindings')).toBe(2);
      expect(world.sessions.size).toBe(1);
      expect(timers.listTimers()).toHaveLength(1);
    });

    it('nothing handed over: nothing runs and nothing is logged', async () => {
      logs = [];
      await runBootstrapSessions({ handoff: null, multiUser: false, deps: world.deps(bindings, timers), logger });

      expect(logs).toEqual([]);
    });

    it('an empty sessions section with nothing bound logs nothing', async () => {
      await run([]);

      expect(logs).toEqual([]);
    });

    it('R9: no line of any run (real, failing, marked, dry) carries a prompt, a restart prompt or an action text; the keys are in the same scanned log', async () => {
      const FULL_TREE = [
        session({
          prompts: { onCreate: PROMPT },
          timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }],
          children: [{ key: 'helper', branch: 'ops/helper', prompts: { onCreate: PROMPT }, timers: [{ key: 'tick', intervalSeconds: 5, action: ACTION }] }],
        }),
        session({ key: 'blocked', branch: 'ops/blocked', prompts: { onCreate: PROMPT } }),
        session({ key: 'marked', branch: 'ops/marked', orchestrator: true, prompts: { onCreate: PROMPT } }),
      ];
      world.branches.add('ops/blocked');
      world.failMark = true;
      await run(FULL_TREE);
      expect(lines('Bootstrap: orchestrator mark failed')).toHaveLength(1);
      // The dry run of the full config: its "would create" lines are the ones most likely to echo the text.
      await run([
        session({
          key: 'dry',
          branch: 'ops/dry',
          prompts: { onCreate: PROMPT },
          timers: [{ key: 'hourly', intervalSeconds: 3600, action: ACTION }],
          children: [{ key: 'dry-helper', branch: 'ops/dry-helper', prompts: { onCreate: PROMPT }, timers: [{ key: 'tick', intervalSeconds: 60, action: ACTION }] }],
        }),
      ], { dryRun: true });
      expect(lines('Bootstrap: would create').map((l) => l.obj.key).sort()).toEqual(['dry', 'dry-helper', 'dry-helper/tick', 'dry/hourly']);
      // A dry run over a session that exists and is running, with a timer that is not there yet: the one
      // path that reaches the timer's dry-run decision with a session id.
      await run([session({ prompts: { onCreate: PROMPT }, timers: [{ key: 'extra', intervalSeconds: 60, action: ACTION }] })], { dryRun: true });
      expect(entryLine('Bootstrap: would create', 'watch/extra')?.obj.kind).toBe('timer');

      // The restart prompt's paths on a running session: sent, failed by a throw that quotes it, refused, not running.
      const restarting = session({ prompts: { onRestart: RESTART } });
      await run([restarting]);
      expect(world.notices.map((n) => n.prompt)).toEqual([RESTART]);
      world.noticeResult = 'throw';
      await run([restarting]);
      world.noticeResult = 'refused';
      await run([restarting]);
      expect(lines('Bootstrap: restart prompt failed')).toHaveLength(1);
      for (const running of world.sessions.values()) running.live = false;
      await run([restarting]);
      expect(lines('Bootstrap: restart prompt skipped, session is not running')).toHaveLength(1);

      const text = JSON.stringify(allLogs);
      // Positive control, same scanned text: keys of real, failed, dry and timer entries are in it.
      for (const key of ['watch', 'helper', 'blocked', 'marked', 'dry', 'dry-helper', 'watch/hourly', 'watch/extra']) {
        expect(text).toContain(`"key":"${key}"`);
      }
      expect(text).not.toContain(PROMPT);
      expect(text).not.toContain(ACTION);
      expect(text).not.toContain(RESTART);
      expect(text).not.toContain('Message Callback');
      expect(text).not.toContain('ops/');
    });

    it('an unexpected error in one entry fails that entry only', async () => {
      const deps = world.deps(bindings, timers);
      let first = true;
      const flaky: BootstrapSessionDeps = {
        ...deps,
        sessions: {
          ...deps.sessions,
          sessionExists: async (id) => {
            if (first) {
              first = false;
              throw new TypeError('boom with a secret');
            }
            return deps.sessions.sessionExists(id);
          },
        },
      };
      await bindings.create({ kind: 'session', key: 'watch', resourceId: 'x', now: FIXED_NOW.toISOString() });
      logs = [];

      const records = await runBootstrapSessions({
        handoff: await handoffFor([
          session({ prompts: { onRestart: RESTART } }),
          session({ key: 'two', branch: 'ops/two' }),
        ]),
        multiUser: false,
        deps: flaky,
        logger,
      });

      // The entry that failed has a record all the same: the keeper completes it later.
      expect(records).toEqual([
        { key: 'watch', onRestart: RESTART },
        { key: 'two', sessionId: expect.any(String) },
      ]);
      expect(entryLine('Bootstrap: entry failed', 'watch')?.obj.reason).toBe('unexpected error (TypeError)');
      expect(JSON.stringify(logs)).not.toContain('secret');
      expect(entryLine('Bootstrap: created', 'two')).toBeDefined();
    });
  });
});
