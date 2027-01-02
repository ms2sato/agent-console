/**
 * The loop process starts in `/`; the session directory reaches it only through
 * the `init` command. Production code therefore never reads or changes the
 * process directory.
 */
import { describe, expect, it } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..');
const PROCESS_DIRECTORY_CALL = /process\s*\??\.\s*(cwd|chdir)\s*\(/;

const productionFiles = [...new Glob('**/*.ts').scanSync({ cwd: SRC })].filter(
  (file) => !file.split('/').includes('__tests__'),
);

describe('the process directory in production code', () => {
  it('scans the production sources, subdirectories included', () => {
    expect(productionFiles).toContain('main.ts');
    expect(productionFiles).toContain('tools/bash.ts');
  });

  it('recognizes both calls', () => {
    expect(PROCESS_DIRECTORY_CALL.test('const a = process.cwd();')).toBe(true);
    expect(PROCESS_DIRECTORY_CALL.test('process.chdir(dir);')).toBe(true);
  });

  it('is never read or changed', () => {
    const offenders = productionFiles.filter((file) =>
      PROCESS_DIRECTORY_CALL.test(readFileSync(join(SRC, file), 'utf8')),
    );

    expect(offenders).toEqual([]);
  });
});
