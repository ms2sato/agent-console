import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * CI wrapper for `check-session-bun-cwd.ts --rows ci`: the cells that need no
 * Claude Code, `bwrap`, `socat` or `rg`. The smoke exits non-zero when a control
 * that has to count does not.
 *
 * The bundle is built here, as `packages/server/build.ts` builds it, so that the
 * run does not depend on what is in `dist/`.
 *
 * `AC_SMOKE_KEEP=1` leaves the scratch directory.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const SPAWN_TIMEOUT_MS = 240_000;
const keep = process.env.AC_SMOKE_KEEP === '1';

describe('check-session-bun-cwd.ts CI wrapper', () => {
  let scratch: string;

  beforeAll(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'cwd-run-'));
  });

  afterAll(() => {
    if (!keep) rmSync(scratch, { recursive: true, force: true });
  });

  it(
    'the CI rows pass, each configuration cell against a control that counted',
    async () => {
      const built = await Bun.build({
        entrypoints: [path.join(REPO_ROOT, 'packages/embedded-agent/src/main.ts')],
        outdir: path.join(scratch, 'bundle'),
        target: 'bun',
        format: 'esm',
        naming: { entry: 'embedded-agent.[ext]' },
      });
      expect(built.success).toBe(true);

      const result = Bun.spawnSync(
        [
          process.execPath,
          'scripts/smoke/check-session-bun-cwd.ts',
          '--rows',
          'ci',
          '--scratch',
          scratch,
          '--bundle',
          path.join(scratch, 'bundle', 'embedded-agent.js'),
          ...(keep ? ['--keep'] : []),
        ],
        { cwd: REPO_ROOT, timeout: SPAWN_TIMEOUT_MS },
      );
      const stdout = result.stdout.toString();
      if (result.exitCode !== 0) {
        throw new Error(
          `smoke exited ${String(result.exitCode)}\n${stdout.slice(-6000)}\n${result.stderr.toString().slice(-3000)}`,
        );
      }
      // bunfig.toml, tsconfig.json and jsconfig.json, for both loop entries.
      expect(stdout).toContain('==> 6 cells passed with a control that counted');
    },
    SPAWN_TIMEOUT_MS + 30_000,
  );
});
