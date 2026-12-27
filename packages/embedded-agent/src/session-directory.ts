/**
 * The session directory named by the `init` line, checked by the loop itself:
 * the loop runs as the session's user, so the answer is that user's.
 */

import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';

function errorCode(err: unknown): string {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') return err.code;
  return String(err);
}

/** Why `directory` cannot serve as a session directory, or `null` if it can. */
export async function findSessionDirectoryProblem(directory: string): Promise<string | null> {
  try {
    if (!(await stat(directory)).isDirectory()) {
      return `Session directory is not a directory: ${directory}`;
    }
  } catch (err) {
    const code = errorCode(err);
    return code === 'ENOENT'
      ? `Session directory does not exist: ${directory}`
      : `Session directory cannot be accessed (${code}): ${directory}`;
  }
  try {
    // Search permission is what entering a directory takes.
    await access(directory, constants.X_OK);
  } catch (err) {
    return `Session directory cannot be entered (${errorCode(err)}): ${directory}`;
  }
  return null;
}
