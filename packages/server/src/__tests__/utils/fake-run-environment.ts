/**
 * In-memory `/proc` and run-record files for tests of the startup stored-pid
 * decisions. The environment itself is the production one, so the parsing is
 * exercised too.
 */
import { createRunEnvironment, type RunIdentity } from '../../lib/run-identity.js';

export const FAKE_CONFIG_DIR = '/fake/config';
export const FAKE_RECORD_PATH = `${FAKE_CONFIG_DIR}/server-run.json`;

export const FAKE_IDENTITY: RunIdentity = {
  bootId: 'boot-1',
  pidNamespace: 'pid:[4026531836]',
  initStartTime: 10,
};

export function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`fake ${code}`), { code });
}

export function fakeStat(pid: number, startTime: number, comm = 'bun'): string {
  // Fields 3..21 precede `starttime`.
  return `${pid} (${comm}) S ${Array(18).fill('0').join(' ')} ${startTime} 0 0\n`;
}

export function createFakeRunFiles() {
  const proc = new Map<string, string | NodeJS.ErrnoException>();
  const record = new Map<string, string>();
  const operations: string[] = [];

  const readFrom = (files: Map<string, string | NodeJS.ErrnoException>, filePath: string): string => {
    const content = files.get(filePath);
    if (content === undefined) throw errnoError('ENOENT');
    if (typeof content !== 'string') throw content;
    return content;
  };

  const procFiles = {
    readFile: async (filePath: string) => readFrom(proc, filePath),
    readLink: async (filePath: string) => readFrom(proc, filePath),
  };
  const recordFiles = {
    readFile: async (filePath: string) => readFrom(record, filePath),
    createFile: async (filePath: string, content: string) => {
      if (record.has(filePath)) throw errnoError('EEXIST');
      operations.push(`create ${filePath}`);
      record.set(filePath, content);
    },
    rename: async (from: string, to: string) => {
      operations.push(`rename ${from} ${to}`);
      record.set(to, readFrom(record, from));
      record.delete(from);
    },
    remove: async (filePath: string) => {
      operations.push(`remove ${filePath}`);
      record.delete(filePath);
    },
  };

  /** A live process in `/proc`; `threadGroup` differs from `pid` for a thread. */
  const addProcess = (pid: number, opts: { threadGroup?: number; startTime: number }) => {
    proc.set(`/proc/${pid}/status`, `Name:\tbun\nTgid:\t${opts.threadGroup ?? pid}\nPid:\t${pid}\n`);
    proc.set(`/proc/${pid}/stat`, fakeStat(pid, opts.startTime));
  };

  const setIdentity = (identity: RunIdentity) => {
    proc.set('/proc/sys/kernel/random/boot_id', `${identity.bootId}\n`);
    proc.set('/proc/self/ns/pid', identity.pidNamespace);
    addProcess(1, { startTime: identity.initStartTime });
  };

  return {
    proc,
    record,
    operations,
    procFiles,
    recordFiles,
    addProcess,
    setIdentity,
    environment: (platform: NodeJS.Platform = 'linux') =>
      createRunEnvironment({ platform, procFiles, recordFiles, configDir: FAKE_CONFIG_DIR }),
    writeRecorded: (identity: RunIdentity | null) =>
      record.set(FAKE_RECORD_PATH, JSON.stringify({ identity })),
    readRecorded: (): unknown => {
      const content = record.get(FAKE_RECORD_PATH);
      return content === undefined ? undefined : JSON.parse(content);
    },
  };
}
