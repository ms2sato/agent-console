import { describe, it, expect, beforeEach, afterEach, jest, setSystemTime } from 'bun:test';
import type { AgentActivityState, AppServerMessage, Todo } from '@agent-console/shared';
import type { CreateTodoParams, TodoRepository } from '../../repositories/todo-repository.js';
import type { InternalSession } from '../internal-types.js';
import { StartupQuestionTodo, STARTUP_QUESTION_TODO_DELAY_MS, type StartupQuestionTodoDeps } from '../startup-question-todo.js';

const SESSION = 's1';

function fakeTodos() {
  const items: Todo[] = [];
  const created: CreateTodoParams[] = [];
  const repository = {
    create: async (params: CreateTodoParams) => {
      created.push(params);
      const todo = { ...params, status: 'open' } as unknown as Todo;
      items.push(todo);
      return todo;
    },
    list: async () => [...items],
  } as unknown as TodoRepository;
  return { repository, items, created };
}

interface FakeWorker {
  id: string;
  type: 'agent';
  name: string;
  pty: object | null;
  activityDetector: { isStartupQuestion: () => boolean };
  asking: boolean;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('StartupQuestionTodo', () => {
  let todos: ReturnType<typeof fakeTodos>;
  let workers: Map<string, FakeWorker>;
  let session: InternalSession | undefined;
  let broadcasts: AppServerMessage[];
  let flags: { pausing: boolean; deleting: boolean; held: boolean };
  let subject: StartupQuestionTodo;

  function addWorker(id: string): FakeWorker {
    const worker: FakeWorker = {
      id,
      type: 'agent',
      name: `Agent ${id}`,
      pty: {},
      asking: true,
      activityDetector: { isStartupQuestion: () => worker.asking },
    };
    workers.set(id, worker);
    return worker;
  }

  function build(overrides: Partial<StartupQuestionTodoDeps> = {}): StartupQuestionTodo {
    return new StartupQuestionTodo({
      todoRepository: todos.repository,
      getSession: (id) => (id === SESSION ? session : undefined),
      isPausing: () => flags.pausing,
      isDeleting: () => flags.deleting,
      isConversionHeld: () => flags.held,
      broadcast: (msg) => broadcasts.push(msg),
      ...overrides,
    });
  }

  const enter = (workerId = 'w1', state: AgentActivityState = 'asking', startup = true) =>
    subject.observe(SESSION, workerId, state, startup);

  async function advance(ms: number): Promise<void> {
    jest.advanceTimersByTime(ms);
    await flush();
  }

  beforeEach(() => {
    jest.useFakeTimers();
    setSystemTime(new Date('2026-12-27T00:00:00.000Z'));
    todos = fakeTodos();
    workers = new Map();
    addWorker('w1');
    session = { id: SESSION, title: 'My session', createdBy: 'creator', initiatedBy: 'initiator', workers } as unknown as InternalSession;
    broadcasts = [];
    flags = { pausing: false, deleting: false, held: false };
    subject = build();
  });

  afterEach(() => {
    subject.dispose();
    jest.useRealTimers();
    setSystemTime();
  });

  it('creates nothing when the worker leaves asking at 59 999 ms', async () => {
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS - 1);
    enter('w1', 'idle', false);
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('creates one TODO at 60 000 ms and broadcasts it', async () => {
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS - 1);
    expect(todos.created).toEqual([]);
    await advance(1);

    expect(todos.created).toHaveLength(1);
    const [todo] = todos.created;
    expect(todo.id).toStartWith('startup-question:s1:w1:');
    expect(todo).toMatchObject({
      kind: 'action',
      scope: 'session',
      sessionId: SESSION,
      createdBy: { userId: 'initiator' },
      assigneeUserId: null,
      title: 'Answer the start-up question in the terminal',
    });
    expect(todo.body).toContain('At 2026-12-27T00:01:00.000Z the agent of session My session (worker Agent w1)');
    expect(broadcasts).toEqual([{ type: 'todos-updated', sessionId: SESSION }]);
  });

  it('uses the creator when there is no initiator, and the session id when there is no title', async () => {
    session = { id: SESSION, createdBy: 'creator', workers } as unknown as InternalSession;
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created[0]?.createdBy).toEqual({ userId: 'creator' });
    expect(todos.created[0]?.body).toContain('session s1 (worker');
  });

  it('creates nothing without a user to create it for', async () => {
    session = { id: SESSION, workers } as unknown as InternalSession;
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created).toEqual([]);
  });

  it('adds none while an open one exists for the worker', async () => {
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);
    enter('w1', 'idle', false);
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created).toHaveLength(1);
  });

  it('a second entry without leaving does not restart or add a timer', async () => {
    enter();
    await advance(30_000);
    enter();
    expect(jest.getTimerCount()).toBe(1);
    await advance(30_000);

    expect(todos.created).toHaveLength(1);
  });

  it('starts the minute again after leaving and re-entering', async () => {
    enter();
    await advance(45_000);
    enter('w1', 'idle', false);
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS - 1);
    expect(todos.created).toEqual([]);
    await advance(1);

    expect(todos.created).toHaveLength(1);
  });

  it('does not arm for a question that is not the start-up one', () => {
    enter('w1', 'asking', false);

    expect(jest.getTimerCount()).toBe(0);
  });

  it('runs one timer per worker and creates one TODO for each', async () => {
    addWorker('w2');
    enter('w1');
    enter('w2');
    expect(jest.getTimerCount()).toBe(2);
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created.map((t) => t.id.split(':')[2])).toEqual(['w1', 'w2']);
  });

  it.each([
    ['a conversion hold covers the worker', () => { flags.held = true; }],
    ['the session is pausing', () => { flags.pausing = true; }],
    ['the session is being deleted', () => { flags.deleting = true; }],
    ['the session is gone', () => { session = undefined; }],
    ['the worker is gone', () => { workers.delete('w1'); }],
    ['the terminal is gone', () => { workers.get('w1')!.pty = null; }],
    ['the question is no longer on screen', () => { workers.get('w1')!.asking = false; }],
  ])('creates nothing when %s', async (_name, change) => {
    enter();
    change();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(todos.created).toEqual([]);
  });

  it('a cancel while the open TODOs are being read creates nothing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    subject = build({
      todoRepository: { ...todos.repository, list: async () => { await gate; return []; } } as TodoRepository,
    });
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);
    subject.cancel('w1');
    release();
    await flush();

    expect(todos.created).toEqual([]);
  });

  it('terminal ending at 30 s leaves no timer and no TODO', async () => {
    enter();
    await advance(30_000);
    subject.cancel('w1');

    expect(jest.getTimerCount()).toBe(0);
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);
    expect(todos.created).toEqual([]);
  });

  it('dispose leaves no timer, and none is armed afterwards', () => {
    enter();
    subject.dispose();
    expect(jest.getTimerCount()).toBe(0);
    enter();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does nothing, and does not throw, without a TODO repository', async () => {
    subject = build({ todoRepository: null });
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(broadcasts).toEqual([]);
  });

  it('swallows a repository failure', async () => {
    subject = build({
      todoRepository: { list: async () => { throw new Error('db down'); } } as unknown as TodoRepository,
    });
    enter();
    await advance(STARTUP_QUESTION_TODO_DELAY_MS);

    expect(broadcasts).toEqual([]);
  });
});
