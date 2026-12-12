import { describe, it, expect } from 'bun:test';
import { writeAccountGitConfig } from '../account-git-config.js';
import type { RunAsUserResult } from '../privilege-elevation.js';

const ok: RunAsUserResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
const failed = (stderr: string): RunAsUserResult => ({ ...ok, exitCode: 255, stderr });

describe('writeAccountGitConfig', () => {
  it('passes on a failure that is not a lock, without trying again', async () => {
    const result = failed('error: could not lock config file /home/a/.gitconfig: Permission denied\n');
    let attempts = 0;

    await expect(writeAccountGitConfig('denied', async () => (attempts++, result))).resolves.toBe(result);
    expect(attempts).toBe(1);
  });

  it('does not try again after a timeout, though the partial output names the lock', async () => {
    const result = { ...failed('error: could not lock config file /home/a/.gitconfig: File exists\n'), timedOut: true };
    let attempts = 0;

    await expect(writeAccountGitConfig('slow', async () => (attempts++, result))).resolves.toBe(result);
    expect(attempts).toBe(1);
  });

  it('runs the next write of an account after one that threw', async () => {
    const thrown = writeAccountGitConfig('thrown', async () => {
      throw new Error('spawn failed');
    });
    const next = writeAccountGitConfig('thrown', async () => ok);

    await expect(thrown).rejects.toThrow('spawn failed');
    await expect(next).resolves.toBe(ok);
  });
});
