/**
 * Tells a person what the session keeper cannot put right: one TODO and one session message. The only
 * listener of the keeper's `onTrouble`; it keeps no keeper state and changes none.
 * Spec: docs/design/bootstrap-config.md, "Telling a person".
 *
 * A sentence holds ids and the entry's key only.
 */
import { randomUUID } from 'node:crypto';
import { canReceiveNotifications, type AppServerMessage, type Session } from '@agent-console/shared';
import { createLogger } from '../../lib/logger.js';
import { toDeliveryStatus } from '../../lib/notification-delivery-status.js';
import { emitTodosUpdated } from '../../lib/todo-triggers.js';
import type { TodoRepository } from '../../repositories/todo-repository.js';
import type { BootstrapEntryPlan, BootstrapSessionDeps } from './apply-sessions.js';
import { holdsSession, type KeeperTrouble, type ManagedSessionKeeper } from './managed-session-keeper.js';

const defaultLogger = createLogger('bootstrap-keeper');

/** The kinds that leave a TODO; a start-up question has its own. */
type TodoKindOfTrouble = Exclude<KeeperTrouble['kind'], 'startup-question'>;

const TODO_TITLES: Record<TodoKindOfTrouble, string> = {
  'agent-down': 'A managed agent is not started again',
  'worker-not-created': 'A deleted agent worker of a managed session is not created again',
  'session-not-created': 'A deleted managed session is not created again',
  'session-still-missing': 'A managed session is still missing',
  'child-link': 'A child session still names another parent',
};

const TODO_ADVICE = 'What you can do: start the agent by hand, pause the session, or fix the bootstrap config.';

export interface ManagedSessionTellingDeps {
  keeper: Pick<ManagedSessionKeeper, 'record'>;
  /** The config's entries by key. */
  entries: ReadonlyMap<string, BootstrapEntryPlan>;
  ports: Pick<BootstrapSessionDeps, 'bindings' | 'sendSessionMessage' | 'now'> & {
    repositories: Pick<BootstrapSessionDeps['repositories'], 'getRepository'>;
    sessions: Pick<BootstrapSessionDeps['sessions'], 'findSession'>;
  };
  todos: Pick<TodoRepository, 'list' | 'create'> | null;
  /** The user the TODO belongs to; null when it cannot be resolved. */
  serverUserId(): string | null;
  broadcast(msg: AppServerMessage): void;
  logger?: Pick<ReturnType<typeof createLogger>, 'warn' | 'debug'>;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** The session the trouble is about, or the one the entry had last; undefined when it never had one. */
function affectedSessionId(trouble: KeeperTrouble): string | undefined {
  switch (trouble.kind) {
    case 'session-not-created':
    case 'session-still-missing':
      return trouble.previousSessionId;
    case 'agent-down':
    case 'worker-not-created':
    case 'child-link':
    case 'startup-question':
      return trouble.sessionId;
    default: {
      const _exhaustive: never = trouble;
      throw new Error(`Unhandled trouble: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function sentenceOf(trouble: KeeperTrouble): string {
  const { key } = trouble;
  switch (trouble.kind) {
    case 'agent-down':
      return `The agent of config entry ${key} (session ${trouble.sessionId}, worker ${trouble.workerId}) ended and the server does not start it again (${trouble.reason}).`;
    case 'worker-not-created':
      return `A deleted agent worker of config entry ${key} (session ${trouble.sessionId}) is not created again (${trouble.reason}).`;
    case 'session-not-created': {
      const session = trouble.previousSessionId === undefined ? '' : ` (session ${trouble.previousSessionId})`;
      return `The deleted session of config entry ${key}${session} is not created again: it was already created twice in 24 hours. The session no longer exists.`;
    }
    case 'session-still-missing':
      return `The session of config entry ${key} has been missing for 20 minutes and could not be created yet; the server keeps trying.`;
    case 'child-link':
      return `The session of config entry ${key} (session ${trouble.sessionId}) still names another parent than session ${trouble.parentSessionId}; its reports may not arrive.`;
    case 'startup-question':
      return `The agent of config entry ${key} (session ${trouble.sessionId}, worker ${trouble.workerId}) has been waiting for more than a minute at a question it asks on start-up.`;
    default: {
      const _exhaustive: never = trouble;
      throw new Error(`Unhandled trouble: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** Stands in as the sender for a session that does not exist. */
function absentSender(key: string, sessionId: string | undefined, now: Date): Session {
  return {
    type: 'quick',
    id: sessionId ?? `config-entry-${key}`,
    title: `config entry ${key}`,
    locationPath: '',
    status: 'inactive',
    activationState: 'hibernated',
    createdAt: now.toISOString(),
    workers: [],
    isShared: false,
    recoveryState: 'healthy',
    prepareForConversion: null,
  };
}

/** The listener to attach to the keeper. It never rejects. */
export function createManagedSessionTelling(deps: ManagedSessionTellingDeps): (trouble: KeeperTrouble) => Promise<void> {
  const logger = deps.logger ?? defaultLogger;
  const { ports } = deps;

  const failed = (trouble: KeeperTrouble, part: 'todo' | 'message', why: { errorName: string } | { reason: string }) =>
    logger.warn(
      { event: 'managed_telling_failed', key: trouble.key, kind: trouble.kind, part, ...why },
      'A person could not be told about a managed session',
    );

  /** A session that cannot be read counts as absent. */
  const findSession = async (sessionId: string): Promise<Session | undefined> => {
    try {
      return await ports.sessions.findSession(sessionId);
    } catch {
      return undefined;
    }
  };

  const leaveTodo = async (trouble: KeeperTrouble, sentence: string): Promise<void> => {
    const { todos } = deps;
    if (trouble.kind === 'startup-question' || todos === null) return;
    try {
      const prefix = `managed-session:${trouble.key}:${trouble.kind}:`;
      // Not by session: the open one may name an earlier session of the entry.
      if ((await todos.list({ status: 'open' })).some((todo) => todo.id.startsWith(prefix))) return;
      const userId = deps.serverUserId();
      if (userId === null) return failed(trouble, 'todo', { reason: 'the server user could not be resolved' });
      const sessionId = affectedSessionId(trouble) ?? null;
      await todos.create({
        id: `${prefix}${randomUUID()}`,
        kind: 'action',
        // Not session-scoped: deleting the broken session must not withdraw it.
        scope: 'global',
        title: TODO_TITLES[trouble.kind],
        body: `At ${ports.now().toISOString()}: ${sentence}\n\n${TODO_ADVICE}`,
        sessionId,
        createdBy: { userId },
        assigneeUserId: null,
      });
      emitTodosUpdated(deps.broadcast, sessionId);
    } catch (error) {
      failed(trouble, 'todo', { errorName: errorNameOf(error) });
    }
  };

  /** The sessions that may receive, in the order they are asked. */
  const candidates = async (key: string): Promise<readonly string[]> => {
    const plan = deps.entries.get(key);
    if (plan === undefined) return [];
    if (plan.parentKey !== undefined) {
      const parent = deps.keeper.record(plan.parentKey);
      return parent !== undefined && holdsSession(parent) ? [parent.sessionId] : [];
    }
    const repositoryId = (await ports.bindings.find('repository', plan.repository))?.resourceId;
    if (repositoryId === undefined) return [];
    return ports.repositories.getRepository(repositoryId)?.orchestratorSessionIds ?? [];
  };

  const findRecipient = async (key: string, affected: string | undefined) => {
    for (const sessionId of await candidates(key)) {
      if (sessionId === affected) continue;
      const worker = (await findSession(sessionId))?.workers.find(canReceiveNotifications);
      if (worker !== undefined) return { sessionId, workerId: worker.id };
    }
    return undefined;
  };

  const sendMessage = async (trouble: KeeperTrouble, sentence: string): Promise<void> => {
    try {
      const affected = affectedSessionId(trouble);
      const recipient = await findRecipient(trouble.key, affected);
      if (recipient === undefined) {
        logger.debug(
          { event: 'managed_telling_no_recipient', key: trouble.key, kind: trouble.kind },
          'There is no session to tell about a managed session',
        );
        return;
      }
      const existing = affected === undefined ? undefined : await findSession(affected);
      const delivery = await ports.sendSessionMessage({
        from: existing ?? absentSender(trouble.key, affected, ports.now()),
        toSessionId: recipient.sessionId,
        toWorkerId: recipient.workerId,
        content: `Sent by the server: ${sentence} A person may need to act; see the TODO list.`,
        noReply: true,
      });
      const status = toDeliveryStatus(delivery);
      if (!status.ok) failed(trouble, 'message', { reason: 'the message was refused' });
    } catch (error) {
      failed(trouble, 'message', { errorName: errorNameOf(error) });
    }
  };

  return async (trouble) => {
    const sentence = sentenceOf(trouble);
    await leaveTodo(trouble, sentence);
    await sendMessage(trouble, sentence);
  };
}
