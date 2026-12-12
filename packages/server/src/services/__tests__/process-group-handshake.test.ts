import { afterEach, describe, expect, it } from 'bun:test';
import {
  findCopyProcesses,
  inOwnProcessGroup,
  newCopyMarker,
  readProcessGroupLine,
} from '../process-group-handshake.js';
import { runAsUser, type RunAsUserResult } from '../privilege-elevation.js';

const MARKER = newCopyMarker();
const OTHER = newCopyMarker();
const line = (pgid: number | string, marker = MARKER) => `ac-copy-pgid:${marker}:${pgid}`;

/** A stream that yields `chunks` and then ends, unless `open`. */
function streamOf(chunks: string[], open = false): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      if (!open) controller.close();
    },
  });
}

const read = (chunks: string[], open = false, timeoutMs = 1_000) =>
  readProcessGroupLine(streamOf(chunks, open), MARKER, timeoutMs);

describe('readProcessGroupLine', () => {
  it("reads the group from this copy's line, split over chunks, and keeps what follows", async () => {
    const whole = line(4321);
    const group = await read([whole.slice(0, 9), `${whole.slice(9)}\nta`, 'r: oops\n']);

    expect(group.pgid).toBe(4321);
    expect(await group.rest).toBe('tar: oops\n');
  });

  for (const [when, before] of [
    ['other output', 'profile: one\nprofile: two\nprofile: three\n'],
    ["another copy's line", `${line(123, OTHER)}\n`],
    ['a line too long to be one, which is skipped', `${'x'.repeat(10_000)}\n`],
    ['almost as much as is searched', `${'y'.repeat(100)}\n`.repeat(600)],
  ] as const) {
    it(`finds the line after ${when}`, async () => {
      expect((await read([before, `${line(4321)}\n`])).pgid).toBe(4321);
    });
  }

  for (const [when, chunks] of [
    ['nothing is written', []],
    ['the line has no end', [line(4321)]],
    ['only another copy wrote a line', [`${line(4321, OTHER)}\n`]],
    ['something precedes the text on its line', [`+ ${line(4321)}\n`]],
    ['something follows the digits', [`${line(4321)} \n`]],
    ['the id is not a number', [`${line('abc')}\n`]],
    ['the group is 1', [`${line(1)}\n`]],
    ['the group is 0', [`${line(0)}\n`]],
    ['it comes after 64 KiB of other output', [`${'y'.repeat(100)}\n`.repeat(700), `${line(4321)}\n`]],
    ['it comes after a single line of more than 64 KiB', ['x'.repeat(70_000), `\n${line(4321)}\n`]],
  ] as const) {
    it(`has no group when ${when}`, async () => {
      expect((await read([...chunks])).pgid).toBeNull();
    });
  }

  it('has no group when only part of the line has arrived in time, and says how stderr began', async () => {
    const group = await read(['warning: x\n', line(4321)], true, 50);

    expect(group.pgid).toBeNull();
    expect(group.seen).toStartWith('warning: x\n');
  });
});

describe('findCopyProcesses', () => {
  /** Answers with `rows` in the frame of the invocation, `@S` in an override standing for its frame's suffix. */
  const answer = (rows: string[], overrides: Partial<RunAsUserResult> = {}): typeof runAsUser => async (opts) => {
    const suffix = /AC_PS_BEGIN((?:_[0-9a-f]+)?)/.exec(opts.command)![1]!;
    const stdout = overrides.stdout ?? ['noise from a profile', 'AC_PS_BEGIN@S', ...rows, 'AC_PS_END@S', ''].join('\n');
    return {
      stderr: '',
      exitCode: 0,
      timedOut: false,
      cwdFailed: false,
      ...overrides,
      stdout: stdout.replaceAll('@S', suffix),
    };
  };
  const find = (runAsUserImpl: typeof runAsUser, sessions = new Set([100])) =>
    findCopyProcesses({ marker: MARKER, sessions, username: 'b' }, { runAsUserImpl });

  it('finds what is in the session of the wrapper and what carries the marker, and no zombie', async () => {
    const rows = [
      '  100   100 Ss   elevate',
      '  101   100 S    -bash -c boot',
      '  102   100 Z    [sleep] <defunct>',
      `  200   150 S    sh -c ${MARKER}`,
      '  300   300 S    somebody else',
    ];

    expect(await find(answer(rows))).toEqual({ state: 'found', pids: [100, 101, 200] });
  });

  it('takes in the whole session a process with the marker leads, also once that process is gone', async () => {
    const sessions = new Set([100]);

    const first = await find(answer([`  200   200 Ss   sh -c ${MARKER}`, '  201   200 S    tar -xpf -']), sessions);
    const later = await find(answer(['  201   200 S    tar -xpf -']), sessions);

    expect(first).toEqual({ state: 'found', pids: [200, 201] });
    expect(later).toEqual({ state: 'found', pids: [201] });
  });

  it('passes over a frame a login profile printed ahead of the listing', async () => {
    const forged = 'AC_PS_BEGIN\n  1 1 S init\nAC_PS_END\n';
    const stdout = `${forged}AC_PS_BEGIN@S\n  100 100 Ss elevate\nAC_PS_END@S\n`;

    expect(await find(answer([], { stdout }))).toEqual({ state: 'found', pids: [100] });
  });

  it('says there is none when the whole listing names none', async () => {
    expect(await find(answer(['  300   300 S    somebody else']))).toEqual({ state: 'none' });
  });

  for (const [when, overrides] of [
    ['timed out', { timedOut: true, exitCode: 137 }],
    ['did not finish', { stdout: 'AC_PS_BEGIN@S\n  1 1 S init\n', exitCode: 1 }],
    ['failed after writing a whole frame', { stdout: 'AC_PS_BEGIN@S\n  1 1 S init\nAC_PS_END@S\n', exitCode: 1 }],
    ['listed nothing at all', { stdout: 'AC_PS_BEGIN@S\nAC_PS_END@S\n' }],
    ['is only a frame a login profile printed', { stdout: 'AC_PS_BEGIN\n  1 1 S init\nAC_PS_END\n' }],
    ['appears in two frames', { stdout: 'AC_PS_BEGIN@S\n  1 1 S init\nAC_PS_END@S\n'.repeat(2) }],
    ['was refused', { stdout: '', stderr: 'a password is required\n', exitCode: 1 }],
  ] as const) {
    it(`gives no answer when the listing ${when}`, async () => {
      expect((await find(answer([], overrides))).state).toBe('unknown');
    });
  }
});

describe.skipIf(Bun.which('setsid') === null)('in a real shell', () => {
  const groups: number[] = [];

  afterEach(() => {
    for (const pgid of groups.splice(0)) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });

  /**
   * `detached` makes the outer shell lead a group already, in which case
   * `setsid` has to fork: both launches must be waited for.
   */
  for (const detached of [false, true]) {
    it(`runs the command as a group leader and waits for it when the outer shell ${detached ? 'already leads' : 'does not lead'} a group`, async () => {
      // The command prints its own process id and group, then takes a moment.
      const command = inOwnProcessGroup(`echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')"; sleep 0.3; echo done; exit 7`, MARKER);

      // Unterminated output before the command, as a profile may leave.
      const child = Bun.spawn(['sh', '-c', `printf 'profile' >&2; ${command}`], {
        cwd: '/',
        stdout: 'pipe',
        stderr: 'pipe',
        detached,
      });
      const group = await readProcessGroupLine(child.stderr, MARKER, 5_000);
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
    const command = inOwnProcessGroup(`sh -c 'sleep 5 >/dev/null 2>&1 & ps -o pgid= -p $!; kill $!'`, MARKER);

    const child = Bun.spawn(['sh', '-c', command], { cwd: '/', stdout: 'pipe', stderr: 'pipe' });
    const group = await readProcessGroupLine(child.stderr, MARKER, 5_000);

    expect(Number((await new Response(child.stdout).text()).trim())).toBe(group.pgid!);
  });

  it("finds a copy that left its wrapper's session, with what it started", async () => {
    const marker = newCopyMarker();
    const command = inOwnProcessGroup('echo started; sleep 30', marker);
    const wrapper = Bun.spawn(['sh', '-c', command], { cwd: '/', stdout: 'pipe', stderr: 'pipe', detached: true });
    groups.push(wrapper.pid);
    const group = await readProcessGroupLine(wrapper.stderr, marker, 5_000);
    // Nothing else is ever signalled as a group.
    if (group.pgid !== null && group.pgid > 1) groups.push(group.pgid);
    await wrapper.stdout.getReader().read();
    const sessions = new Set([wrapper.pid]);

    // The line is printed before `sleep` is started.
    const deadline = Date.now() + 5_000;
    let found = await findCopyProcesses({ marker, sessions, username: null }, {});
    while (found.state === 'found' && found.pids.length < 3 && Date.now() < deadline) {
      await Bun.sleep(20);
      found = await findCopyProcesses({ marker, sessions, username: null }, {});
    }

    // The waiting `setsid`, the copy's shell and its `sleep`.
    expect(found.state).toBe('found');
    if (found.state !== 'found') return;
    expect(found.pids).toContain(wrapper.pid);
    expect(found.pids).toContain(group.pgid!);
    expect(found.pids).toHaveLength(3);
    expect(sessions).toEqual(new Set([wrapper.pid, group.pgid!]));

    process.kill(-group.pgid!, 'SIGKILL');
    await wrapper.exited;
    expect(await findCopyProcesses({ marker, sessions, username: null }, {})).toEqual({ state: 'none' });
  });
});
