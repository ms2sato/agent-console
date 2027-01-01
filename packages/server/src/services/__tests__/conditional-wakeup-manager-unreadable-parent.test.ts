import { describe, it, expect, afterEach, jest } from 'bun:test';
import { ConditionalWakeupManager } from '../conditional-wakeup-manager.js';
import type { FolderCheck } from '../../lib/folder-check.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';

const NOW = new Date('2027-01-01T00:00:00.000Z');
const CWD = '/fake-root/parent/work';

describe('ConditionalWakeupManager: a working directory under a parent that cannot be read', () => {
  let manager: ConditionalWakeupManager;

  afterEach(async () => {
    jest.useRealTimers();
    await manager.disposeAll();
  });

  it('is not taken as gone: nobody is told and the script still runs', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    const notices: unknown[] = [];
    let scripts = 0;
    const spawn: SpawnAsUserFn = () => {
      scripts += 1;
      const stdin = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
      const closed = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      return toSpawnAsUserResult({
        subprocess: { exited: Promise.resolve(1), stdin, stdout: closed(), stderr: closed(), kill: () => {} },
        stdin,
      });
    };
    const folders: Record<string, FolderCheck> = {
      [CWD]: { outcome: 'missing', code: 'ENOENT' },
      '/fake-root/parent': { outcome: 'unknown', code: 'EACCES' },
    };
    manager = new ConditionalWakeupManager(
      async (notice) => {
        notices.push(notice);
        return 'delivered';
      },
      spawn,
      {
        getSession: () => ({ type: 'quick', workers: [], locationPath: CWD, createdBy: 'user-1' }),
        isDeleting: () => false,
        isPausing: () => false,
        isConverting: () => false,
        isWorkerRemovedFromLiveSession: () => false,
      },
      { getRepository: () => undefined },
      null,
      async () => ({ enabled: false, bashRules: { deny: [], ask: [], allow: [] } }) as never,
      undefined,
      { checkFolder: async (path) => folders[path] ?? { outcome: 'ok' } },
    );
    const { id } = await manager.createWakeup({
      sessionId: 's1',
      workerId: 'w1',
      intervalSeconds: 30,
      conditionScript: 'check',
      onTrueMessage: 'true!',
      ownerUserId: 'user-1',
    });
    const checkAt = async (seconds: number) => {
      jest.setSystemTime(new Date(NOW.getTime() + seconds * 1000));
      await manager['checkCondition'](id);
      for (let i = 0; i < 200; i++) await Promise.resolve();
    };

    await checkAt(30);
    await checkAt(600);

    expect(notices).toEqual([]);
    expect(scripts).toBe(2);
  });
});
