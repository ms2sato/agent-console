/**
 * What a graceful stop leaves in the database: every session in this server's
 * memory with no process ids, and every other row as it was.
 *
 * Reach, measured by mutation (each case below names what it alone catches):
 * with the converter not wired to the manager's disposed flag, the running,
 * no-PTY-worker, sealed, in-flight and later-save cases fail.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyProvider } from '../../__tests__/utils/mock-pty.js';
import { buildPersistedQuickSession, buildPersistedTerminalWorker } from '../../__tests__/utils/build-test-data.js';
import { createTestContext, shutdownAppContext, type AppContext } from '../../app-context.js';
import type { InternalSession } from '../internal-types.js';

const CONFIG_DIR = '/test/config';
const WORK_DIR = '/test/work';

describe('SessionManager.persistSessionsForShutdown', () => {
  let context: AppContext;

  beforeEach(async () => {
    setupMemfs({ [`${CONFIG_DIR}/.keep`]: '', [`${WORK_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    context = await createTestContext({ ptyProvider: createMockPtyProvider() });
  });

  afterEach(async () => {
    await shutdownAppContext(context);
    cleanupMemfs();
  });

  async function createRunningSession(): Promise<string> {
    const session = await context.sessionManager.createSession({ type: 'quick', locationPath: WORK_DIR });
    await context.sessionManager.createWorker(session.id, { type: 'terminal', name: 'Shell' });
    return session.id;
  }

  async function sessionRow(id: string) {
    return context.db.selectFrom('sessions').selectAll().where('id', '=', id).executeTakeFirst();
  }

  async function workerPids(sessionId: string): Promise<Array<number | null>> {
    const rows = await context.db.selectFrom('workers').select('pid').where('session_id', '=', sessionId).execute();
    return rows.map((row) => row.pid);
  }

  /** The live object, to drive the one save of a live session directly. */
  function internals(id: string) {
    const manager = context.sessionManager as unknown as {
      sessions: Map<string, InternalSession>;
      persistSession(session: InternalSession): Promise<void>;
      sessionSaveGate: import('../session-save-gate.js').SessionSaveGate;
    };
    const session = manager.sessions.get(id)!;
    return { manager, session };
  }

  async function stop(): Promise<void> {
    context.sessionManager.dispose();
    await context.sessionManager.persistSessionsForShutdown();
  }

  it('saves a running session with no server pid, no worker pids and no paused time', async () => {
    const id = await createRunningSession();
    expect((await sessionRow(id))!.server_pid).toBe(process.pid);
    expect((await workerPids(id)).filter((pid) => pid !== null)).toHaveLength(2);

    await stop();

    const row = (await sessionRow(id))!;
    expect(row.server_pid).toBeNull();
    expect(row.paused_at).toBeNull();
    const pids = await workerPids(id);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    expect(pids.every((pid) => pid === null)).toBe(true);
  });

  // Fails, with the transaction case, when the write also clears every other row.
  it("leaves the rows of sessions that are not in this server's memory as they are", async () => {
    const others = [
      buildPersistedQuickSession({
        id: 'paused',
        serverPid: null,
        pausedAt: '2026-01-01T00:05:00.000Z',
      }),
      buildPersistedQuickSession({
        id: 'orphaned',
        serverPid: 4_000_001,
        recoveryState: 'orphaned',
      }),
      buildPersistedQuickSession({
        id: 'other-server',
        serverPid: 4_000_002,
        workers: [buildPersistedTerminalWorker({ id: 'other-terminal', pid: 4_000_003 })],
      }),
    ];
    for (const other of others) await context.sessionRepository.save(other);
    const rows = () => context.db.selectFrom('sessions').selectAll().orderBy('id').execute();
    const before = await rows();
    await createRunningSession();

    await stop();

    const after = (await rows()).filter((row) => others.some((other) => other.id === row.id));
    expect(after).toEqual(before);
    expect(await workerPids('other-server')).toEqual([4_000_003]);
  });

  it('writes nothing when there is no session in memory', async () => {
    const save = spyOn(context.sessionRepository, 'save');

    await stop();

    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
  });

  it('clears the server pid of a session with no PTY worker', async () => {
    const id = await createRunningSession();
    const { session } = internals(id);
    for (const [workerId, worker] of session.workers) {
      if (worker.type !== 'git-diff') session.workers.delete(workerId);
    }

    await stop();

    expect((await sessionRow(id))!.server_pid).toBeNull();
    expect(await workerPids(id)).toEqual([null]);
  });

  it('saves no ids from a save that starts after the shutdown write', async () => {
    const id = await createRunningSession();
    await stop();
    const { manager, session } = internals(id);

    await manager.persistSession(session);

    expect((await sessionRow(id))!.server_pid).toBeNull();
    expect((await workerPids(id)).every((pid) => pid === null)).toBe(true);
  });

  // Both saves wait for the connection together, so the order they land in is
  // the database's, not the order of these statements finishing by themselves.
  it('ends with no ids when a save is still in flight at the shutdown write', async () => {
    const id = await createRunningSession();
    const { manager, session } = internals(id);
    const original = context.sessionRepository.save.bind(context.sessionRepository);
    const shapes: Array<{ serverPid: number | null | undefined; workerPids: number }> = [];
    const landed: number[] = [];
    const save = spyOn(context.sessionRepository, 'save').mockImplementation(async (persisted, executor) => {
      const index = shapes.push({
        serverPid: persisted.serverPid,
        workerPids: persisted.workers.filter((w) => 'pid' in w && w.pid !== null).length,
      }) - 1;
      await original(persisted, executor);
      landed.push(index);
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holding = context.db.transaction().execute(() => held);

    const earlier = manager.persistSession(session);
    // Built already, with the ids, and not yet written.
    expect(shapes).toEqual([{ serverPid: process.pid, workerPids: 2 }]);
    expect(landed).toEqual([]);
    const stopping = stop();
    release();
    await Promise.all([holding, earlier, stopping]);

    expect(shapes[1]).toEqual({ serverPid: null, workerPids: 0 });
    expect(landed).toEqual([0, 1]);
    expect((await sessionRow(id))!.server_pid).toBeNull();
    expect((await workerPids(id)).every((pid) => pid === null)).toBe(true);
    save.mockRestore();
  });

  // The only case that fails when a sealed refusal is not skipped.
  it('does not write back a session whose saves are sealed, and still saves the others', async () => {
    const deleted = await createRunningSession();
    const kept = await createRunningSession();
    const { manager, session } = internals(deleted);
    await manager.sessionSaveGate.sealWhenIdle(session, () => undefined, 'deletion');
    await context.sessionRepository.delete(deleted);

    await stop();

    expect(await sessionRow(deleted)).toBeUndefined();
    expect((await sessionRow(kept))!.server_pid).toBeNull();
  });

  // The only case that fails when the saves are not in a transaction.
  it('writes all sessions in one transaction, so a failing save rejects and changes no row', async () => {
    const first = await createRunningSession();
    await createRunningSession();
    const original = context.sessionRepository.save.bind(context.sessionRepository);
    let calls = 0;
    const save = spyOn(context.sessionRepository, 'save').mockImplementation(async (session, executor) => {
      if (++calls === 2) throw new Error('disk full');
      await original(session, executor);
    });

    await expect(stop()).rejects.toThrow('disk full');

    expect((await sessionRow(first))!.server_pid).toBe(process.pid);
    save.mockRestore();
  });
});
