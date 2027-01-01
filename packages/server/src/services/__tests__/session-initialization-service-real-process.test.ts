/**
 * `SessionInitializationService.sweepSessionProcesses` against a real process: it asserts on the real `/proc`,
 * so it runs in the real-fs `bun test` invocation (`packages/server/package.json`).
 */
import { describe, expect, it } from 'bun:test';
import * as os from 'node:os';
import { buildPersistedQuickSession } from '../../__tests__/utils/build-test-data.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { useRealOrphanSweep } from '../../__tests__/utils/real-orphan-sweep.js';
import { SessionInitializationService } from '../session-initialization-service.js';

describe('SessionInitializationService.sweepSessionProcesses with a real process', () => {
  it('defaults to the real sweepOrphanProcesses when sweepImpl is not provided', async () => {
    await assertRealFs('session-initialization-service default sweep wiring');
    // The default wiring (opts.sweepImpl ?? sweepOrphanProcesses): only the real sweep can end a
    // process that carries the session's marker. The username equals the server-process user, so
    // `shouldElevateForUser` bypasses elevation.
    useRealOrphanSweep();
    const session = buildPersistedQuickSession({
      id: `sweep-default-${crypto.randomUUID()}`,
      locationPath: '/some/path',
    });
    const marked = Bun.spawn(['sleep', '60'], {
      env: { ...process.env, AGENT_CONSOLE_SESSION_ID: session.id },
    });

    try {
      const count = await SessionInitializationService.sweepSessionProcesses(
        session,
        async () => os.userInfo().username,
      );

      expect(count).toBe(1);
    } finally {
      marked.kill('SIGKILL');
      await marked.exited;
    }
    // The real sweep reads every process on the host.
  }, 30_000);
});
