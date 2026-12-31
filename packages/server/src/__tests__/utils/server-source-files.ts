/**
 * The real production sources of packages/server/src, for tests that check source text.
 *
 * Reads with `Bun.Glob` + `Bun.file`, which keep seeing the real tree when another test file has
 * replaced `fs` with memfs for the whole process. A check over an empty list passes, so the caller
 * names files that must be in the result, and an unreadable folder throws.
 */
import * as path from 'node:path';

const SERVER_SRC = path.resolve(import.meta.dir, '../..');

export interface ServerSourceFile {
  /** Relative to packages/server/src, with `/` separators. */
  path: string;
  text: string;
}

export async function readServerSourceFiles(required: readonly string[]): Promise<ServerSourceFile[]> {
  const files: ServerSourceFile[] = [];
  for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: SERVER_SRC })) {
    const segments = file.split('/');
    if (segments.includes('__tests__') || segments.includes('node_modules')) continue;
    files.push({ path: file, text: await Bun.file(path.join(SERVER_SRC, file)).text() });
  }

  const found = new Set(files.map((file) => file.path));
  const missing = required.filter((file) => !found.has(file));
  if (missing.length > 0) {
    throw new Error(`Required source files were not read from ${SERVER_SRC}: ${missing.join(', ')}`);
  }
  return files;
}
