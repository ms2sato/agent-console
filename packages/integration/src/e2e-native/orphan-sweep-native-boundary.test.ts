/**
 * Pins that the server's no-op orphan sweep reaches this package through `setup-native.ts`: without it the real sweep
 * would scan the host's `/proc` here and no other test would fail.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { sweepOrphanProcesses } from '@agent-console/server/src/services/orphan-process-sweeper';

describe('orphan sweep in integration tests', () => {
  it('starts no process by default', async () => {
    const spawn = spyOn(Bun, 'spawn');
    try {
      // A scan root that holds no process: a real sweep here would still read nothing of the host's.
      await sweepOrphanProcesses('noop-pin', null, { procRootOverride: '/nonexistent-proc-root' });

      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });
});
