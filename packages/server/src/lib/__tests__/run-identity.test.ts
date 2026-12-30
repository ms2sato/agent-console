import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import {
  createFakeRunFiles,
  errnoError,
  fakeStat,
  FAKE_IDENTITY,
  FAKE_RECORD_PATH,
} from '../../__tests__/utils/fake-run-environment.js';
import * as fsPromises from 'fs/promises';
import { compareRunIdentity, createRunEnvironment } from '../run-identity.js';

function linuxFiles() {
  const files = createFakeRunFiles();
  files.setIdentity(FAKE_IDENTITY);
  return files;
}

describe('compareRunIdentity', () => {
  it('is same only when all three parts are equal', () => {
    expect(compareRunIdentity(FAKE_IDENTITY, { ...FAKE_IDENTITY })).toBe('same');
    expect(compareRunIdentity(FAKE_IDENTITY, { ...FAKE_IDENTITY, bootId: 'boot-2' })).toBe('different');
    expect(compareRunIdentity(FAKE_IDENTITY, { ...FAKE_IDENTITY, pidNamespace: 'pid:[1]' })).toBe('different');
    expect(compareRunIdentity(FAKE_IDENTITY, { ...FAKE_IDENTITY, initStartTime: 11 })).toBe('different');
  });

  it('is unsupported without a current identity and no-record without a recorded one', () => {
    expect(compareRunIdentity(null, FAKE_IDENTITY)).toBe('unsupported');
    expect(compareRunIdentity(null, null)).toBe('unsupported');
    expect(compareRunIdentity(FAKE_IDENTITY, null)).toBe('no-record');
  });
});

describe('current identity', () => {
  it('reads the boot id, the pid namespace and the start time of PID 1', async () => {
    expect(await linuxFiles().environment().readCurrentIdentity()).toEqual(FAKE_IDENTITY);
  });

  it('is null on another platform', async () => {
    expect(await linuxFiles().environment('darwin').readCurrentIdentity()).toBeNull();
  });

  for (const missing of ['/proc/sys/kernel/random/boot_id', '/proc/self/ns/pid', '/proc/1/stat']) {
    it(`is null when ${missing} cannot be read`, async () => {
      const files = linuxFiles();
      files.proc.set(missing, errnoError('EACCES'));
      expect(await files.environment().readCurrentIdentity()).toBeNull();
    });
  }
});

describe('process readers', () => {
  it('reads the start time after the last parenthesis of the command name', async () => {
    const files = createFakeRunFiles();
    files.proc.set('/proc/7/stat', fakeStat(7, 4242, 'a) S 1 (b'));
    expect(await files.environment().readStartTime(7)).toEqual({ kind: 'value', value: 4242 });
  });

  it('reads the thread group id', async () => {
    const files = createFakeRunFiles();
    files.addProcess(8, { threadGroup: 3, startTime: 1 });
    expect(await files.environment().readThreadGroupId(8)).toEqual({ kind: 'value', value: 3 });
  });

  it('tells a missing process from one that cannot be read', async () => {
    const files = createFakeRunFiles();
    files.proc.set('/proc/2/status', errnoError('ESRCH'));
    files.proc.set('/proc/3/status', errnoError('EACCES'));
    files.proc.set('/proc/4/status', 'Name:\tx\n');
    files.proc.set('/proc/4/stat', 'garbage');
    const environment = files.environment();
    expect(await environment.readThreadGroupId(1)).toEqual({ kind: 'gone' });
    expect(await environment.readThreadGroupId(2)).toEqual({ kind: 'gone' });
    expect(await environment.readThreadGroupId(3)).toEqual({ kind: 'unreadable' });
    expect(await environment.readThreadGroupId(4)).toEqual({ kind: 'unreadable' });
    expect(await environment.readStartTime(4)).toEqual({ kind: 'unreadable' });
  });
});

describe('run record', () => {
  it('reads back what it wrote, through a temporary file and a rename', async () => {
    const files = createFakeRunFiles();
    const environment = files.environment();
    await environment.writeRecord(FAKE_IDENTITY);

    expect(await environment.readRecordedIdentity()).toEqual(FAKE_IDENTITY);
    const temp = files.operations[0]!.split(' ')[1]!;
    expect(temp).not.toBe(FAKE_RECORD_PATH);
    expect(files.operations).toEqual([`create ${temp}`, `rename ${temp} ${FAKE_RECORD_PATH}`]);
  });

  for (const [label, content] of [
    ['missing', undefined],
    ['not JSON', '{"identity":'],
    ['of another shape', '{"identity":{"bootId":"x"}}'],
    ['an unknown identity', '{"identity":null}'],
  ] as const) {
    it(`is absent when it is ${label}`, async () => {
      const files = createFakeRunFiles();
      if (content !== undefined) files.record.set(FAKE_RECORD_PATH, content);
      expect(await files.environment().readRecordedIdentity()).toBeNull();
    });
  }

  it('is absent when it cannot be read', async () => {
    const files = createFakeRunFiles();
    const environment = createRunEnvironment({
      recordFiles: { ...files.recordFiles, readFile: async () => Promise.reject(errnoError('EACCES')) },
      configDir: '/fake/config',
    });
    expect(await environment.readRecordedIdentity()).toBeNull();
  });

  it('keeps the old record and removes the temporary file when the rename fails, without throwing', async () => {
    const files = createFakeRunFiles();
    files.writeRecorded(FAKE_IDENTITY);
    const environment = createRunEnvironment({
      recordFiles: { ...files.recordFiles, rename: async () => Promise.reject(errnoError('EACCES')) },
      configDir: '/fake/config',
    });

    await environment.writeRecord({ ...FAKE_IDENTITY, bootId: 'boot-2' });

    expect(files.readRecorded()).toEqual({ identity: FAKE_IDENTITY });
    expect([...files.record.keys()]).toEqual([FAKE_RECORD_PATH]);
  });

  describe('with the default file access', () => {
    beforeEach(() => setupMemfs({ '/test/config': null }));
    afterEach(() => cleanupMemfs());

    it('writes server-run.json in the data directory and leaves no temporary file', async () => {
      const environment = createRunEnvironment({ configDir: '/test/config' });
      await environment.writeRecord(FAKE_IDENTITY);
      await environment.writeRecord(FAKE_IDENTITY);

      expect(await fsPromises.readdir('/test/config')).toEqual(['server-run.json']);
      expect(await environment.readRecordedIdentity()).toEqual(FAKE_IDENTITY);
    });
  });
});
