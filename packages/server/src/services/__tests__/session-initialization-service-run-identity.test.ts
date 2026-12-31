/**
 * The startup decisions about stored pids, per run world. Signals are observed
 * at `processKill`, separately from the marker sweep.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import type { PersistedSession, PersistedWorker } from '../../repositories/persisted-types.js';
import type { SessionRepository } from '../../repositories/index.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import {
  createFakeRunFiles,
  errnoError,
  FAKE_IDENTITY,
  FAKE_RECORD_PATH,
} from '../../__tests__/utils/fake-run-environment.js';
import {
  buildPersistedQuickSession,
  buildPersistedAgentWorker,
  buildPersistedGitDiffWorker,
  buildPersistedFileViewerWorker,
} from '../../__tests__/utils/build-test-data.js';
import { rootLogger } from '../../lib/logger.js';
import type { FolderCheck } from '../../lib/folder-check.js';
import { SessionInitializationService } from '../session-initialization-service.js';

const SERVER_PID = 500;
const SERVER_START = 1000;
const OWNER_PID = 600;
const WORKER_PID = 700;

type Files = ReturnType<typeof createFakeRunFiles>;

/** A Linux host where the server, the stored owner and the stored worker are all live. */
function liveFiles(): Files {
  const files = createFakeRunFiles();
  files.setIdentity(FAKE_IDENTITY);
  files.addProcess(SERVER_PID, { startTime: SERVER_START });
  files.addProcess(OWNER_PID, { startTime: 100 });
  files.addProcess(WORKER_PID, { startTime: 100 });
  mockProcess.markAlive(SERVER_PID);
  mockProcess.markAlive(WORKER_PID);
  return files;
}

function session(overrides: { serverPid?: number; workers?: PersistedWorker[] } = {}): PersistedSession {
  return buildPersistedQuickSession({
    id: 's1',
    locationPath: '/some/path',
    serverPid: overrides.serverPid ?? OWNER_PID,
    workers: overrides.workers ?? [
      buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: WORKER_PID }),
    ],
  });
}

async function start(
  sessions: PersistedSession[],
  files: Files,
  platform: NodeJS.Platform = 'linux',
  save?: SessionRepository['save'],
  folder: FolderCheck = { outcome: 'ok' },
) {
  const stored = new Map(sessions.map((s) => [s.id, s]));
  const swept: string[] = [];
  const service = new SessionInitializationService({
    sessionRepository: {
      findAll: async () => [...stored.values()],
      save: save ?? (async (s: PersistedSession) => void stored.set(s.id, s)),
      delete: async (id: string) => void stored.delete(id),
    } as Partial<SessionRepository> as SessionRepository,
    checkFolder: async () => folder,
    isSessionInMemory: () => false,
    baseDirForPersistedSession: () => '/test/config/_quick',
    getServerPid: () => SERVER_PID,
    resolveSpawnUsername: async () => 'test-server-user',
    sweepOrphanProcessesImpl: async (sessionId) => {
      swept.push(sessionId);
      return { killedCount: 0, raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false } };
    },
    runEnvironment: files.environment(platform),
  });
  const resumed = await service.initialize();
  return { resumed, swept, stored };
}

let infoSpy: Mock<typeof rootLogger.info>;

function logged(message: string): unknown[] {
  return infoSpy.mock.calls.filter((call) => call[1] === message).map((call) => call[0]);
}

const SKIPPED = 'Skipped signal to a stored pid';
const IGNORED = 'Ignored stored process ids from another run';
const LEFT = 'Session belongs to another running server; leaving it untouched';

beforeEach(() => {
  resetProcessMock();
  infoSpy = spyOn(rootLogger, 'info');
  // An earlier file's unrestored spy is returned as-is with its calls.
  infoSpy.mockClear();
});

afterEach(() => {
  infoSpy.mockRestore();
  resetProcessMock();
});

describe('same run record', () => {
  function sameWorld(): Files {
    const files = liveFiles();
    files.writeRecorded(FAKE_IDENTITY);
    return files;
  }

  it('terminates a real orphan worker of the previous run', async () => {
    const { resumed, swept } = await start([session()], sameWorld());

    expect(mockProcess.getKilledPids()).toEqual([WORKER_PID]);
    expect(resumed).toEqual(['s1']);
    expect(swept).toEqual(['s1']);
    expect(logged(SKIPPED)).toEqual([]);
    expect(logged(IGNORED)).toEqual([]);
  });

  for (const [label, arrange, reason] of [
    ['is a thread of the server', (files: Files) => files.addProcess(WORKER_PID, { threadGroup: SERVER_PID, startTime: 100 }), 'server-process'],
    ['started after the server', (files: Files) => files.addProcess(WORKER_PID, { startTime: SERVER_START + 1 }), 'started-after-server'],
    ['has an unreadable status', (files: Files) => void files.proc.set(`/proc/${WORKER_PID}/status`, errnoError('EACCES')), 'process-unreadable'],
    ['has an unreadable stat', (files: Files) => void files.proc.set(`/proc/${WORKER_PID}/stat`, errnoError('EACCES')), 'process-unreadable'],
    ['cannot be compared with the server start time', (files: Files) => void files.proc.set(`/proc/${SERVER_PID}/stat`, errnoError('EACCES')), 'process-unreadable'],
    ['is no longer in /proc', (files: Files) => void files.proc.delete(`/proc/${WORKER_PID}/status`), 'process-gone'],
  ] as const) {
    it(`sends no signal to a stored pid that ${label}, and says so`, async () => {
      const files = sameWorld();
      arrange(files);

      const { swept } = await start([session()], files);

      expect(mockProcess.getKilledPids()).toEqual([]);
      expect(logged(SKIPPED)).toEqual([{ sessionId: 's1', workerId: 'w1', pid: WORKER_PID, reason }]);
      expect(swept).toEqual(['s1']);
    });
  }

  it('sends no signal to a stored pid that is the server', async () => {
    const files = sameWorld();
    const workers = [buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: SERVER_PID })];

    await start([session({ workers })], files);

    expect(mockProcess.getKilledPids()).toEqual([]);
    expect(logged(SKIPPED)).toEqual([
      { sessionId: 's1', workerId: 'w1', pid: SERVER_PID, reason: 'server-process' },
    ]);
  });

  it('leaves a session of another live server untouched and says so with ids only', async () => {
    mockProcess.markAlive(OWNER_PID);

    const { resumed, swept, stored } = await start([session()], sameWorld());

    expect(resumed).toEqual([]);
    expect(stored.get('s1')!.serverPid).toBe(OWNER_PID);
    expect(mockProcess.getKilledPids()).toEqual([]);
    expect(swept).toEqual([]);
    expect(logged(LEFT)).toEqual([{ sessionId: 's1', serverPid: OWNER_PID }]);
  });

  it('counts a server_pid that is a thread of this server as this server', async () => {
    const files = sameWorld();
    files.addProcess(OWNER_PID, { threadGroup: SERVER_PID, startTime: SERVER_START });
    mockProcess.markAlive(OWNER_PID);

    const { resumed } = await start([session()], files);

    expect(resumed).toEqual(['s1']);
    expect(logged(LEFT)).toEqual([]);
  });

  it('leaves a session untouched when the live server_pid has no /proc entry', async () => {
    // With hidepid, another user's live process has no readable entry.
    const files = sameWorld();
    files.proc.delete(`/proc/${OWNER_PID}/status`);
    mockProcess.markAlive(OWNER_PID);

    const { resumed, stored } = await start([session()], files);

    expect(resumed).toEqual([]);
    expect(stored.get('s1')!.serverPid).toBe(OWNER_PID);
  });

  it('resumes the session when the server_pid exits before its /proc entry is read', async () => {
    const files = sameWorld();
    mockProcess.markAlive(OWNER_PID);
    const readFile = files.procFiles.readFile;
    files.procFiles.readFile = async (filePath) => {
      if (filePath !== `/proc/${OWNER_PID}/status`) return readFile(filePath);
      mockProcess.markDead(OWNER_PID);
      throw errnoError('ENOENT');
    };

    const { resumed } = await start([session()], files);

    expect(resumed).toEqual(['s1']);
  });

  it("leaves a session untouched when the live server_pid's status cannot be read", async () => {
    const files = sameWorld();
    files.proc.set(`/proc/${OWNER_PID}/status`, errnoError('EACCES'));
    mockProcess.markAlive(OWNER_PID);

    const { resumed } = await start([session()], files);

    expect(resumed).toEqual([]);
  });
});

describe('worker pids of sessions saved for resume', () => {
  const persistedPids = (stored: Map<string, PersistedSession>) =>
    stored.get('s1')!.workers.map((w) => ('pid' in w ? w.pid : undefined));

  for (const [label, record] of [
    ['a different run record', { ...FAKE_IDENTITY, bootId: 'earlier-boot' }],
    ['no run record', undefined],
  ] as const) {
    it(`clears them on a start with ${label}, so a following same-world start signals nothing`, async () => {
      const files = liveFiles();
      if (record) files.writeRecorded(record);

      const first = await start([session()], files);
      expect(persistedPids(first.stored)).toEqual([null]);
      expect(files.readRecorded()).toEqual({ identity: FAKE_IDENTITY });

      // The server stopped before auto-resume stored new pids; the old number
      // belongs to an unrelated process older than the next server.
      await start([...first.stored.values()], files);

      expect(mockProcess.getKilledPids()).toEqual([]);
    });
  }

  it('keeps them on a same-world start', async () => {
    const files = liveFiles();
    files.writeRecorded(FAKE_IDENTITY);

    const { stored } = await start([session()], files);

    expect(persistedPids(stored)).toEqual([WORKER_PID]);
  });

  it('keeps them on an unsupported platform', async () => {
    const { stored } = await start([session()], liveFiles(), 'darwin');

    expect(persistedPids(stored)).toEqual([WORKER_PID]);
  });

  it('writes no run record when saving the sessions fails', async () => {
    const files = liveFiles();

    await expect(
      start([session()], files, 'linux', async () => Promise.reject(new Error('injected save failure'))),
    ).rejects.toThrow('injected save failure');

    expect(files.readRecorded()).toBeUndefined();
  });

  for (const [label, row] of [
    ['a paused session', { ...session(), pausedAt: '2024-01-01T01:00:00.000Z' }],
    ['an orphaned session', { ...session(), recoveryState: 'orphaned' as const }],
    ['a session of another live server', session()],
  ] as const) {
    it(`keeps them for ${label}`, async () => {
      const files = liveFiles();
      files.writeRecorded(FAKE_IDENTITY);
      mockProcess.markAlive(OWNER_PID);

      const { stored } = await start([row], files);

      expect(persistedPids(stored)).toEqual([WORKER_PID]);
    });
  }
});

describe('a session whose folder is missing', () => {
  for (const [label, record, killed] of [
    ['in the same run world: signals the stored worker pid', FAKE_IDENTITY, [WORKER_PID]],
    ['with stale pids: signals nothing', undefined, []],
  ] as const) {
    it(`${label}, sweeps once and drops the pids`, async () => {
      const files = liveFiles();
      if (record) files.writeRecorded(record);

      const { resumed, swept, stored } = await start([session()], files, 'linux', undefined, { outcome: 'missing' });

      expect(mockProcess.getKilledPids()).toEqual([...killed]);
      expect(swept).toEqual(['s1']);
      expect(resumed).toEqual([]);
      expect(stored.get('s1')!.serverPid).toBeNull();
      expect(stored.get('s1')!.workers.map((w) => (w.type === 'agent' ? w.pid : undefined))).toEqual([null]);
    });
  }
});

describe('stored pids from another run', () => {
  for (const [label, record, reason] of [
    ['a different run record', JSON.stringify({ identity: { ...FAKE_IDENTITY, initStartTime: 9 } }), 'run-identity-changed'],
    ['no run record', undefined, 'no-run-record'],
    ['a corrupt run record', 'not json', 'no-run-record'],
  ] as const) {
    it(`with ${label}: ignores server_pid, signals nothing, resumes, sweeps and logs counts once`, async () => {
      const files = liveFiles();
      if (record !== undefined) files.record.set(FAKE_RECORD_PATH, record);
      mockProcess.markAlive(OWNER_PID);

      const { resumed, swept, stored } = await start([session()], files);

      expect(resumed).toEqual(['s1']);
      expect(stored.get('s1')!.serverPid).toBeNull();
      expect(mockProcess.getKilledPids()).toEqual([]);
      expect(swept).toEqual(['s1']);
      expect(logged(IGNORED)).toEqual([{ ignoredServerPids: 1, ignoredWorkerPids: 1, reason }]);
      expect(logged(SKIPPED)).toEqual([]);
    });
  }

  it('leaves the row as it is, and signals nothing, in the orphan cleanup when a row still carries a dead server_pid', async () => {
    const files = liveFiles();
    const row = session();
    // The start-up pass never saves the row, so the cleanup still sees it.
    const stored = [row];
    const swept: string[] = [];
    const deleted: string[] = [];
    const saved: PersistedSession[] = [];
    const service = new SessionInitializationService({
      sessionRepository: {
        findAll: async () => stored,
        save: async (s: PersistedSession) => void saved.push(s),
        delete: async (id: string) => void deleted.push(id),
      } as Partial<SessionRepository> as SessionRepository,
      checkFolder: async () => ({ outcome: 'ok' }),
      isSessionInMemory: () => false,
      baseDirForPersistedSession: () => '/test/config/_quick',
      getServerPid: () => SERVER_PID,
      resolveSpawnUsername: async () => 'test-server-user',
      sweepOrphanProcessesImpl: async (sessionId) => {
        swept.push(sessionId);
        return { killedCount: 0, raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false } };
      },
      runEnvironment: files.environment(),
    });

    await service.initialize();

    expect(deleted).toEqual([]);
    // Only the start-up pass saves; the cleanup does not save the row as paused.
    expect(saved.map((s) => s.pausedAt)).toEqual([undefined]);
    expect(mockProcess.getKilledPids()).toEqual([]);
    // Once by the start-up pass, once by the cleanup.
    expect(swept).toEqual(['s1', 's1']);
  });
});

describe('unsupported platform', () => {
  it('signals a stored worker pid as before, without reading /proc', async () => {
    const files = liveFiles();
    files.addProcess(WORKER_PID, { startTime: SERVER_START + 1 });

    const { resumed } = await start([session()], files, 'darwin');

    expect(mockProcess.getKilledPids()).toEqual([WORKER_PID]);
    expect(resumed).toEqual(['s1']);
    expect(logged(IGNORED)).toEqual([]);
  });

  it('never signals the server pid', async () => {
    const workers = [buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: SERVER_PID })];

    await start([session({ workers })], liveFiles(), 'darwin');

    expect(mockProcess.getKilledPids()).toEqual([]);
  });

  it('leaves a session of a live server_pid untouched', async () => {
    mockProcess.markAlive(OWNER_PID);

    const { resumed } = await start([session()], liveFiles(), 'darwin');

    expect(resumed).toEqual([]);
  });
});

describe('run record written at start', () => {
  for (const [label, sessions] of [
    ['no sessions', []],
    ['a session with a worker that has no pid', [session({ workers: [buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: null })] })]],
    ['a session with only non-process workers', [session({ workers: [buildPersistedGitDiffWorker({ id: 'w1', name: 'Diff', baseCommit: 'abc' }), buildPersistedFileViewerWorker({ id: 'w2', name: 'Files' })] })]],
  ] as const) {
    it(`is written for ${label}, and nothing is signalled`, async () => {
      const files = liveFiles();

      await start([...sessions], files);

      expect(files.readRecorded()).toEqual({ identity: FAKE_IDENTITY });
      expect(mockProcess.getKilledPids()).toEqual([]);
      expect(logged(IGNORED).length).toBe(sessions.length);
    });
  }

  it('replaces the record only after the pid decisions', async () => {
    const files = liveFiles();
    files.writeRecorded({ ...FAKE_IDENTITY, bootId: 'earlier-boot' });

    await start([session()], files);

    // Still ignored on this start, so the old record was what got compared.
    expect(mockProcess.getKilledPids()).toEqual([]);
    expect(files.readRecorded()).toEqual({ identity: FAKE_IDENTITY });
  });

  it('records an unknown identity on an unsupported platform, over any old record', async () => {
    const files = liveFiles();
    files.writeRecorded(FAKE_IDENTITY);

    await start([], files, 'darwin');

    expect(files.readRecorded()).toEqual({ identity: null });
  });

  it('a failed write does not stop the start', async () => {
    const files = liveFiles();
    files.recordFiles.createFile = async () => Promise.reject(errnoError('EACCES'));

    const { resumed } = await start([session()], files);

    expect(resumed).toEqual(['s1']);
    expect(files.readRecorded()).toBeUndefined();
  });
});
