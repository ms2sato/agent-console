/**
 * Pins `utils/noop-orphan-sweep-preload.ts`: in tests the orphan sweep starts no process unless the test asks
 * for the real one, and that request ends with the test.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from 'bun:test';
import { sweepOrphanProcesses } from '../services/orphan-process-sweeper.js';
import { useRealOrphanSweep } from './utils/real-orphan-sweep.js';

/** A scan root that holds no process, so the real sweep here reads nothing of the host's. */
const EMPTY_PROC_ROOT = '/nonexistent-proc-root';

describe('orphan sweep in tests', () => {
  let spawn: Mock<typeof Bun.spawn>;

  beforeEach(() => {
    spawn = spyOn(Bun, 'spawn');
  });

  afterEach(() => {
    spawn.mockRestore();
  });

  const sweep = () => sweepOrphanProcesses('noop-pin', null, { procRootOverride: EMPTY_PROC_ROOT });

  it('starts no process by default', async () => {
    const result = await sweep();

    expect(result.killedCount).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('runs the real sweep after useRealOrphanSweep()', async () => {
    useRealOrphanSweep();

    const result = await sweep();

    expect(result.raw.exitCode).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.failing('a test that asked for the real sweep and then failed', () => {
    useRealOrphanSweep();
    throw new Error('fails on purpose');
  });

  it('is a no-op again in the test after that failure', async () => {
    await sweep();

    expect(spawn).not.toHaveBeenCalled();
  });
});
