/**
 * Runs the smoke's process walk with a real `sh` against real processes.
 * Linux only: the walk reads `/proc`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { LOOP_WALK_COMMAND } from '../check-embedded-agent-bash-env.js';

let dir = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'ac-loop-walk-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Starts `bun <flags> <dir>/<fileName>`, which runs the walk in a child `sh`. */
async function walkFrom(fileName: string, flags: string[]): Promise<{ pid: number; output: string }> {
  const script = path.join(dir, fileName);
  await Bun.write(
    script,
    `const r = Bun.spawnSync(['sh', '-c', ${JSON.stringify(LOOP_WALK_COMMAND)}]);\n` +
      'process.stdout.write(r.stdout);\n',
  );
  // A minimal env: the walk prints the environ of the process it finds.
  const child = Bun.spawn([process.execPath, ...flags, script], {
    env: { PATH: process.env.PATH ?? '', WALK_MARK: 'from-the-loop' },
    stdout: 'pipe',
  });
  const output = await new Response(child.stdout).text();
  await child.exited;
  return { pid: child.pid, output };
}

describe.skipIf(process.platform !== 'linux')('embedded-agent loop process walk', () => {
  it('finds the loop when a Bun flag comes before the entry', async () => {
    const { pid, output } = await walkFrom('embedded-agent.js', ['--no-install']);

    expect(output).toContain(`LOOP-FOUND pid=${pid} hops=0`);
    expect(output).toContain('WALK_MARK=from-the-loop');
  });

  it('reports no loop when a parent only has embedded-agent in its file name', async () => {
    const { output } = await walkFrom('check-embedded-agent-bash-env.js', []);

    expect(output).toContain('LOOP-NOT-FOUND');
    expect(output).not.toContain('LOOP-FOUND pid=');
  });
});
