import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fsPromises from 'fs/promises';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { checkFolder, folderCheckerFrom } from '../folder-check.js';

const REAL_STAT = fsPromises.stat;

describe('checkFolder', () => {
  beforeEach(() => {
    setupMemfs({ '/folders/dir': null, '/folders/file': 'content' });
  });

  afterEach(() => {
    cleanupMemfs();
  });

  it('answers ok for a directory', async () => {
    expect(await checkFolder('/folders/dir')).toEqual({ outcome: 'ok' });
  });

  it('answers missing for a regular file at the path', async () => {
    expect(await checkFolder('/folders/file')).toEqual({ outcome: 'missing' });
  });

  for (const [code, outcome] of [
    ['ENOENT', 'missing'],
    ['ENOTDIR', 'missing'],
    ['EACCES', 'unknown'],
    ['EIO', 'unknown'],
    ['ELOOP', 'unknown'],
  ] as const) {
    it(`answers ${outcome} when stat fails with ${code}`, async () => {
      expect(fsPromises.stat).toBe(REAL_STAT);
      const spy = spyOn(fsPromises, 'stat').mockImplementation((async (...args: unknown[]) => {
        if (args[0] === '/folders/dir') throw Object.assign(new Error(code), { code });
        return (REAL_STAT as (...a: unknown[]) => unknown)(...args);
      }) as typeof fsPromises.stat);
      try {
        expect(await checkFolder('/folders/dir')).toEqual({ outcome, code });
      } finally {
        spy.mockRestore();
      }
      expect(fsPromises.stat).toBe(REAL_STAT);
    });
  }
});

describe('folderCheckerFrom', () => {
  it('maps a yes/no existence test to ok / missing', async () => {
    const check = folderCheckerFrom(async (path) => path === '/there');

    expect(await check('/there')).toEqual({ outcome: 'ok' });
    expect(await check('/not-there')).toEqual({ outcome: 'missing' });
  });
});
