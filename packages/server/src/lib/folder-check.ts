import * as fsPromises from 'fs/promises';
import * as path from 'path';

/** A folder that cannot be used. `unknown`: the check could not run, so the folder may well be there. */
type FolderUnavailable =
  | { outcome: 'missing'; code?: string }
  | { outcome: 'unknown'; code?: string };

export type FolderCheck = { outcome: 'ok' } | FolderUnavailable;

export type FolderChecker = (path: string) => Promise<FolderCheck>;

/** What a filesystem error says about the entry that was asked for. */
export function classifyFsError(error: unknown): FolderUnavailable {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return { outcome: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown', code };
}

/** Whether there is a directory at `path`. Never throws. */
export async function checkFolder(path: string): Promise<FolderCheck> {
  try {
    const stat = await fsPromises.stat(path);
    return stat.isDirectory() ? { outcome: 'ok' } : { outcome: 'missing' };
  } catch (error) {
    return classifyFsError(error);
  }
}

/** How long a folder must keep being missing before that is acted on: two looks at least this far apart. */
export const FOLDER_MISSING_CONFIRM_MS = 60_000;

/**
 * A missing folder counts only while its parent can be seen: without the
 * parent, a disk may simply not be mounted. An answer of `unknown` for either
 * is not missing.
 */
export async function isFolderMissing(check: FolderChecker, folder: string): Promise<boolean> {
  if ((await check(folder)).outcome !== 'missing') return false;
  return (await check(path.dirname(folder))).outcome === 'ok';
}

/** A checker over a yes/no existence test, which cannot tell why the answer is no. */
export function folderCheckerFrom(pathExists: (path: string) => Promise<boolean>): FolderChecker {
  return async (path) => ((await pathExists(path)) ? { outcome: 'ok' } : { outcome: 'missing' });
}
