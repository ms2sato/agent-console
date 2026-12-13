/**
 * The CLI's per-process session record, read by the real script: real record
 * files (see `claude-home-fixtures.ts`), real processes and the real `/proc`.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { $ } from 'bun';
import * as path from 'node:path';
import { readLiveConversation } from '../claude-live-session.js';
import { rootLogger } from '../../lib/logger.js';
import { createClaudeHomes, type ClaudeHomes } from '../../__tests__/utils/claude-home-fixtures.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const USER = 'alice';
const ID = '11111111-1111-4111-8111-111111111111';

/** A PTY stand-in: a shell that started some processes and waits for them. */
interface Tree {
  root: number;
  children: number[];
}

describe('readLiveConversation', () => {
  let homes: ClaudeHomes;
  let cwd: string;
  const trees: Tree[] = [];

  beforeEach(async () => {
    await assertRealFs('claude-live-session');
    homes = createClaudeHomes();
    cwd = path.join(homes.root, 'worktree');
    await $`mkdir -p ${cwd}`.quiet();
  });

  /** Every shell spawned, whether or not its fixture came to be. Each leads its own group. */
  const shells: Array<ReturnType<typeof Bun.spawn>> = [];

  afterEach(async () => {
    trees.splice(0);
    for (const shell of shells.splice(0)) {
      try {
        process.kill(-shell.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      await shell.exited;
    }
    await homes.cleanup();
  });

  /**
   * A shell running `body`, which must print one line of `count` pids. The
   * pids are kept only if the whole line arrived.
   */
  async function tree(body = 'sleep 30 & echo $!; wait', count = 1): Promise<Tree> {
    const shell = Bun.spawn(['sh', '-c', body], { stdout: 'pipe', detached: true });
    shells.push(shell);
    const reader = shell.stdout.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('\n')) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the shell ended before printing its pids: ${JSON.stringify(text)}`);
      text += decoder.decode(value, { stream: true });
    }
    reader.releaseLock();
    const children = text.slice(0, text.indexOf('\n')).trim().split(/\s+/).map(Number);
    if (children.length !== count || !children.every((pid) => Number.isInteger(pid) && pid > 1)) {
      throw new Error(`expected ${count} pid(s), got ${JSON.stringify(text)}`);
    }
    const started = { root: shell.pid, children };
    trees.push(started);
    return started;
  }

  describe('the process-tree fixture', () => {
    it('waits for the whole line', async () => {
      const { children } = await tree(`sleep 30 & a=$!; printf '%s' "$a"; sleep 0.2; echo " $a"; wait`, 2);
      expect(children[1]).toBe(children[0]!);
    });

    for (const [what, body] of [
      ['the shell ends without a line', 'printf 12'],
      ['the line is empty', 'echo; sleep 30'],
      ['a value is not a pid above 1', 'echo 1; sleep 30'],
    ] as const) {
      it(`fails, keeping no pid, when ${what}`, async () => {
        const before = trees.length;
        await expect(tree(body)).rejects.toThrow(/pid/);
        expect(trees).toHaveLength(before);
      });
    }
  });

  /** Field 22 of the process's stat line. */
  async function startTime(pid: number): Promise<string> {
    const stat = await Bun.file(`/proc/${pid}/stat`).text();
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
  }

  async function record(pid: number, overrides: Record<string, unknown> = {}, file = `${pid}.json`, owner = USER) {
    await homes.write(
      owner,
      `sessions/${file}`,
      JSON.stringify({
        pid,
        sessionId: ID,
        cwd,
        procStart: await startTime(pid).catch(() => '1'),
        version: '2.1.346',
        kind: 'interactive',
        status: 'idle',
        ...overrides,
      }),
    );
  }

  function read(ptyPid: number, overrides: Partial<Parameters<typeof readLiveConversation>[0]> = {}) {
    return readLiveConversation({
      username: USER,
      ptyPid,
      cwd,
      configDir: homes.homeOf(USER),
      timeoutMs: 5_000,
      runAsUserImpl: homes.runAsUserImpl,
      ...overrides,
    });
  }

  const live = (sessionId = ID) => ({ kind: 'live' as const, sessionId, process: expect.stringMatching(/^\d+:\d+$/) });
  const NONE = { kind: 'none' as const };

  it('accepts the record of a process below the PTY root', async () => {
    const { root, children } = await tree();
    await record(children[0]!);
    expect(await read(root)).toEqual({
      kind: 'live',
      sessionId: ID,
      process: `${children[0]}:${await startTime(children[0]!)}`,
    });
  });

  describe('a CLI that keeps its files elsewhere than a new session would', () => {
    it("is reported when its environment names the directory", async () => {
      const other = homes.homeOf('other');
      const { root, children } = await tree(`CLAUDE_CONFIG_DIR='${other}' sleep 30 & echo $!; wait`);
      await record(children[0]!, {}, undefined, 'other');

      expect(await read(root)).toEqual({ kind: 'elsewhere', found: other, expected: homes.homeOf(USER) });
    });

    it("is reported when it uses the account's ~/.claude", async () => {
      const userHome = `${homes.root}/user-home`;
      await homes.write('other', '.keep', '');
      const { root, children } = await tree('env -u CLAUDE_CONFIG_DIR sleep 30 & echo $!; wait');
      await record(children[0]!, {}, undefined, 'other');
      await Bun.$`mkdir -p ${userHome} && mv ${homes.homeOf('other')} ${`${userHome}/.claude`}`.quiet();

      const result = await read(root, {
        runAsUserImpl: (opts) => homes.runAsUserImpl({ ...opts, env: { ...opts.env, HOME: userHome } }),
      });

      expect(result).toEqual({ kind: 'elsewhere', found: `${userHome}/.claude`, expected: homes.homeOf(USER) });
    });
  });

  it('accepts the record of the PTY root itself', async () => {
    const { root } = await tree();
    await record(root);
    expect(await read(root)).toEqual(live());
  });

  it('accepts a record that names the directory by its physical path', async () => {
    const { root, children } = await tree();
    await $`ln -s ${cwd} ${path.join(homes.root, 'link')}`.quiet();
    await record(children[0]!);
    expect(await read(root, { cwd: path.join(homes.root, 'link') })).toEqual(live());
  });

  it('ignores the record of a dead process', async () => {
    const { root, children } = await tree();
    await record(children[0]!);
    process.kill(children[0]!, 'SIGKILL');
    await Bun.sleep(100);
    expect(await read(root)).toEqual(NONE);
  });

  it('ignores a process outside the PTY tree', async () => {
    const mine = await tree();
    const other = await tree();
    await record(other.children[0]!);
    expect(await read(mine.root)).toEqual(NONE);
    // Control: the same record counts for its own tree.
    expect(await read(other.root)).toEqual(live());
  });

  for (const [what, overrides] of [
    ['a start time of another process', { procStart: '1' }],
    ['another working directory', { cwd: '/somewhere/else' }],
    ['another pid than its file name', { pid: 1 }],
    ['no session id', { sessionId: undefined }],
    ['a session id that is not a plain id', { sessionId: '../x' }],
    ['a process that is not interactive', { kind: 'print' }],
  ] as const) {
    it(`ignores a record with ${what}`, async () => {
      const { root, children } = await tree();
      await record(children[0]!, overrides);
      expect(await read(root)).toEqual(NONE);
    });
  }

  it('ignores a record that is not JSON', async () => {
    const { root, children } = await tree();
    await homes.write(USER, `sessions/${children[0]}.json`, '{"pid":');
    expect(await read(root)).toEqual(NONE);
  });

  it('ignores a record that cannot be read', async () => {
    const { root, children } = await tree();
    await record(children[0]!);
    await $`chmod 000 ${path.join(homes.homeOf(USER), `sessions/${children[0]}.json`)}`.quiet();
    expect(await read(root)).toEqual(NONE);
  });

  it('finds nothing when there are no records', async () => {
    const { root } = await tree();
    expect(await read(root)).toEqual(NONE);
  });

  it('warns every time it cannot read, for a caller that does not say otherwise', async () => {
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    const failing = async () => ({ stdout: '', stderr: '', exitCode: 137, timedOut: true, cwdFailed: false });
    try {
      await read(1234, { runAsUserImpl: failing });
      await read(1234, { runAsUserImpl: failing });

      const logged = warn.mock.calls.filter((call) => call[1] === "Could not read the CLI's session records");
      expect(logged).toHaveLength(2);
      expect(logged[1][0]).toMatchObject({ username: USER, reason: 'timed out' });
    } finally {
      warn.mockRestore();
    }
  });

  it('finds nothing when the records cannot be read in time', async () => {
    const { root, children } = await tree();
    await record(children[0]!);
    const hang: typeof homes.runAsUserImpl = (opts) => homes.runAsUserImpl({ ...opts, command: 'sleep 30' });
    expect(await read(root, { timeoutMs: 200, runAsUserImpl: hang })).toEqual({ ...NONE, unreadable: 'timed out' });
  }, 10_000);

  it('refuses while a dialog is open', async () => {
    const { root, children } = await tree();
    await record(children[0]!, { status: 'waiting', waitingFor: 'dialog open' });
    expect(await read(root)).toEqual({ kind: 'refused', reason: expect.stringContaining('close the dialog and try again') });
  });

  for (const [what, overrides] of [
    ['waiting for a permission prompt', { status: 'waiting', waitingFor: 'permission prompt' }],
    ['waiting for something unknown', { status: 'waiting', waitingFor: 'a new thing' }],
    ['in an unknown status', { status: 'dreaming', waitingFor: 'dialog open' }],
    ['without a status', { status: undefined }],
    ['with a status of another type', { status: 7, waitingFor: {} }],
  ] as const) {
    it(`accepts a record ${what}`, async () => {
      const { root, children } = await tree();
      await record(children[0]!, overrides);
      expect(await read(root)).toEqual(live());
    });
  }

  it('takes the worker\'s own CLI over a `claude` it started itself', async () => {
    const { root, children } = await tree(
      `sh -c 'sleep 30 & echo $$ $!; wait' & wait`,
      2,
    );
    const [outer, nested] = children as [number, number];
    await record(outer);
    await record(nested, { sessionId: 'nested' });
    expect(await read(root)).toEqual(live());
  });

  /** The worker's CLI and, below it, a `claude` it started itself. */
  const nestedTree = () => tree(`sh -c 'sleep 30 & echo $$ $!; wait' & wait`, 2);

  for (const [what, rejectOwner] of [
    ['names another directory', (outer: number) => record(outer, { cwd: '/somewhere/else' })],
    ['is cut short', (outer: number) => homes.write(USER, `sessions/${outer}.json`, '{"pid":')],
    [
      'cannot be read',
      async (outer: number) => {
        await record(outer);
        await $`chmod 000 ${path.join(homes.homeOf(USER), `sessions/${outer}.json`)}`.quiet();
      },
    ],
  ] as const) {
    it(`never takes the record of a process below a CLI whose own record ${what}`, async () => {
      const { root, children } = await nestedTree();
      const [outer, nested] = children as [number, number];
      await rejectOwner(outer);
      await record(nested, { sessionId: 'nested' });
      expect(await read(root)).toEqual(NONE);
    });
  }

  it('takes a record below a process whose file is left from an earlier one', async () => {
    const { root, children } = await nestedTree();
    const [outer, nested] = children as [number, number];
    await record(outer, { procStart: '1' });
    await record(nested);
    expect(await read(root)).toEqual(live());
  });

  it('takes the PTY root\'s own record over one below it', async () => {
    const { root, children } = await tree();
    await record(root);
    await record(children[0]!, { sessionId: 'nested' });
    expect(await read(root)).toEqual(live());
  });

  it('takes no record below a PTY root whose own record is rejected', async () => {
    const { root, children } = await tree();
    await record(root, { cwd: '/somewhere/else' });
    await record(children[0]!, { sessionId: 'nested' });
    expect(await read(root)).toEqual(NONE);
  });

  it('refuses when two unrelated processes of the PTY each have a record', async () => {
    const { root, children } = await tree('sleep 30 & a=$!; sleep 30 & echo $a $!; wait', 2);
    await record(children[0]!);
    await record(children[1]!, { sessionId: 'second' });
    expect(await read(root)).toEqual({ kind: 'refused', reason: expect.stringContaining('more than one Claude process') });
  });
});
