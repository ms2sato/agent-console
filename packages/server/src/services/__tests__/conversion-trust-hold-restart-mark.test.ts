/**
 * Topic-split test for `ConversionTrustHolds`: how the flush of a restarted
 * worker starts. Drives the hold directly, with its collaborators faked.
 */
import { describe, it, expect, mock, afterEach } from 'bun:test';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { ConversionTrustHolds, type ConversionTrustHoldDeps } from '../conversion-trust-hold.js';
import type { InternalSession } from '../internal-types.js';
import type { InternalAgentWorker } from '../worker-types.js';

const SESSION_ID = 'session-1';
const WORKER_ID = 'worker-1';

function setup() {
  const worker = {
    id: WORKER_ID,
    type: 'agent',
    agentId: CLAUDE_CODE_AGENT_ID as string,
    pty: { pid: 1 },
    postInjectionOutputWaiters: new Set<() => void>(),
  };
  const session = {
    id: SESSION_ID,
    createdBy: 'shared-user',
    locationPath: '/repo',
    workers: new Map([[WORKER_ID, worker as unknown as InternalAgentWorker]]),
  } as unknown as InternalSession;
  const listBySession = mock(async () => []);
  const deleteByIds = mock(async () => {});
  const writeInput = mock(() => true);
  const holds = new ConversionTrustHolds({
    repository: { listBySession, deleteByIds } as unknown as ConversionTrustHoldDeps['repository'],
    todoRepository: null,
    getSession: () => session,
    isPausing: () => false,
    isSharedUserId: () => true,
    resolveSpawnUsername: async () => 'shared',
    getRepositoryEnvVars: async () => ({}),
    spawnPty: () => {
      throw new Error('not spawned here');
    },
    getPathResolver: () => {
      throw new Error('nothing is typed here');
    },
    waitForWorkerReady: async () => {},
    writeInput,
    broadcast: () => {},
    canLook: async () => true,
    readConfigDir: async () => ({ ok: true, dir: '/config' }),
    readLive: async () => ({ kind: 'none' }),
  });
  return { holds, session, worker, listBySession, deleteByIds, writeInput };
}

describe('ConversionTrustHolds: the start of a restarted worker\'s flush', () => {
  let current: ConversionTrustHolds | undefined;
  afterEach(() => current?.dispose());

  // Not reachable through `restartAgentWorker` today; this pins the entry check.
  // Reach: with `|| superseded()` removed from the entry check, "leaves a later
  // restart's mark alone when the gate does not apply to the worker" fails.
  it("leaves a later restart's mark alone when the gate does not apply to the worker", async () => {
    const { holds, session, worker, listBySession, deleteByIds, writeInput } = setup();
    current = holds;
    const first = holds.markRestarting(session, worker as unknown as InternalAgentWorker);
    const second = holds.markRestarting(session, worker as unknown as InternalAgentWorker);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    worker.agentId = 'another-agent';

    await holds.flushRestartedWorker(SESSION_ID, WORKER_ID, false, first);

    expect(holds.storesNotifications(SESSION_ID, WORKER_ID)).toBe(true);
    await holds.storeWhileHeld(SESSION_ID, WORKER_ID, async () => {});
    expect(second!.stored).toBe(1);
    expect(listBySession).not.toHaveBeenCalled();
    expect(deleteByIds).not.toHaveBeenCalled();
    expect(writeInput).not.toHaveBeenCalled();
  });

  // Reach: returning at entry when `mark` is undefined fails this test.
  it('gates a held worker when there is no mark at all', async () => {
    const { holds } = setup();
    current = holds;

    await holds.flushRestartedWorker(SESSION_ID, WORKER_ID, true, undefined);

    expect(holds.isHeld(SESSION_ID, WORKER_ID)).toBe(true);
  });

  // Reach: with `this.disposed ||` removed from the entry check, this test fails.
  it('does nothing after dispose', async () => {
    const { holds, listBySession } = setup();
    holds.dispose();

    await holds.flushRestartedWorker(SESSION_ID, WORKER_ID, false, undefined);

    expect(listBySession).not.toHaveBeenCalled();
    expect(holds.isHeld(SESSION_ID, WORKER_ID)).toBe(false);
  });
});
