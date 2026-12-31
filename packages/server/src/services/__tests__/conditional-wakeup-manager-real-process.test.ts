import { describe, it, expect, afterEach, jest } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { ConditionalWakeupManager } from '../conditional-wakeup-manager.js';
import { spawnAsUser, type SpawnAsUserFn } from '../privilege-elevation.js';
import { checkFolder } from '../../lib/folder-check.js';

/**
 * Real-process regression for Issue #2393: cancelling a wakeup must
 * terminate the WHOLE condition-check process tree, including a
 * backgrounded grandchild, not just the top-level `sh -c` process.
 *
 * Modeled on `scripts/smoke/check-run-process-elevated-group-kill.ts`'s
 * `procLive` / `waitUntilGone` helpers -- duplicated locally per
 * `test-trigger.md`'s guidance (never import a test helper from
 * `scripts/`). Real fs (`/proc`) per `test-trigger.md`'s real-fs exception
 * convention: runs in the package's second `bun test` invocation.
 *
 * Polarity (measured): temporarily reverted `killCurrentProcess` to the
 * pre-fix one-liner (`record.subprocess.kill(); stored.pendingTermination =
 * Promise.resolve(true);`, bypassing `terminateProcessTree`) with this test
 * unchanged. Result: the grandchild SURVIVES `deleteWakeup`, and the test
 * hits bun:test's default 5000ms test timeout waiting for it to disappear
 * (`waitUntilGone`'s own 5s poll never gets to return `false` cleanly --
 * the test framework's timeout fires first). Restored afterward; `diff`
 * against the pre-revert backup showed byte-for-byte identity.
 */

/** Alive = /proc/<pid>/stat exists and its state is not Z (zombie) or X (dead). */
function procLive(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return false;
  }
  const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
  return state !== 'Z' && state !== 'X';
}

async function waitUntilGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!procLive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !procLive(pid);
}

async function waitFor<T>(read: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for output');
}

function parseGrandchildPid(output: string): number | undefined {
  const nums = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+$/.test(l))
    .map(Number);
  return nums.length >= 1 ? nums[0] : undefined;
}

describe('ConditionalWakeupManager: real-process group termination (Issue #2393)', () => {
  let spawnedPid: number | undefined;

  afterEach(() => {
    if (spawnedPid !== undefined && procLive(spawnedPid)) {
      try {
        process.kill(-spawnedPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    spawnedPid = undefined;
  });

  it('deleteWakeup terminates a backgrounded grandchild, not just the shell', async () => {
    await assertRealFs('conditional-wakeup-manager-real-process.test.ts');

    let output = '';
    const spawnFn: SpawnAsUserFn = (opts) => {
      const result = spawnAsUser(opts);
      spawnedPid = result.subprocess.pid;
      (async () => {
        const reader = result.subprocess.stdout.getReader();
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            output += decoder.decode(value, { stream: true });
          }
        } catch {
          // stream closed on kill; nothing to do
        }
      })();
      return result;
    };

    const manager = new ConditionalWakeupManager(async () => 'delivered' as const, spawnFn);

    const wakeup = await manager.createWakeup({
      sessionId: 'real-process-session',
      workerId: 'real-process-worker',
      intervalSeconds: 30,
      conditionScript: 'sleep 300 & echo $!; wait',
      onTrueMessage: 'unused',
    });

    // Drive the first check without awaiting its own (never-resolving,
    // since the shell `wait`s) completion -- same technique the mocked
    // elevated-branch tests above it use.
    void manager['checkCondition'](wakeup.id);

    const grandchildPid = await waitFor(() => parseGrandchildPid(output), 5_000);
    expect(procLive(grandchildPid)).toBe(true);

    const deleted = await manager.deleteWakeup(wakeup.id);
    expect(deleted).toBe(true);

    const gone = await waitUntilGone(grandchildPid, 5_000);
    expect(gone).toBe(true);
  });
});

describe('ConditionalWakeupManager: a removed working directory on the real filesystem (Issue #2539)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('reports a folder that was moved away, with the default folder check', async () => {
    await assertRealFs('conditional-wakeup-manager-real-process.test.ts');
    const root = mkdtempSync(join(tmpdir(), 'wakeup-folder-'));
    const cwd = join(root, 'work');
    mkdirSync(cwd);

    // Real answers, with a handle on each so the test can wait for the check to be over.
    const notices: string[] = [];
    let scripts = 0;
    const manager = new ConditionalWakeupManager(
      async (notice) => {
        notices.push(notice.notificationMessage);
        return 'delivered';
      },
      (opts) => {
        scripts += 1;
        return spawnAsUser(opts);
      },
      {
        getSession: () => ({ type: 'quick', workers: [], locationPath: cwd }),
        isDeleting: () => false,
        isPausing: () => false,
        isConverting: () => false,
        isWorkerRemovedFromLiveSession: () => false,
      },
    );
    expect(await checkFolder(cwd)).toEqual({ outcome: 'ok' });
    renameSync(cwd, join(root, 'moved'));

    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-31T00:00:00.000Z'));
    const { id } = await manager.createWakeup({
      sessionId: 'folder-session',
      workerId: 'folder-worker',
      intervalSeconds: 30,
      conditionScript: 'true',
      onTrueMessage: 'true!',
    });
    await manager['checkCondition'](id);
    expect(notices).toEqual([]);
    jest.setSystemTime(new Date('2026-12-31T00:01:00.000Z'));
    await manager['checkCondition'](id);

    expect(notices).toEqual([expect.stringContaining('working directory no longer exists')]);
    expect(scripts).toBe(0);
    await manager.disposeAll();
  });
});
