/**
 * "Is a stored process id still about the same world?" -- the readers behind the
 * startup pid decisions. A pid stored by a previous server run means the same
 * process only within one boot and one pid namespace; after a reboot or a
 * container recreation the number can belong to anything.
 *
 * The run record is `<AGENT_CONSOLE_HOME>/server-run.json`. Its only reader is
 * the next server start.
 */
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import * as v from 'valibot';
import { getConfigDir } from './config.js';
import { createLogger } from './logger.js';
import { isErrnoException } from './type-guards.js';

const logger = createLogger('run-identity');

const RUN_RECORD_FILE_NAME = 'server-run.json';

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const PID_NAMESPACE_LINK = '/proc/self/ns/pid';

/** Position of `starttime` among the fields that follow the `)` of `comm` in `/proc/<pid>/stat` (field 22; the first one there is field 3). */
const START_TIME_INDEX_AFTER_COMM = 19;

const RunIdentitySchema = v.object({
  bootId: v.pipe(v.string(), v.minLength(1)),
  pidNamespace: v.pipe(v.string(), v.minLength(1)),
  // The pid namespace number is reused once its container is gone, so the start
  // time of PID 1 is what tells two such containers apart.
  initStartTime: v.pipe(v.number(), v.integer()),
});

const RunRecordSchema = v.object({ identity: v.nullable(RunIdentitySchema) });

export type RunIdentity = v.InferOutput<typeof RunIdentitySchema>;

/** How this server run relates to the one that stored the pids. */
export type RunWorld = 'same' | 'different' | 'no-record' | 'unsupported';

export function compareRunIdentity(current: RunIdentity | null, recorded: RunIdentity | null): RunWorld {
  if (!current) return 'unsupported';
  if (!recorded) return 'no-record';
  const same =
    current.bootId === recorded.bootId &&
    current.pidNamespace === recorded.pidNamespace &&
    current.initStartTime === recorded.initStartTime;
  return same ? 'same' : 'different';
}

/** `gone`: there is no such process. `unreadable`: anything else, so nothing is known about it. */
export type ProcRead<T> = { kind: 'value'; value: T } | { kind: 'gone' } | { kind: 'unreadable' };

export interface ProcFileAccess {
  readFile(filePath: string): Promise<string>;
  readLink(filePath: string): Promise<string>;
}

export interface RunRecordFileAccess {
  readFile(filePath: string): Promise<string>;
  /** Must fail when the path already exists (a planted symlink included). */
  createFile(filePath: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(filePath: string): Promise<void>;
}

/** Everything the startup pid decisions read from outside the process. */
export interface RunEnvironment {
  readCurrentIdentity(): Promise<RunIdentity | null>;
  /** Null when there is no usable record. Never throws. */
  readRecordedIdentity(): Promise<RunIdentity | null>;
  /** Never throws: a failed write is logged. */
  writeRecord(identity: RunIdentity | null): Promise<void>;
  readThreadGroupId(pid: number): Promise<ProcRead<number>>;
  /** In clock ticks since boot. */
  readStartTime(pid: number): Promise<ProcRead<number>>;
}

const realProcFiles: ProcFileAccess = {
  readFile: (filePath) => fsPromises.readFile(filePath, 'utf-8'),
  readLink: (filePath) => fsPromises.readlink(filePath),
};

const realRecordFiles: RunRecordFileAccess = {
  readFile: (filePath) => fsPromises.readFile(filePath, 'utf-8'),
  createFile: (filePath, content) => fsPromises.writeFile(filePath, content, { encoding: 'utf-8', flag: 'wx' }),
  rename: (from, to) => fsPromises.rename(from, to),
  remove: (filePath) => fsPromises.rm(filePath, { force: true }),
};

function parseStartTime(stat: string): number | null {
  // `comm` may contain spaces and parentheses, so fields are counted from the last `)`.
  const commEnd = stat.lastIndexOf(')');
  if (commEnd === -1) return null;
  const field = stat.slice(commEnd + 1).trim().split(/\s+/)[START_TIME_INDEX_AFTER_COMM];
  return field !== undefined && /^\d+$/.test(field) ? Number(field) : null;
}

function parseThreadGroupId(status: string): number | null {
  const match = /^Tgid:\s*(\d+)$/m.exec(status);
  return match ? Number(match[1]) : null;
}

async function readProcValue(
  procFiles: ProcFileAccess,
  filePath: string,
  parse: (content: string) => number | null,
): Promise<ProcRead<number>> {
  try {
    const value = parse(await procFiles.readFile(filePath));
    return value === null ? { kind: 'unreadable' } : { kind: 'value', value };
  } catch (err) {
    if (isErrnoException(err) && (err.code === 'ENOENT' || err.code === 'ESRCH')) return { kind: 'gone' };
    return { kind: 'unreadable' };
  }
}

export function createRunEnvironment(
  opts: {
    platform?: NodeJS.Platform;
    procFiles?: ProcFileAccess;
    recordFiles?: RunRecordFileAccess;
    configDir?: string;
  } = {},
): RunEnvironment {
  const platform = opts.platform ?? process.platform;
  const procFiles = opts.procFiles ?? realProcFiles;
  const recordFiles = opts.recordFiles ?? realRecordFiles;
  const recordPath = () => path.join(opts.configDir ?? getConfigDir(), RUN_RECORD_FILE_NAME);

  const readStartTime = (pid: number) => readProcValue(procFiles, `/proc/${pid}/stat`, parseStartTime);

  return {
    readStartTime,

    readThreadGroupId: (pid) => readProcValue(procFiles, `/proc/${pid}/status`, parseThreadGroupId),

    async readCurrentIdentity() {
      if (platform !== 'linux') return null;
      try {
        const bootId = (await procFiles.readFile(BOOT_ID_PATH)).trim();
        const pidNamespace = await procFiles.readLink(PID_NAMESPACE_LINK);
        const init = await readStartTime(1);
        if (init.kind !== 'value') {
          logger.warn({ read: init.kind }, 'Run identity unavailable: PID 1 start time is not readable');
          return null;
        }
        const parsed = v.safeParse(RunIdentitySchema, { bootId, pidNamespace, initStartTime: init.value });
        return parsed.success ? parsed.output : null;
      } catch (err) {
        logger.warn({ err }, 'Run identity unavailable');
        return null;
      }
    },

    async readRecordedIdentity() {
      try {
        const parsed = v.safeParse(RunRecordSchema, JSON.parse(await recordFiles.readFile(recordPath())));
        if (!parsed.success) {
          logger.warn('Run record has an unexpected shape; treating it as absent');
          return null;
        }
        return parsed.output.identity;
      } catch (err) {
        if (!(isErrnoException(err) && err.code === 'ENOENT')) {
          logger.warn({ err }, 'Run record could not be read; treating it as absent');
        }
        return null;
      }
    },

    async writeRecord(identity) {
      const target = recordPath();
      // Unpredictable name: the data root can be group-writable.
      const temp = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        await recordFiles.createFile(temp, JSON.stringify({ identity }));
        await recordFiles.rename(temp, target);
      } catch (err) {
        logger.warn({ err }, 'Failed to write the run record');
        await recordFiles.remove(temp).catch((removeErr: unknown) => {
          logger.warn({ err: removeErr }, 'Failed to remove the temporary run record');
        });
      }
    },
  };
}
