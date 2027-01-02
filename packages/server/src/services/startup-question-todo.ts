/**
 * Tells a person by one TODO that an agent has waited for a minute at a question it asks on start-up
 * (for example, whether to trust the folder). It never answers the question, and it never closes the TODO.
 *
 * One timer per worker, from entering `asking` on a start-up question until the worker leaves `asking`, its
 * terminal ends, or the server shuts down.
 *
 * See docs/design/session-pause-resume.md "Start-up question".
 */
import { randomUUID } from 'crypto';
import type { AgentActivityState, AppServerMessage, Todo } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { emitTodosUpdated } from '../lib/todo-triggers.js';
import type { TodoRepository } from '../repositories/todo-repository.js';
import type { InternalSession } from './internal-types.js';
import type { InternalAgentWorker } from './worker-types.js';

const logger = createLogger('startup-question-todo');

export const STARTUP_QUESTION_TODO_DELAY_MS = 60_000;

const TODO_TITLE = 'Answer the start-up question in the terminal';
const todoIdPrefix = (sessionId: string, workerId: string) => `startup-question:${sessionId}:${workerId}:`;
const todoBody = (at: string, session: string, worker: string) =>
  `At ${at} the agent of session ${session} (worker ${worker}) had been waiting for more than a minute at a question it asks on start-up (for example, whether to trust the folder). Notices to the agent wait while the question is on screen. Give the answer in the session's terminal; AgentConsole does not answer for you. Close this TODO when it is answered.`;

export interface StartupQuestionTodoDeps {
  todoRepository: TodoRepository | null;
  getSession: (sessionId: string) => InternalSession | undefined;
  isPausing: (sessionId: string) => boolean;
  isDeleting: (sessionId: string) => boolean;
  isConversionHeld: (sessionId: string, workerId: string) => boolean;
  broadcast: (msg: AppServerMessage) => void;
  /**
   * The wait is over and the question is still shown, whether or not a TODO is open. Called once per
   * session until every worker it was called for has left the question.
   */
  onStillWaiting?: (sessionId: string, workerId: string) => void;
}

/** The identity of one armed wait: a fire that is no longer the worker's entry was cancelled. */
interface Wait {
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class StartupQuestionTodo {
  private readonly waits = new Map<string, Wait>();
  /** Workers found still waiting, with their session, until they leave the question. */
  private readonly reported = new Map<string, string>();
  private disposed = false;

  constructor(private readonly deps: StartupQuestionTodoDeps) {}

  /** Called on every activity state change of a terminal worker. */
  observe(sessionId: string, workerId: string, state: AgentActivityState, isStartupQuestion: boolean): void {
    if (state !== 'asking' || !isStartupQuestion) {
      this.cancel(workerId);
      return;
    }
    if (this.disposed || this.waits.has(workerId)) return;
    const wait: Wait = { timer: undefined };
    wait.timer = setTimeout(() => void this.fire(sessionId, workerId, wait), STARTUP_QUESTION_TODO_DELAY_MS);
    this.waits.set(workerId, wait);
  }

  cancel(workerId: string): void {
    clearTimeout(this.waits.get(workerId)?.timer);
    this.waits.delete(workerId);
    this.reported.delete(workerId);
  }

  /** Server shutdown. No timer is armed afterwards. */
  dispose(): void {
    this.disposed = true;
    for (const workerId of [...this.waits.keys()]) this.cancel(workerId);
  }

  private async fire(sessionId: string, workerId: string, wait: Wait): Promise<void> {
    try {
      await this.createTodo(sessionId, workerId, () => this.waits.get(workerId) === wait);
    } catch (err) {
      logger.error({ sessionId, workerId, err }, 'Failed to create the start-up question TODO');
    } finally {
      if (this.waits.get(workerId) === wait) this.waits.delete(workerId);
    }
  }

  private async createTodo(sessionId: string, workerId: string, stillWaiting: () => boolean): Promise<void> {
    if (!this.waitingWorker(sessionId, workerId)) return;
    this.report(sessionId, workerId);
    const todos = this.deps.todoRepository;
    if (!todos) return;
    if ((await this.openTodos(todos, sessionId, workerId)).length > 0) return;
    if (!stillWaiting()) return;
    const found = this.waitingWorker(sessionId, workerId);
    if (!found) return;
    const { session, worker } = found;
    const userId = session.initiatedBy ?? session.createdBy;
    if (userId === undefined) {
      logger.warn({ sessionId, workerId }, 'No user to create the start-up question TODO for');
      return;
    }
    await todos.create({
      id: `${todoIdPrefix(sessionId, workerId)}${randomUUID()}`,
      kind: 'action',
      scope: 'session',
      title: TODO_TITLE,
      body: todoBody(new Date().toISOString(), session.title ?? sessionId, worker.name),
      sessionId,
      createdBy: { userId },
      assigneeUserId: null,
    });
    emitTodosUpdated(this.deps.broadcast, sessionId);
  }

  private report(sessionId: string, workerId: string): void {
    const sessionReported = [...this.reported.values()].includes(sessionId);
    this.reported.set(workerId, sessionId);
    if (sessionReported) return;
    try {
      this.deps.onStillWaiting?.(sessionId, workerId);
    } catch (err) {
      logger.warn({ sessionId, workerId, err }, 'Reporting a waiting agent failed');
    }
  }

  /** The session and worker, only while the worker's terminal still shows its start-up question. */
  private waitingWorker(
    sessionId: string,
    workerId: string,
  ): { session: InternalSession; worker: InternalAgentWorker } | undefined {
    const session = this.deps.getSession(sessionId);
    if (!session || this.deps.isPausing(sessionId) || this.deps.isDeleting(sessionId)) return undefined;
    const worker = session.workers.get(workerId);
    if (worker?.type !== 'agent' || !worker.pty || !worker.activityDetector?.isStartupQuestion()) return undefined;
    // The conversion's own TODO speaks for this dialog.
    if (this.deps.isConversionHeld(sessionId, workerId)) return undefined;
    return { session, worker };
  }

  private async openTodos(todos: TodoRepository, sessionId: string, workerId: string): Promise<Todo[]> {
    const prefix = todoIdPrefix(sessionId, workerId);
    const open = await todos.list({ status: 'open', sessionId });
    return open.filter((todo) => todo.id.startsWith(prefix));
  }
}
