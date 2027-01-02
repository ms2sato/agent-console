/**
 * The one "missing" rule the conditional wakeups and the lost-folder repair share: a folder that may not
 * be read is never missing.
 */
import { describe, expect, it } from 'bun:test';
import { isFolderMissing, type FolderCheck } from '../folder-check.js';

const checker = (folder: FolderCheck['outcome'], parent: FolderCheck['outcome']) => async (path: string) =>
  ({ outcome: path === '/parent/folder' ? folder : parent }) as FolderCheck;

describe('isFolderMissing', () => {
  for (const [folder, parent, expected] of [
    ['missing', 'ok', true],
    ['ok', 'ok', false],
    // What a folder this server may not read answers (EACCES and the like).
    ['unknown', 'ok', false],
    ['missing', 'unknown', false],
    ['missing', 'missing', false],
  ] as const) {
    it(`is ${expected} for a folder that is ${folder} in a parent that is ${parent}`, async () => {
      expect(await isFolderMissing(checker(folder, parent), '/parent/folder')).toBe(expected);
    });
  }
});
