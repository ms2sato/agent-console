/**
 * The keeper's listener over the real TODO repository. Spec: docs/design/bootstrap-config.md,
 * "Telling a person".
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { Kysely } from 'kysely';
import type { AppServerMessage, Session } from '@agent-console/shared';
import type { Database } from '../../../database/schema.js';
import { createDatabaseForTest } from '../../../database/connection.js';
import { SqliteTodoRepository } from '../../../repositories/sqlite-todo-repository.js';
import { validateId } from '../../inter-session-message-service.js';
import type { WorkerNotificationResult } from '../../session-manager.js';
import type { BootstrapEntryPlan } from '../apply-sessions.js';
import type { KeeperTrouble, KeptRecord } from '../managed-session-keeper.js';
import { createFolderNotice, createManagedSessionTelling, type ManagedSessionTellingDeps } from '../managed-session-telling.js';

const NOW = new Date('2027-01-01T00:00:00.000Z');
const AGENT_DOWN: KeeperTrouble = { kind: 'agent-down', key: 'watch', sessionId: 's-watch', workerId: 'w1', reason: 'limit' };
const AGENT_DOWN_ADVICE =
  "What you can do: see in the agent's terminal why it ends, then open the session to start it, or restart the server.";

type Sent = Parameters<ManagedSessionTellingDeps['ports']['sendSessionMessage']>[0];

const agentSession = (id: string, type: 'agent' | 'embedded-agent' | 'terminal' = 'agent') =>
  ({ id, title: `title of ${id}`, type: 'quick', workers: [{ id: `${id}-w`, type }] }) as unknown as Session;

describe('createManagedSessionTelling', () => {
  let db: Kysely<Database>;
  let todos: SqliteTodoRepository;
  let sessions: Map<string, Session>;
  let orchestrators: string[];
  let records: Map<string, KeptRecord>;
  let sent: Sent[];
  let broadcasts: AppServerMessage[];
  let lines: Array<{ level: string; fields: Record<string, unknown> }>;
  let answer: () => Promise<WorkerNotificationResult>;

  const plan = (key: string, parentKey?: string) =>
    ({ key, repository: 'app', ...(parentKey !== undefined ? { parentKey } : {}) }) as BootstrapEntryPlan;

  function telling(over: Partial<ManagedSessionTellingDeps> = {}) {
    const record = (level: string) => (fields: unknown) => void lines.push({ level, fields: fields as Record<string, unknown> });
    return createManagedSessionTelling({
      keeper: { record: (key) => records.get(key) },
      entries: new Map([['watch', plan('watch')], ['helper', plan('helper', 'watch')]]),
      ports: {
        bindings: { find: async () => ({ resourceId: 'repo-1' }) } as unknown as ManagedSessionTellingDeps['ports']['bindings'],
        repositories: { getRepository: () => ({ orchestratorSessionIds: orchestrators }) as never },
        sessions: { findSession: async (id) => sessions.get(id) },
        sendSessionMessage: async (params) => {
          sent.push(params);
          return answer();
        },
        now: () => NOW,
      },
      todos,
      serverUserId: () => 'server-user',
      broadcast: (msg) => broadcasts.push(msg),
      logger: { warn: record('warn'), debug: record('debug') },
      ...over,
    });
  }

  const open = () => todos.list({ status: 'open' });
  const events = (name: string) => lines.filter((line) => line.fields.event === name);

  beforeEach(async () => {
    db = await createDatabaseForTest();
    todos = new SqliteTodoRepository(db);
    sessions = new Map(['s-watch', 's-orc', 's-orc2', 's-helper'].map((id) => [id, agentSession(id)]));
    orchestrators = ['s-orc', 's-orc2'];
    records = new Map([
      ['watch', { key: 'watch', sessionId: 's-watch', gone: false, parentLinkNotUpdated: false, sessionGaveUp: false }],
    ]);
    sent = [];
    broadcasts = [];
    lines = [];
    answer = async () => ({ ok: true });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('leaves one global TODO of the server user and sends one message that asks for no reply', async () => {
    await telling()(AGENT_DOWN);

    const sentence =
      'The agent of config entry watch (session s-watch, worker w1) ended and the server does not start it again (limit).';
    const [todo, ...more] = await open();
    expect(more).toEqual([]);
    expect(todo!.id).toStartWith('managed-session:watch:agent-down:');
    expect(todo).toMatchObject({
      kind: 'action',
      scope: 'global',
      sessionId: 's-watch',
      createdBy: { userId: 'server-user' },
      title: 'An agent of a session of the bootstrap config is not started again',
      body: `At ${NOW.toISOString()}: ${sentence}\n\n${AGENT_DOWN_ADVICE}`,
    });
    expect(broadcasts).toEqual([{ type: 'todos-updated', sessionId: 's-watch' }]);
    expect(sent).toEqual([
      {
        from: sessions.get('s-watch')!,
        toSessionId: 's-orc',
        toWorkerId: 's-orc-w',
        content: `Sent by the server: ${sentence} A person may need to act; see the TODO list.`,
        noReply: true,
      },
    ]);
  });

  const TEXTS: Array<[KeeperTrouble, string, string, string]> = [
    [
      { kind: 'agent-down', key: 'watch', sessionId: 's-watch', workerId: 'w1', reason: 'cannot-run' },
      'An agent of a session of the bootstrap config is not started again',
      'The agent of config entry watch (session s-watch, worker w1) ended and the server does not start it again (cannot-run).',
      'fix the command of the agent, then open the session to start it.',
    ],
    [
      { kind: 'worker-not-created', key: 'watch', sessionId: 's-watch', reason: 'limit' },
      'A deleted agent of a session of the bootstrap config is not created again',
      'A deleted agent worker of config entry watch (session s-watch) is not created again (limit).',
      'see why a new agent does not last, then add the agent to the session by hand, or restart the server.',
    ],
    [
      { kind: 'worker-not-created', key: 'watch', sessionId: 's-watch', reason: 'agent-unresolved' },
      'A deleted agent of a session of the bootstrap config is not created again',
      'A deleted agent worker of config entry watch (session s-watch) is not created again (agent-unresolved).',
      'restore the agent the config entry names, or change the entry, then restart the server.',
    ],
    [
      { kind: 'session-not-created', key: 'watch', previousSessionId: 'old' },
      'A deleted session of the bootstrap config is not created again',
      'The deleted session of config entry watch (session old) is not created again: the limit of two creations in 24 hours is reached. The session no longer exists.',
      'the server tries again once 24 hours have passed since the first of the two. To have it now, restart the server; to drop it, remove the entry from the config and restart.',
    ],
    [
      { kind: 'session-still-missing', key: 'watch' },
      'A session of the bootstrap config is still missing',
      'The session of config entry watch has been missing for 20 minutes and could not be created yet; the server keeps trying.',
      'look in the server log for managed_session_recreate_failed, _blocked or _skipped, or "Bootstrap: entry failed", with this key, and check that the repository is registered.',
    ],
    [
      { kind: 'child-link', key: 'watch', sessionId: 's-watch', parentSessionId: 'p2' },
      'A child session may not report to its parent',
      'The session of config entry watch (session s-watch) could not be confirmed to report to session p2; its reports may not arrive.',
      'tell the session to report to session p2, or restart the server, which links it again if the session it still names no longer exists.',
    ],
    [
      { kind: 'session-not-resumed', key: 'watch', sessionId: 's-watch' },
      'A paused session of the bootstrap config is not resumed',
      'The session of config entry watch (session s-watch) is paused by the server and could not be resumed after repeated attempts; the server does not try again.',
      'see in the server log why the resume fails, then resume the session in the UI, or restart the server.',
    ],
  ];

  it.each(TEXTS)('%o has its title, sentence and advice', async (trouble, title, sentence, advice) => {
    await telling()(trouble);

    expect((await open())[0]).toMatchObject({
      title,
      body: `At ${NOW.toISOString()}: ${sentence}\n\nWhat you can do: ${advice}`,
    });
    expect(sent[0]!.content).toBe(`Sent by the server: ${sentence} A person may need to act; see the TODO list.`);
  });

  it('does not claim which parent a child that could not be read still names', async () => {
    // The start-up pass reports this when it could not read the child, so what the child names is not known.
    const findSession = async (id: string) => {
      if (id === 's-helper') throw new Error('unreadable');
      return sessions.get(id);
    };
    const ports = {
      bindings: { find: async () => ({ resourceId: 'repo-1' }) } as unknown as ManagedSessionTellingDeps['ports']['bindings'],
      repositories: { getRepository: () => ({ orchestratorSessionIds: orchestrators }) as never },
      sessions: { findSession },
      sendSessionMessage: async (params: Sent) => {
        sent.push(params);
        return answer();
      },
      now: () => NOW,
    };
    await telling({ ports })({ kind: 'child-link', key: 'helper', sessionId: 's-helper', parentSessionId: 's-watch' });

    const body = (await open())[0]!.body;
    expect(body).toContain('could not be confirmed to report to session s-watch');
    expect(body).not.toContain('names another parent');
    expect(sent[0]!.content).not.toContain('names another parent');
  });

  it('a start-up question sends the message and leaves no TODO of its own', async () => {
    await telling()({ kind: 'startup-question', key: 'watch', sessionId: 's-watch', workerId: 'w1' });

    expect(await open()).toEqual([]);
    expect(sent[0]!.content).toBe(
      'Sent by the server: The agent of config entry watch (session s-watch, worker w1) has been waiting for more than a minute at a question it asks on start-up. A person may need to act; see the TODO list.',
    );
  });

  it('keeps the TODO when the broken session is deleted, and makes no second one', async () => {
    await telling()(AGENT_DOWN);
    await todos.withdrawOpenSessionScoped('s-watch');
    await telling()({ ...AGENT_DOWN, sessionId: 's-next' });

    expect((await open()).map((todo) => todo.sessionId)).toEqual(['s-watch']);
    // The message is sent again: the state was entered again.
    expect(sent).toHaveLength(2);
  });

  it('makes a second TODO for another kind, another entry, and after the first is closed', async () => {
    const tell = telling();
    await tell(AGENT_DOWN);
    await tell({ kind: 'worker-not-created', key: 'watch', sessionId: 's-watch', reason: 'limit' });
    await tell({ ...AGENT_DOWN, key: 'helper' });
    expect(await open()).toHaveLength(3);

    const first = (await open()).find((todo) => todo.id.startsWith('managed-session:watch:agent-down:'))!;
    await todos.withdrawOpenById(first.id);
    await tell(AGENT_DOWN);
    expect(await open()).toHaveLength(3);
  });

  it.each(['session-not-created', 'session-still-missing'] as const)(
    'a %s TODO names no session, also when the entry had one; the sentence and the sender do',
    async (kind) => {
      await telling()({ kind, key: 'watch', previousSessionId: 'old' });

      const [todo] = await open();
      expect(todo!.sessionId).toBeNull();
      expect(broadcasts).toEqual([{ type: 'todos-updated', sessionId: null }]);
      expect(sent[0]!.from.id).toBe('old');
    },
  );

  it('a TODO of an entry that never had a session has none', async () => {
    await telling()({ kind: 'session-still-missing', key: 'watch' });

    expect((await open())[0]!.sessionId).toBeNull();
  });

  it('only sends the message without a TODO repository', async () => {
    await telling({ todos: null })(AGENT_DOWN);

    expect(sent).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it('a TODO that cannot be written is one warn line and the message still goes', async () => {
    const failing = {
      list: async () => [],
      create: async () => {
        throw new RangeError('no');
      },
    };
    await telling({ todos: failing })(AGENT_DOWN);

    expect(events('managed_telling_failed')).toEqual([
      {
        level: 'warn',
        fields: { event: 'managed_telling_failed', key: 'watch', kind: 'agent-down', part: 'todo', errorName: 'RangeError' },
      },
    ]);
    expect(sent).toHaveLength(1);
  });

  it('without the server user no TODO is made, with a warn line', async () => {
    await telling({ serverUserId: () => null })(AGENT_DOWN);

    expect(await open()).toEqual([]);
    expect(events('managed_telling_failed')).toHaveLength(1);
  });

  it.each(['refused', 'thrown'] as const)('a %s message is one warn line', async (how) => {
    answer = async () => {
      if (how === 'thrown') throw new TypeError('no');
      return { ok: false, error: 'no', reason: 'pty-inactive' };
    };
    await telling()(AGENT_DOWN);

    expect(events('managed_telling_failed').map((line) => line.fields.part)).toEqual(['message']);
    expect(sent).toHaveLength(1);
    expect(await open()).toHaveLength(1);
  });

  describe('the recipient', () => {
    it('of a child is its parent entry session', async () => {
      await telling()({ ...AGENT_DOWN, key: 'helper', sessionId: 's-helper' });

      expect(sent.map((m) => m.toSessionId)).toEqual(['s-watch']);
    });

    it('of a child whose parent entry holds no session is nobody', async () => {
      records.set('watch', { ...records.get('watch')!, gone: true });
      await telling()({ ...AGENT_DOWN, key: 'helper', sessionId: 's-helper' });

      expect(sent).toEqual([]);
      expect(await open()).toHaveLength(1);
      expect(events('managed_telling_no_recipient')).toEqual([
        { level: 'debug', fields: { event: 'managed_telling_no_recipient', key: 'helper', kind: 'agent-down' } },
      ]);
    });

    it('is the next mark when the first is the affected session itself', async () => {
      orchestrators = ['s-watch', 's-orc2'];
      await telling()(AGENT_DOWN);

      expect(sent.map((m) => m.toSessionId)).toEqual(['s-orc2']);
    });

    it('is the next mark when the first is deleted or has no agent worker', async () => {
      orchestrators = ['gone', 's-orc', 's-orc2'];
      sessions.set('s-orc', agentSession('s-orc', 'terminal'));
      await telling()(AGENT_DOWN);

      expect(sent.map((m) => m.toSessionId)).toEqual(['s-orc2']);
    });

    it('may be an embedded agent', async () => {
      sessions.set('s-orc', agentSession('s-orc', 'embedded-agent'));
      await telling()(AGENT_DOWN);

      expect(sent.map((m) => m.toSessionId)).toEqual(['s-orc']);
    });

    it.each([[[] as string[]], [['s-watch']]])('with the marks %j there is none: a TODO and a debug line only', async (marks) => {
      orchestrators = marks;
      await telling()(AGENT_DOWN);

      expect(sent).toEqual([]);
      expect(await open()).toHaveLength(1);
      expect(events('managed_telling_no_recipient')).toHaveLength(1);
    });
  });

  describe('the sender of a session that does not exist', () => {
    it('carries the last id and the entry label', async () => {
      await telling()({ kind: 'session-not-created', key: 'watch', previousSessionId: 'old' });

      expect(sent[0]!.from).toMatchObject({ id: 'old', title: 'config entry watch' });
    });

    it.each(['watch', 'a', '0.x_y-z', `a${'.'.repeat(63)}`])('for the key %s it has an id a message accepts', async (key) => {
      orchestrators = ['s-orc'];
      await telling({ entries: new Map([[key, plan(key)]]) })({ kind: 'session-still-missing', key });

      expect(sent[0]!.from.id).toBe(`config-entry-${key}`);
      expect(() => validateId(sent[0]!.from.id, 'fromSessionId')).not.toThrow();
    });
  });

  const FOLDER_SENTENCE =
    'The folder of config entry watch (session s-watch) was lost and was created again from its branch. Changes that were not committed are lost.';

  it('tells a folder created again, and that the set-up failed when it did', async () => {
    await telling()({ kind: 'folder-recreated', key: 'watch', sessionId: 's-watch', setUpFailed: true });

    const [todo] = await open();
    expect(todo!.title).toBe('A lost folder of a session of the bootstrap config was created again');
    expect(todo!.body).toContain(`${FOLDER_SENTENCE} The repository's set-up failed.`);
    expect(todo!.body).toContain("What you can do: check the session's work: what was not committed is gone.");
    expect(sent[0]!.content).toContain(`${FOLDER_SENTENCE} The repository's set-up failed.`);
  });

  for (const [reason, pausedByServer, advice] of [
    [
      'paused-by-person',
      false,
      'resume the session after restoring the folder, or leave it paused. A resume is refused while the folder is missing.',
    ],
    ['branch-gone', true, 'restore the branch; the server then creates the folder.'],
    ['branch-in-use', true, 'free the branch or the path, or unlock the worktree; the server then creates the folder.'],
    ['path-taken', true, 'free the branch or the path, or unlock the worktree; the server then creates the folder.'],
    ['worktree-locked', true, 'free the branch or the path, or unlock the worktree; the server then creates the folder.'],
    ['repeated-loss', false, 'find what removes the folder; the server tries again 24 hours after the last repair.'],
    [
      'add-failed',
      true,
      'see the server log; the server keeps trying. If the folder is there afterwards, it may be partly checked out: check it with git status.',
    ],
    ['cannot-check', false, 'see the server log; check that the repository is registered.'],
  ] as const) {
    it(`tells a folder that is not created again (${reason})`, async () => {
      await telling()({ kind: 'folder-not-recreated', key: 'watch', sessionId: 's-watch', reason, pausedByServer });

      const [todo] = await open();
      const sentence = `The folder of config entry watch (session s-watch) was lost and could not be created again (${reason}).`;
      expect(todo!.body).toContain(
        pausedByServer ? `${sentence} The session is paused by the server and is tried again.` : `${sentence}\n`,
      );
      expect(todo!.body).toContain(`What you can do: ${advice}`);
    });
  }

  it('sends the session\'s own agent the one message about its folder, asking for no reply', async () => {
    const notice = createFolderNotice({
      ports: {
        sessions: { findSession: async (id) => sessions.get(id) },
        sendSessionMessage: async (params) => {
          sent.push(params);
          return answer();
        },
      },
      logger: { warn: (fields: unknown) => void lines.push({ level: 'warn', fields: fields as Record<string, unknown> }) },
    });

    await notice('watch', 's-watch', false);

    expect(sent).toEqual([
      {
        from: sessions.get('s-watch')!,
        toSessionId: 's-watch',
        toWorkerId: 's-watch-w',
        content: `Sent by the server: ${FOLDER_SENTENCE}`,
        noReply: true,
      },
    ]);
    expect(lines).toEqual([]);

    await notice('watch', 'gone', false);
    expect(sent).toHaveLength(1);
    expect(events('managed_telling_failed')).toHaveLength(1);
  });

});
