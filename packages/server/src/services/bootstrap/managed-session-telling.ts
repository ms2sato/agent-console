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
  'agent-down': 'An agent of a session of the bootstrap config is not started again',
  'worker-not-created': 'A deleted agent of a session of the bootstrap config is not created again',
  'session-not-created': 'A deleted session of the bootstrap config is not created again',
  'session-still-missing': 'A session of the bootstrap config is still missing',
  'child-link': 'A child session may not report to its parent',
  'session-not-resumed': 'A paused session of the bootstrap config is not resumed',
  'folder-recreated': 'A lost folder of a session of the bootstrap config was created again',
  'folder-not-recreated': 'A lost folder of a session of the bootstrap config is not created again',
};

type TroubleOf<K extends KeeperTrouble['kind']> = Extract<KeeperTrouble, { kind: K }>;

const AGENT_DOWN_ADVICE: Record<TroubleOf<'agent-down'>['reason'], string> = {
  limit: "see in the agent's terminal why it ends, then open the session to start it, or restart the server.",
  'cannot-run': 'fix the command of the agent, then open the session to start it.',
};

const WORKER_NOT_CREATED_ADVICE: Record<TroubleOf<'worker-not-created'>['reason'], string> = {
  limit: 'see why a new agent does not last, then add the agent to the session by hand, or restart the server.',
  'agent-unresolved': 'restore the agent the config entry names, or change the entry, then restart the server.',
};

const FOLDER_ADVICE: Record<TroubleOf<'folder-not-recreated'>['reason'], string> = {
  'paused-by-person':
    'resume the session after restoring the folder, or leave it paused. A resume is refused while the folder is missing.',
  'branch-gone': 'restore the branch; the server then creates the folder.',
  'branch-in-use': 'free the branch or the path, or unlock the worktree; the server then creates the folder.',
  'path-taken': 'free the branch or the path, or unlock the worktree; the server then creates the folder.',
  'worktree-locked': 'free the branch or the path, or unlock the worktree; the server then creates the folder.',
  'repeated-loss': 'find what removes the folder; the server tries again 24 hours after the last repair.',
  'add-failed':
    'see the server log; the server keeps trying. If the folder is there afterwards, it may be partly checked out: check it with git status.',
  'cannot-check': 'see the server log; check that the repository is registered.',
};

function folderRecreatedSentence(key: string, sessionId: string, setUpFailed: boolean): string {
  const sentence = `The folder of config entry ${key} (session ${sessionId}) was lost and was created again from its branch. Changes that were not committed are lost.`;
  return setUpFailed ? `${sentence} The repository's set-up failed.` : sentence;
}

function adviceOf(trouble: Exclude<KeeperTrouble, { kind: 'startup-question' }>): string {
  switch (trouble.kind) {
    case 'agent-down':
      return AGENT_DOWN_ADVICE[trouble.reason];
    case 'worker-not-created':
      return WORKER_NOT_CREATED_ADVICE[trouble.reason];
    case 'session-not-created':
      return 'the server tries again once 24 hours have passed since the first of the two. To have it now, restart the server; to drop it, remove the entry from the config and restart.';
    case 'session-still-missing':
      return 'look in the server log for managed_session_recreate_failed, _blocked or _skipped, or "Bootstrap: entry failed", with this key, and check that the repository is registered.';
    case 'child-link':
      return `tell the session to report to session ${trouble.parentSessionId}, or restart the server, which links it again if the session it still names no longer exists.`;
    case 'session-not-resumed':
      return 'see in the server log why the resume fails, then resume the session in the UI, or restart the server.';
    case 'folder-recreated':
      return "check the session's work: what was not committed is gone.";
    case 'folder-not-recreated':
      return FOLDER_ADVICE[trouble.reason];
    default: {
      const _exhaustive: never = trouble;
      throw new Error(`Unhandled trouble: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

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
    case 'session-not-resumed':
    case 'folder-recreated':
    case 'folder-not-recreated':
      return trouble.sessionId;
    default: {
      const _exhaustive: never = trouble;
      throw new Error(`Unhandled trouble: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** The session a TODO names: none when it no longer exists. */
function todoSessionId(trouble: KeeperTrouble): string | null {
  if (trouble.kind === 'session-not-created' || trouble.kind === 'session-still-missing') return null;
  return trouble.sessionId;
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
      return `The deleted session of config entry ${key}${session} is not created again: the limit of two creations in 24 hours is reached. The session no longer exists.`;
    }
    case 'session-still-missing':
      return `The session of config entry ${key} has been missing for 20 minutes and could not be created yet; the server keeps trying.`;
    case 'child-link':
      return `The session of config entry ${key} (session ${trouble.sessionId}) could not be confirmed to report to session ${trouble.parentSessionId}; its reports may not arrive.`;
    case 'session-not-resumed':
      return `The session of config entry ${key} (session ${trouble.sessionId}) is paused by the server and could not be resumed after repeated attempts; the server does not try again.`;
    case 'folder-recreated':
      return folderRecreatedSentence(key, trouble.sessionId, trouble.setUpFailed);
    case 'folder-not-recreated': {
      const sentence = `The folder of config entry ${key} (session ${trouble.sessionId}) was lost and could not be created again (${trouble.reason}).`;
      return trouble.pausedByServer ? `${sentence} The session is paused by the server and is tried again.` : sentence;
    }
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
      // An entry key cannot contain ":" (BOOTSTRAP_KEY_PATTERN), so one key and kind's prefix cannot begin another's.
      const prefix = `managed-session:${trouble.key}:${trouble.kind}:`;
      // Not by session: the open one may name an earlier session of the entry.
      if ((await todos.list({ status: 'open' })).some((todo) => todo.id.startsWith(prefix))) return;
      const userId = deps.serverUserId();
      if (userId === null) return failed(trouble, 'todo', { reason: 'the server user could not be resolved' });
      const sessionId = todoSessionId(trouble);
      await todos.create({
        id: `${prefix}${randomUUID()}`,
        kind: 'action',
        // Not session-scoped: deleting the broken session must not withdraw it.
        scope: 'global',
        title: TODO_TITLES[trouble.kind],
        body: `At ${ports.now().toISOString()}: ${sentence}\n\nWhat you can do: ${adviceOf(trouble)}`,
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

export interface FolderNoticeDeps {
  ports: Pick<BootstrapSessionDeps, 'sendSessionMessage'> & {
    sessions: Pick<BootstrapSessionDeps['sessions'], 'findSession'>;
  };
  logger?: Pick<ReturnType<typeof createLogger>, 'warn'>;
}

/**
 * The one message to the affected session's own agent after its folder was created again and it runs:
 * the same sentence, the same sender, no reply asked. It never rejects.
 */
export function createFolderNotice(deps: FolderNoticeDeps) {
  const logger = deps.logger ?? defaultLogger;
  return async (key: string, sessionId: string, setUpFailed: boolean): Promise<void> => {
    const failed = (why: { errorName: string } | { reason: string }) =>
      logger.warn(
        { event: 'managed_telling_failed', key, kind: 'folder-recreated', part: 'message', ...why },
        'The agent of a managed session could not be told about its folder',
      );
    try {
      const session = await deps.ports.sessions.findSession(sessionId);
      const worker = session?.workers.find(canReceiveNotifications);
      if (session === undefined || worker === undefined) return failed({ reason: 'the session has no agent' });
      const delivery = await deps.ports.sendSessionMessage({
        from: session,
        toSessionId: sessionId,
        toWorkerId: worker.id,
        content: `Sent by the server: ${folderRecreatedSentence(key, sessionId, setUpFailed)}`,
        noReply: true,
      });
      if (!toDeliveryStatus(delivery).ok) failed({ reason: 'the message was refused' });
    } catch (error) {
      failed({ errorName: errorNameOf(error) });
    }
  };
}
