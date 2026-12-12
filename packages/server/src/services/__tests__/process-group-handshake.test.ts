import { describe, expect, it } from 'bun:test';
import { inOwnProcessGroup, readProcessGroupLine } from '../process-group-handshake.js';

/** A stream that yields `chunks` and then ends, unless `open`. */
function streamOf(chunks: string[], open = false): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      if (!open) controller.close();
    },
  });
}

describe('readProcessGroupLine', () => {
  it('reads the group from the first line, split over chunks, and keeps the rest', async () => {
    const group = await readProcessGroupLine(streamOf(['ac-pg', 'id:4321\nta', 'r: oops\n']), 1_000);

    expect(group.pgid).toBe(4321);
    expect(await group.rest).toBe('tar: oops\n');
  });

  for (const [when, chunks] of [
    ['nothing is written', []],
    ['the line has no end', ['ac-pgid:4321']],
    ['other output comes first', ['Warning: something\nac-pgid:4321\n']],
    ['something follows the digits', ['ac-pgid:4321 \n']],
    ['the id is not a number', ['ac-pgid:abc\n']],
    ['the group is 1', ['ac-pgid:1\n']],
    ['the group is 0', ['ac-pgid:0\n']],
    ['the line is too long to be one', ['x'.repeat(5_000), '\nac-pgid:4321\n']],
  ] as const) {
    it(`has no group when ${when}`, async () => {
      expect((await readProcessGroupLine(streamOf([...chunks]), 1_000)).pgid).toBeNull();
    });
  }

  it('has no group when the line does not arrive in time', async () => {
    const group = await readProcessGroupLine(streamOf(['ac-pgid:43'], true), 50);

    expect(group).toMatchObject({ pgid: null, line: 'ac-pgid:43' });
  });
});

describe.skipIf(Bun.which('setsid') === null)('inOwnProcessGroup, in a real shell', () => {
  /**
   * `detached` makes the outer shell lead a group already, in which case
   * `setsid` has to fork: both launches must be waited for.
   */
  for (const detached of [false, true]) {
    it(`runs the command as a group leader and waits for it when the outer shell ${detached ? 'already leads' : 'does not lead'} a group`, async () => {
      // The command prints its own process id and group, then takes a moment.
      const command = inOwnProcessGroup(`echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')"; sleep 0.3; echo done; exit 7`);

      const child = Bun.spawn(['sh', '-c', command], { cwd: '/', stdout: 'pipe', stderr: 'pipe', detached });
      const group = await readProcessGroupLine(child.stderr, 5_000);
      const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);

      const [ids, finished] = stdout.trim().split('\n');
      const [pid, pgid] = ids!.split(' ').map(Number);
      expect(group.pgid).toBe(pid!);
      expect(pgid).toBe(pid!);
      expect(pid === child.pid).toBe(!detached);
      expect(finished).toBe('done');
      expect(exitCode).toBe(7);
    });
  }

  it('keeps what the command starts in the group', async () => {
    const command = inOwnProcessGroup(`sh -c 'sleep 5 >/dev/null 2>&1 & ps -o pgid= -p $!; kill $!'`);

    const child = Bun.spawn(['sh', '-c', command], { cwd: '/', stdout: 'pipe', stderr: 'pipe' });
    const group = await readProcessGroupLine(child.stderr, 5_000);

    expect(Number((await new Response(child.stdout).text()).trim())).toBe(group.pgid!);
  });
});
