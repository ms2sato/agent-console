/**
 * Test preload: the SESSION_ID orphan sweep does nothing in tests.
 *
 * The real `sweepOrphanProcesses` starts a subprocess that scans `/proc` of the whole host, once for every
 * stored session a `SessionManager` starts over or deletes. Here a call that injects no `runAsUserImpl`
 * starts no process and reports 0 swept. A call that injects one, or a test that called
 * `useRealOrphanSweep()`, reaches the real function; every other export of the module is the real one.
 *
 * `mock.module` is process-global, which is acceptable only in a preload: it applies before every test file,
 * so no file order changes the result. The factory loads the real module on its first import, not here: that
 * keeps the module's dependencies from being bound before a test file has installed its own mocks.
 */
import { afterEach, mock } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { isRealOrphanSweepRequested, resetRealOrphanSweep } from './real-orphan-sweep.js';

type Sweeper = typeof import('../../services/orphan-process-sweeper.js');

const sweeperPath = fileURLToPath(new URL('../../services/orphan-process-sweeper.ts', import.meta.url));

mock.module(sweeperPath, async () => {
  // The query makes this a separate module instance, which the registration above does not replace.
  const real = (await import(`${sweeperPath}?real`)) as Sweeper;
  const sweepOrphanProcesses: Sweeper['sweepOrphanProcesses'] = async (sessionId, username, opts = {}) => {
    if (opts.runAsUserImpl || isRealOrphanSweepRequested()) {
      return real.sweepOrphanProcesses(sessionId, username, opts);
    }
    return {
      killedCount: 0,
      raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
    };
  };
  return { ...real, sweepOrphanProcesses };
});

afterEach(resetRealOrphanSweep);
