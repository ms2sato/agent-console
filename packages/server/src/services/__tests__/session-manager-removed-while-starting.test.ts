/**
 * Topic-split test for `SessionManager`: a start that is still running when its
 * worker is deleted or restarted gives way, and leaves no terminal and no file.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { appendFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { registerJobHandlers } from '../../jobs/handlers.js';
import type { JobQueue } from '../../jobs/index.js';
import {
  h,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  spawnCount,
  beforeClose,
  EMBEDDED_DEF,
} from './conversion-hold-harness.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { InternalPtyWorker } from '../worker-types.js';

const workerManager = () => h.manager['workerManager'];
const lifecycleDeps = () => h.manager['workerLifecycleManager']['deps'];

/** The prompt and token files a start of an elevated user has written and nothing has deleted. */
let files: Set<string>;
let writes: string[];
const filesOf = (workerId: string) => [...files].filter((path) => path.includes(workerId));
const writesOf = (workerId: string) => writes.filter((path) => path.includes(workerId)).length;

/** Make the call number `nth` of `target[name]` from now wait, then run it. */
function hold<T extends object>(target: T, name: keyof T, nth = 1) {
  const bag = target as Record<string, (...args: unknown[]) => unknown>;
  const original = bag[name as string]!;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeClose.push(async () => gate.resolve());
  let calls = 0;
  bag[name as string] = async (...args: unknown[]) => {
    calls += 1;
    if (calls === nth) {
      reached.resolve();
      await gate.promise;
    }
    return original.apply(target, args);
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** The output files and manifests of a worker that are on disk. */
function outputFilesOf(workerId: string, dir = '/test/config'): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = `${dir}/${String(name)}`;
    if (statSync(path).isDirectory()) return outputFilesOf(workerId, path);
    return String(name).includes(workerId) ? [path] : [];
  });
}

/** Keep the cleanup jobs a deletion schedules, and run them later through the real handler. */
function captureCleanupJobs() {
  const handlers = new Map<string, (payload: unknown) => Promise<void>>();
  const queue = lifecycleDeps().getJobQueue()!;
  registerJobHandlers(
    { registerHandler: (type: string, handler: (payload: unknown) => Promise<void>) => handlers.set(type, handler) } as unknown as JobQueue,
    lifecycleDeps().workerOutputFileManager,
  );
  const jobs: Array<() => Promise<void>> = [];
  spyOn(queue, 'enqueue').mockImplementation(async (type, payload) => {
    jobs.push(async () => handlers.get(type)!(payload));
    return 'job-id';
  });
  return async () => {
    for (const job of jobs.splice(0)) await job();
  };
}

type Seams = {
  assertSpawnCwdFn: (...args: unknown[]) => Promise<void>;
  lookupOsUserFn: (...args: unknown[]) => Promise<unknown>;
};
const seams = () => workerManager() as unknown as Seams;

/** A session with an agent worker and then a terminal worker. */
async function sessionWithBoth() {
  const session = await createSession({ createdBy: h.ownerId });
  const agentId = workerOfType(session, 'agent').id;
  const terminal = await h.manager.createWorker(session.id, { type: 'terminal', name: 'shell' });
  return { sessionId: session.id, agentId, terminalId: terminal!.id };
}

const inSession = (sessionId: string, workerId: string) => h.manager.getWorker(sessionId, workerId) !== undefined;
const ptyIn = (sessionId: string, workerId: string) =>
  (h.manager.getWorker(sessionId, workerId) as InternalPtyWorker).pty as MockPty | null;

function installFiles(): void {
  const originalAuthMode = process.env.AUTH_MODE;
  beforeEach(() => {
    process.env.AUTH_MODE = 'multi-user';
    files = new Set();
    writes = [];
    const manager = workerManager() as unknown as Record<string, unknown>;
    manager.assertSpawnCwdFn = async () => {};
    manager.lookupOsUserFn = async (username: string) => ({ uid: 1001, gid: 1001, homeDir: `/home/${username}` });
    manager.runAsUserImpl = async (opts: { command: string }) => {
      const written = /cat > '([^']+)'/.exec(opts.command)?.[1];
      const deleted = /^rm -rf -- '([^']+)'/.exec(opts.command)?.[1];
      if (written) {
        files.add(written);
        writes.push(written);
      }
      if (deleted) files.delete(deleted);
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
    };
  });
  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });
}

describe('SessionManager: a resume whose worker is restarted while its start is held', () => {
  installConversionHoldHarness();
  installFiles();

  // Catches: an activation that does not look, after its waits, for the restart that replaced its worker object.
  it.each(['assertSpawnCwdFn', 'lookupOsUserFn'] as const)(
    'leaves the one terminal of the restart, and writes nothing after it (held at %s)',
    async (wait) => {
      const { sessionId, agentId, terminalId } = await sessionWithBoth();
      await h.manager.pauseSession(sessionId, 'user');
      const spawnsBefore = spawnCount();
      const held = hold(seams(), wait);

      const resume = h.manager.resumeSession(sessionId);
      await held.reached;
      await h.manager.restartAgentWorker(sessionId, agentId, 'continue');
      const replacement = h.manager.getWorker(sessionId, agentId);
      const writesAfterRestart = writesOf(agentId);
      held.release();

      expect(await resume).not.toBeNull();
      expect(h.manager.getWorker(sessionId, agentId)).toBe(replacement);
      expect(ptyIn(sessionId, agentId)).not.toBeNull();
      expect(ptyIn(sessionId, terminalId)).not.toBeNull();
      expect(spawnCount()).toBe(spawnsBefore + 2);
      expect(writesOf(agentId)).toBe(writesAfterRestart);
      expect(filesOf(agentId)).toHaveLength(1);
      expect(outputFilesOf(agentId)).not.toEqual([]);
    },
  );
});

describe('SessionManager: a worker deleted while a resume starts it', () => {
  installConversionHoldHarness();
  installFiles();

  // Catches: an activation that does not refuse a deleted worker; a refusal that fails the resume;
  // a refused start that leaves the token file it wrote.
  it.each([
    ['agent', 1],
    ['terminal', 2],
  ] as const)('starts no terminal for the deleted %s worker, and resumes the other one', async (type, nth) => {
    const { sessionId, agentId, terminalId } = await sessionWithBoth();
    const [deleted, other] = type === 'agent' ? [agentId, terminalId] : [terminalId, agentId];
    await h.manager.pauseSession(sessionId, 'user');
    const spawnsBefore = spawnCount();
    const held = hold(seams(), 'assertSpawnCwdFn', nth);

    const resume = h.manager.resumeSession(sessionId);
    await held.reached;
    expect(await h.manager.deleteWorker(sessionId, deleted)).toBe(true);
    held.release();

    expect(await resume).not.toBeNull();
    expect(inSession(sessionId, deleted)).toBe(false);
    expect(ptyIn(sessionId, other)).not.toBeNull();
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(filesOf(deleted)).toEqual([]);
  });

  // Catches: a refused start that leaves the output manifest its load writes again after the deletion.
  it.each(['agent', 'terminal'] as const)('leaves no output file for a %s worker deleted while its output is loaded', async (type) => {
    const { sessionId, agentId, terminalId } = await sessionWithBoth();
    const deleted = type === 'agent' ? agentId : terminalId;
    await h.manager.pauseSession(sessionId, 'user');
    const outputs = lifecycleDeps().workerOutputFileManager;
    const load = outputs.getEpoch.bind(outputs);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(outputs, 'getEpoch').mockImplementation(async (...args) => {
      if (args[1] === deleted) {
        reached.resolve();
        await gate.promise;
      }
      return load(...args);
    });

    const resume = h.manager.resumeSession(sessionId);
    await reached.promise;
    expect(await h.manager.deleteWorker(sessionId, deleted)).toBe(true);
    gate.resolve();

    expect(await resume).not.toBeNull();
    expect(outputFilesOf(deleted)).toEqual([]);
  });

  /** A resume held while it loads the output of the worker to delete, with the deletion held before its save. */
  async function resumeRefusedDuringDeletion(type: 'agent' | 'terminal') {
    const { sessionId, agentId, terminalId } = await sessionWithBoth();
    const deleted = type === 'agent' ? agentId : terminalId;
    await h.manager.pauseSession(sessionId, 'user');
    const [log] = outputFilesOf(deleted).filter((path) => path.endsWith('.log'));
    appendFileSync(log, 'history of the worker');
    const history = readFileSync(log, 'utf-8');
    const runCleanupJobs = captureCleanupJobs();
    const outputs = lifecycleDeps().workerOutputFileManager;
    const load = outputs.getEpoch.bind(outputs);
    const loading = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    beforeClose.push(async () => loaded.resolve());
    spyOn(outputs, 'getEpoch').mockImplementation(async (...args) => {
      if (args[1] === deleted) {
        loading.resolve();
        await loaded.promise;
      }
      return load(...args);
    });

    const resume = h.manager.resumeSession(sessionId);
    await loading.promise;
    const deletion = hold(lifecycleDeps().interSessionMessageService, 'deleteWorkerMessages');
    const deleting = h.manager.deleteWorker(sessionId, deleted);
    await deletion.reached;
    loaded.resolve();
    expect(await resume).not.toBeNull();
    return { sessionId, deleted, log, history, deleting, releaseDeletion: deletion.release, runCleanupJobs };
  }

  // Catches: a refused start that deletes the output while the deletion can still fail.
  it.each(['agent', 'terminal'] as const)('keeps the history of a %s worker whose deletion then fails', async (type) => {
    const held = await resumeRefusedDuringDeletion(type);
    const persist = lifecycleDeps().persistSession;
    spyOn(lifecycleDeps(), 'persistSession').mockImplementation(async (session, trx) => {
      if (!session.workers.has(held.deleted)) throw new Error('save failed');
      return persist(session, trx);
    });

    held.releaseDeletion();
    await expect(held.deleting).rejects.toThrow('save failed');

    expect(inSession(held.sessionId, held.deleted)).toBe(true);
    expect(readFileSync(held.log, 'utf-8')).toBe(held.history);
  });

  // Guard: the deletion's own cleanup job runs after what the refused start wrote.
  it.each(['agent', 'terminal'] as const)('leaves nothing of a %s worker once that deletion has succeeded', async (type) => {
    const held = await resumeRefusedDuringDeletion(type);
    held.releaseDeletion();
    expect(await held.deleting).toBe(true);
    await held.runCleanupJobs();

    expect(outputFilesOf(held.deleted)).toEqual([]);
  });
});

describe('SessionManager: a restart and a deletion of one worker', () => {
  installConversionHoldHarness();
  installFiles();

  /** A restart held right before the spawn of its new worker object. */
  async function heldRestart() {
    const { sessionId, agentId } = await sessionWithBoth();
    const spawnsBefore = spawnCount();
    const held = hold(seams(), 'assertSpawnCwdFn');
    const restart = h.manager.restartAgentWorker(sessionId, agentId, 'continue');
    await held.reached;
    return { sessionId, agentId, spawnsBefore, restart, release: held.release };
  }

  const holdDeletion = () => hold(lifecycleDeps().interSessionMessageService, 'deleteWorkerMessages');

  // Catches: a mark dropped when a successful deletion ends; a restart that puts its worker back;
  // a refused restart that leaves the output file it reset.
  it('starts nothing for a restart released after the deletion has finished', async () => {
    const { sessionId, agentId, spawnsBefore, restart, release } = await heldRestart();
    expect(await h.manager.deleteWorker(sessionId, agentId)).toBe(true);
    release();

    expect(await restart).toBeNull();
    expect(inSession(sessionId, agentId)).toBe(false);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(filesOf(agentId)).toEqual([]);
    expect(outputFilesOf(agentId)).toEqual([]);
  });

  // Catches: a restart that puts its new object into the session without looking at the mark again, when the
  // deletion came after that object's terminal had started.
  it('stops the new terminal of a restart whose worker is deleted right after it started', async () => {
    const { sessionId, agentId } = await sessionWithBoth();
    const manager = workerManager();
    const activate = manager.activateAgentWorkerPty.bind(manager);
    const reached = Promise.withResolvers<MockPty>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(manager, 'activateAgentWorkerPty').mockImplementationOnce(async (worker, params) => {
      const result = await activate(worker, params);
      reached.resolve(worker.pty as MockPty);
      await gate.promise;
      return result;
    });
    const restart = h.manager.restartAgentWorker(sessionId, agentId, 'continue');
    const started = await reached.promise;
    expect(await h.manager.deleteWorker(sessionId, agentId)).toBe(true);
    gate.resolve();

    expect(await restart).toBeNull();
    expect(started.killed).toBe(true);
    expect(inSession(sessionId, agentId)).toBe(false);
    expect(filesOf(agentId)).toEqual([]);
    expect(outputFilesOf(agentId)).toEqual([]);
  });

  // Catches: a restart that goes on to stop, reset and prepare a worker deleted after the restart began.
  it('stops nothing and resets nothing for a restart whose worker is deleted before its kill', async () => {
    const { sessionId, agentId } = await sessionWithBoth();
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    // The second call is the one after the restart has read its worker, right before the kill.
    spyOn(workerManager(), 'pendingExitWork')
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        reached.resolve();
        return gate.promise;
      });
    const restart = h.manager.restartAgentWorker(sessionId, agentId, 'continue');
    await reached.promise;
    expect(await h.manager.deleteWorker(sessionId, agentId)).toBe(true);
    const reset = spyOn(lifecycleDeps().workerOutputFileManager, 'resetWorkerOutput');
    const killed = spyOn(workerManager(), 'killWorker');
    gate.resolve();

    expect(await restart).toBeNull();
    expect(killed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  // Catches: a mark check placed before the current-conversation question instead of right before the kill.
  it('stops nothing and resets nothing for a restart whose worker is deleted during the conversation question', async () => {
    const { sessionId, agentId } = await sessionWithBoth();
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(lifecycleDeps(), 'adoptCurrentConversation').mockImplementationOnce(() => {
      reached.resolve();
      return gate.promise;
    });
    const restart = h.manager.restartAgentWorker(sessionId, agentId, 'continue');
    await reached.promise;
    expect(await h.manager.deleteWorker(sessionId, agentId)).toBe(true);
    const reset = spyOn(lifecycleDeps().workerOutputFileManager, 'resetWorkerOutput');
    const killed = spyOn(workerManager(), 'killWorker');
    gate.resolve();

    expect(await restart).toBeNull();
    expect(killed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  // Catches: an attach that does not answer "not found" for a marked id. Without that it starts over in a loop
  // that never yields, so the run hangs instead of failing.
  it('answers "not found" to an attach while the deletion is running', async () => {
    const { sessionId, agentId } = await sessionWithBoth();
    const spawnsBefore = spawnCount();
    const deletion = holdDeletion();
    const deleted = h.manager.deleteWorker(sessionId, agentId);
    await deletion.reached;

    expect(await h.manager.restoreWorker(sessionId, agentId)).toMatchObject({ success: false, errorCode: 'WORKER_NOT_FOUND' });
    deletion.release();
    expect(await deleted).toBe(true);
    expect(spawnCount()).toBe(spawnsBefore);
  });

  // Catches: a mark set after the deletion's first wait.
  it('starts nothing for a restart released while the deletion is running', async () => {
    const { sessionId, agentId, spawnsBefore, restart, release } = await heldRestart();
    const deletion = holdDeletion();
    const deleted = h.manager.deleteWorker(sessionId, agentId);
    await deletion.reached;
    release();

    expect(await restart).toBeNull();
    deletion.release();
    expect(await deleted).toBe(true);
    expect(inSession(sessionId, agentId)).toBe(false);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(filesOf(agentId)).toEqual([]);
  });

  // Catches: a restart that does not refuse a marked id at its entry, and so resets or deletes the output.
  it.each([
    ['as a terminal agent', (s: string, w: string) => h.manager.restartAgentWorker(s, w, 'continue')],
    ['as an embedded agent', (s: string, w: string) => h.manager.restartAgentWorkerAsEmbedded(s, w, EMBEDDED_DEF.id)],
  ] as const)('answers "not found" to a restart %s requested while the deletion is running', async (_name, restartIt) => {
    const { sessionId, agentId } = await sessionWithBoth();
    const spawnsBefore = spawnCount();
    const deletion = holdDeletion();
    const deleted = h.manager.deleteWorker(sessionId, agentId);
    await deletion.reached;
    const outputs = lifecycleDeps().workerOutputFileManager;
    const reset = spyOn(outputs, 'resetWorkerOutput');
    const dropped = spyOn(outputs, 'deleteWorkerOutput');

    expect(await restartIt(sessionId, agentId)).toBeNull();
    expect(reset).not.toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
    deletion.release();
    expect(await deleted).toBe(true);
    expect(inSession(sessionId, agentId)).toBe(false);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(filesOf(agentId)).toEqual([]);
  });

  // Guard, passing without the mark too. Catches: a mark kept after a deletion that failed.
  it('restarts the worker after a deletion of it failed', async () => {
    const { sessionId, agentId } = await sessionWithBoth();
    spyOn(lifecycleDeps().interSessionMessageService, 'deleteWorkerMessages').mockImplementationOnce(async () => {});
    spyOn(lifecycleDeps().annotationService, 'clearAnnotations').mockImplementationOnce(() => {
      throw new Error('deletion failed');
    });

    await expect(h.manager.deleteWorker(sessionId, agentId)).rejects.toThrow('deletion failed');

    expect(await h.manager.restartAgentWorker(sessionId, agentId, 'continue')).not.toBeNull();
    expect(ptyIn(sessionId, agentId)).not.toBeNull();
  });

  const OTHER_DEF = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model' };

  // Catches: an embedded source restarted during its deletion, which the check before the kill does not reach.
  it('answers "not found" to a restart of an embedded worker as a terminal agent requested during its deletion', async () => {
    const session = await createSession({ createdBy: h.ownerId, embedded: true });
    const workerId = workerOfType(session, 'embedded-agent').id;
    const deletion = holdDeletion();
    const deleted = h.manager.deleteWorker(session.id, workerId);
    await deletion.reached;
    const dropped = spyOn(lifecycleDeps().workerOutputFileManager, 'deleteWorkerOutput');

    expect(await h.manager.restartAgentWorker(session.id, workerId, 'fresh', CLAUDE_CODE_AGENT_ID)).toBeNull();
    expect(dropped).not.toHaveBeenCalled();
    deletion.release();
    expect(await deleted).toBe(true);
  });

  // Catches: a deletion during the terminal's start that fails the restart, or leaves the output file it created.
  it('answers "not found" when the worker is deleted while its terminal is starting after an embedded one', async () => {
    const session = await createSession({ createdBy: h.ownerId, embedded: true });
    const workerId = workerOfType(session, 'embedded-agent').id;
    const spawnsBefore = spawnCount();
    const held = hold(seams(), 'assertSpawnCwdFn');
    const restart = h.manager.restartAgentWorker(session.id, workerId, 'fresh', CLAUDE_CODE_AGENT_ID);
    await held.reached;
    expect(await h.manager.deleteWorker(session.id, workerId)).toBe(true);
    held.release();

    expect(await restart).toBeNull();
    expect(spawnCount()).toBe(spawnsBefore);
    expect(filesOf(workerId)).toEqual([]);
    expect(outputFilesOf(workerId)).toEqual([]);
  });

  // Catches: a restart path that puts its new worker into the session without looking at the mark again.
  it.each([
    ['a terminal agent as an embedded agent', false, (s: string, w: string) => h.manager.restartAgentWorkerAsEmbedded(s, w, EMBEDDED_DEF.id)],
    ['an embedded agent as a terminal agent', true, (s: string, w: string) => h.manager.restartAgentWorker(s, w, 'fresh', CLAUDE_CODE_AGENT_ID)],
    ['an embedded agent as another one', true, (s: string, w: string) => h.manager.restartAgentWorkerAsEmbedded(s, w, OTHER_DEF.id)],
  ] as const)('does not put %s back into the session after its deletion', async (_name, embedded, restartIt) => {
    const session = await createSession({ createdBy: h.ownerId, embedded });
    const workerId = workerOfType(session, embedded ? 'embedded-agent' : 'agent').id;
    const definitions = lifecycleDeps().embeddedAgentManager;
    const original = definitions.getEmbeddedAgent.bind(definitions);
    spyOn(definitions, 'getEmbeddedAgent').mockImplementation((id: string) => (id === OTHER_DEF.id ? OTHER_DEF : original(id)));
    const activate = spyOn(lifecycleDeps(), 'activateEmbeddedAgentWorker').mockImplementation(async () => {});
    const spawnsBefore = spawnCount();
    const held = hold(lifecycleDeps().workerOutputFileManager, 'deleteWorkerOutput');

    const restart = restartIt(session.id, workerId);
    await held.reached;
    expect(await h.manager.deleteWorker(session.id, workerId)).toBe(true);
    held.release();

    expect(await restart).toBeNull();
    expect(inSession(session.id, workerId)).toBe(false);
    expect(outputFilesOf(workerId)).toEqual([]);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(activate).not.toHaveBeenCalled();
  });
});

describe('SessionManager: rolling back a resume when one terminal cannot be stopped', () => {
  installConversionHoldHarness();

  // Catches: a rollback that stops at the first failed stop.
  it('stops the others, writes the row as paused and gives the fixed text', async () => {
    const { sessionId, terminalId } = await sessionWithBoth();
    await h.manager.pauseSession(sessionId, 'user');
    const manager = workerManager();
    let terminalPty: MockPty | undefined;
    spyOn(h.manager.getSessionRepository(), 'save').mockImplementationOnce(async () => {
      terminalPty = ptyIn(sessionId, terminalId)!;
      spyOn(manager, 'killWorker').mockImplementationOnce(async () => {
        throw new Error('stop failed');
      });
      throw new Error('save failed');
    });

    await expect(h.manager.resumeSession(sessionId)).rejects.toMatchObject({ code: 'session_start_failed' });

    expect(terminalPty!.killed).toBe(true);
    expect(h.manager.getSession(sessionId)).toBeUndefined();
    const row = await h.manager.getSessionRepository().findById(sessionId);
    expect(row?.pausedAt).toBeDefined();
    expect(row?.serverPid ?? null).toBeNull();
  });
});

describe('SessionManager: no pause or deletion can fall between a start\'s spawn and its place in the session', () => {
  installConversionHoldHarness();

  /**
   * Look from the first macrotask after the next spawn: the earliest point at which a request, a timer or an
   * I/O completion could begin a pause or a deletion.
   */
  function lookAfterNextSpawn(sessionId: string) {
    const initialised = new Set<string>();
    const outputs = lifecycleDeps().workerOutputFileManager;
    const initialise = outputs.initializeWorkerOutput.bind(outputs);
    spyOn(outputs, 'initializeWorkerOutput').mockImplementation((...args) => {
      initialised.add(args[1]);
      return initialise(...args);
    });
    const userMode = workerManager()['userMode'];
    const spawn = userMode.spawnPty.bind(userMode);
    const seen = Promise.withResolvers<{ inSession: boolean; outputInitCalled: boolean }>();
    spyOn(userMode, 'spawnPty').mockImplementationOnce((options) => {
      const pty = spawn(options);
      setImmediate(() => {
        const worker = [...h.manager['sessions'].get(sessionId)!.workers.values()].find(
          (w) => (w.type === 'agent' || w.type === 'terminal') && w.pty === pty,
        );
        seen.resolve({ inSession: worker !== undefined, outputInitCalled: worker !== undefined && initialised.has(worker.id) });
      });
      return pty;
    });
    return seen.promise;
  }

  const addAgent = (sessionId: string) => h.manager.createWorker(sessionId, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID });
  const addShell = (sessionId: string) => h.manager.createWorker(sessionId, { type: 'terminal' });

  // Catches: a wait that spans a turn of the event loop (I/O, a timer), added between the spawn and `session.workers.set`, where the new terminal is in no session
  // that a pause or a deletion could stop it from.
  it.each([
    ['a new agent worker', (s: string) => addAgent(s)],
    ['a new shell worker', (s: string) => addShell(s)],
    ['a restarted agent worker', (s: string, a: string) => h.manager.restartAgentWorker(s, a, 'continue')],
  ] as const)('has %s in the session before the next turn of the event loop', async (_name, start) => {
    const { sessionId, agentId } = await sessionWithBoth();
    const seen = lookAfterNextSpawn(sessionId);
    await start(sessionId, agentId);
    expect((await seen).inSession).toBe(true);
  });

  // Catches: a wait that spans a turn of the event loop, added before the output initialisation is called, where a deletion's cleanup could run
  // ahead of it and the initialisation then leave files behind.
  it.each([
    ['agent', addAgent],
    ['shell', addShell],
  ] as const)('has called the output initialisation of a new %s worker before the next turn of the event loop', async (_name, add) => {
    const { sessionId } = await sessionWithBoth();
    const seen = lookAfterNextSpawn(sessionId);
    await add(sessionId);
    expect((await seen).outputInitCalled).toBe(true);
  });

  // Catches: an output cleanup that does not queue behind an initialisation already holding the worker's lock.
  it.each(['session', 'worker'] as const)(
    'leaves no output file when the %s is deleted while a new worker\'s output is being initialised',
    async (deleted) => {
      const { sessionId } = await sessionWithBoth();
      const outputs = lifecycleDeps().workerOutputFileManager;
      const runCleanupJobs = captureCleanupJobs();
      // `ensureWorkerDir` is the first thing done while the lock is held.
      const ensureWorkerDir = outputs['ensureWorkerDir'].bind(outputs);
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      beforeClose.push(async () => gate.resolve());
      outputs['ensureWorkerDir'] = async (...args) => {
        reached.resolve();
        await gate.promise;
        return ensureWorkerDir(...args);
      };
      const starting = h.manager.createWorker(sessionId, { type: 'terminal' }).catch(() => null);
      await reached.promise;
      const workerId = [...h.manager['sessions'].get(sessionId)!.workers.keys()].at(-1)!;
      if (deleted === 'session') expect(await h.manager.deleteSession(sessionId)).toBe(true);
      else expect(await h.manager.deleteWorker(sessionId, workerId)).toBe(true);
      const cleaning = runCleanupJobs();
      // Long enough for a cleanup that does not wait for the lock to finish.
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate.resolve();
      await cleaning;
      await starting;

      expect(outputFilesOf(workerId)).toEqual([]);
    },
  );
});
