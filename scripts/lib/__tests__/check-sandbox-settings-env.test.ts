import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';

const MODULE = path.resolve(import.meta.dir, '../check-sandbox-settings-env.ts');

/** A subprocess: the module sets the environment of the process that imports it. */
function environmentAfterImport(env: Record<string, string>): Record<string, string> {
  const code = `await import(${JSON.stringify(MODULE)});
    const { NODE_ENV, LOG_LEVEL, AUTH_MODE } = process.env;
    console.log(JSON.stringify({ NODE_ENV, LOG_LEVEL, AUTH_MODE }));`;
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '-e', code], {
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  return JSON.parse(run.stdout.toString());
}

describe('check-sandbox-settings-env', () => {
  test('reads other accounts and stays silent by default', () => {
    expect(environmentAfterImport({})).toEqual({ NODE_ENV: 'production', LOG_LEVEL: 'silent', AUTH_MODE: 'multi-user' });
  });

  test("keeps the operator's own values", () => {
    const set = { NODE_ENV: 'development', LOG_LEVEL: 'warn', AUTH_MODE: 'none' };
    expect(environmentAfterImport(set)).toEqual(set);
  });
});
