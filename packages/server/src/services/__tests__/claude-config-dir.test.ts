/**
 * The config directory is read through the worker's own spawn, over real PTYs
 * and real shells. The elevation is stood in for by running its command line in
 * a login shell whose HOME is the target account's, re-parsed there the way the
 * elevation re-parses it: every character but letters, digits, `_`, `-` and `$`
 * is escaped, so `$name` expands in that shell even from inside quotes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { $ } from 'bun';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isConfigDirProbe, readAgentWorkerConfigDir, readEmbeddedConfigDir } from '../claude-config-dir.js';
import { MultiUserMode, SingleUserMode, type PtySpawnRequest } from '../user-mode.js';
import { runAsUser } from '../privilege-elevation.js';
import { bunTerminalProvider, type PtyProvider } from '../../lib/pty-provider.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const ALICE = 'ac-test-alice';
const SHARED = 'ac-test-shared';
const VARIABLE = 'CLAUDE_CONFIG_DIR';

let root: string;
const savedEnv = { configDir: process.env.CLAUDE_CONFIG_DIR, home: process.env.AGENT_CONSOLE_HOME };

const homeOf = (username: string) => path.join(root, username);

/** Runs what follows `-i` in the elevation argv as the target user's login shell would get it. */
const elevatingProvider: PtyProvider = {
  spawn(_command, args, options) {
    const username = args[1]!;
    const reparsed = args.at(-1)!.replace(/[^A-Za-z0-9_$-]/g, '\\$&');
    return bunTerminalProvider.spawn('/bin/bash', ['-l', '-c', `sh -c ${reparsed}`], {
      ...options,
      cwd: root,
      env: { HOME: homeOf(username), SHELL: '/bin/bash', PATH: '/usr/bin:/bin', TERM: 'dumb' },
    });
  },
};

async function startupFile(username: string, name: '.profile' | '.bashrc', content: string) {
  await Bun.write(path.join(homeOf(username), name), content);
}

beforeEach(async () => {
  await assertRealFs('claude-config-dir');
  root = path.join(os.tmpdir(), `agent-console-config-dir-${randomUUID()}`);
  for (const user of [ALICE, SHARED, 'server']) await $`mkdir -p ${path.join(root, user)}`.quiet();
  process.env.AGENT_CONSOLE_HOME = path.join(root, 'server');
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(async () => {
  for (const [key, value] of [
    ['CLAUDE_CONFIG_DIR', savedEnv.configDir],
    ['AGENT_CONSOLE_HOME', savedEnv.home],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await $`rm -rf ${root}`.quiet();
});

describe('readAgentWorkerConfigDir', () => {
  const userRepository = {} as UserRepository;

  async function read(
    username: string,
    repositoryEnvVars: Record<string, string> = {},
    timeoutMs = 10_000,
    templateEnv: Record<string, string> = {},
  ) {
    const mode = await MultiUserMode.create(elevatingProvider, userRepository);
    return readAgentWorkerConfigDir({
      spawnPty: (request) => mode.spawnPty(request),
      sessionId: 'session-1',
      username,
      cwd: root,
      repositoryEnvVars,
      templateEnv,
      timeoutMs,
    });
  }

  it("is the account's ~/.claude when nothing sets it", async () => {
    expect(await read(ALICE)).toEqual({ ok: true, dir: `${homeOf(ALICE)}/.claude` });
  });

  it("is the account's ~/.claude when it is set to nothing", async () => {
    await startupFile(ALICE, '.profile', `export ${VARIABLE}=\n`);

    expect(await read(ALICE)).toEqual({ ok: true, dir: `${homeOf(ALICE)}/.claude` });
  });

  it('spawns a PTY that is told apart from a worker', async () => {
    const mode = await MultiUserMode.create(elevatingProvider, userRepository);
    const spawned: PtySpawnRequest[] = [];
    await readAgentWorkerConfigDir({
      spawnPty: (request) => {
        spawned.push(request);
        return mode.spawnPty(request);
      },
      sessionId: 'session-1',
      username: ALICE,
      cwd: root,
      repositoryEnvVars: {},
      templateEnv: {},
      timeoutMs: 10_000,
    });

    expect(spawned.map(isConfigDirProbe)).toEqual([true]);
    const probe = spawned[0]!;
    if (probe.type !== 'agent') throw new Error('not an agent spawn');
    expect(isConfigDirProbe({ ...probe, agentConsoleContext: { ...probe.agentConsoleContext, workerId: 'w1' } })).toBe(false);
  });

  it('answers only once the probe shell has gone', async () => {
    const mode = await MultiUserMode.create(elevatingProvider, userRepository);
    let pid = 0;

    await readAgentWorkerConfigDir({
      spawnPty: (request) => {
        const pty = mode.spawnPty(request);
        pid = pty.pid;
        return pty;
      },
      sessionId: 'session-1',
      username: ALICE,
      cwd: root,
      repositoryEnvVars: {},
      templateEnv: {},
      timeoutMs: 10_000,
    });

    // Signal 0 only asks whether there is such a process.
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  });

  it('takes the repository variable', async () => {
    expect(await read(ALICE, { [VARIABLE]: '/srv/from repository' })).toEqual({ ok: true, dir: '/srv/from repository' });
  });

  it('takes the variable of the login profile', async () => {
    await startupFile(ALICE, '.profile', `export ${VARIABLE}=/srv/from-profile\n`);

    expect(await read(ALICE)).toEqual({ ok: true, dir: '/srv/from-profile' });
  });

  // The agent's shell is not a login shell: the profile is not read again after the repository's variables.
  it('gives the repository variable over the login profile to an elevated agent', async () => {
    await startupFile(ALICE, '.profile', `export ${VARIABLE}=/srv/from-profile\n`);

    expect(await read(ALICE, { [VARIABLE]: '/srv/from-repository' })).toEqual({ ok: true, dir: '/srv/from-repository' });
  });

  it("takes what the shell's startup file sets over the repository variable", async () => {
    await startupFile(ALICE, '.bashrc', `export ${VARIABLE}=/srv/from-startup-file\n`);

    expect(await read(ALICE, { [VARIABLE]: '/srv/from-repository' })).toEqual({ ok: true, dir: '/srv/from-startup-file' });
  });

  it('expands a literal $HOME of the repository variable to each account its own', async () => {
    const vars = { [VARIABLE]: '$HOME/claude-files' };

    expect(await read(ALICE, vars)).toEqual({ ok: true, dir: `${homeOf(ALICE)}/claude-files` });
    expect(await read(SHARED, vars)).toEqual({ ok: true, dir: `${homeOf(SHARED)}/claude-files` });
  });

  it("goes through the direct spawn for the server's own user, where the login profile wins", async () => {
    await startupFile(ALICE, '.profile', `export ${VARIABLE}=/srv/from-profile\n`);
    const user = { id: 'u', username: os.userInfo().username, homeDir: homeOf(ALICE) };
    const mode = new SingleUserMode(bunTerminalProvider, user);

    const read = await readAgentWorkerConfigDir({
      spawnPty: (request) => mode.spawnPty(request),
      sessionId: 'session-1',
      username: user.username,
      cwd: root,
      repositoryEnvVars: { [VARIABLE]: '/srv/from-repository', HOME: homeOf(ALICE), SHELL: '/bin/bash' },
      templateEnv: {},
      timeoutMs: 10_000,
    });

    expect(read).toEqual({ ok: true, dir: '/srv/from-profile' });
  });

  it('takes the variables of the agent command over those of the repository, as the worker does', async () => {
    const dir = await read(ALICE, { [VARIABLE]: '/srv/from-repository' }, 10_000, { [VARIABLE]: '/srv/from-template' });

    expect(dir).toEqual({ ok: true, dir: '/srv/from-template' });
  });

  it('reports a shell that ends before it can be asked', async () => {
    await startupFile(ALICE, '.profile', 'exit 7\n');

    expect(await read(ALICE)).toEqual({ ok: false, reason: 'the shell ended with exit code 7' });
  });

  it('reports a shell that does not answer in time', async () => {
    await startupFile(ALICE, '.profile', 'sleep 30\n');

    expect(await read(ALICE, {}, 500)).toEqual({ ok: false, reason: 'timed out' });
  }, 15_000);
});

describe('readEmbeddedConfigDir', () => {
  /** The elevation's login environment, stood in for by the real helper without a user switch. */
  const withLoginVariable =
    (value: string | undefined): typeof runAsUser =>
    (opts) =>
      runAsUser({
        ...opts,
        username: null,
        env: { ...opts.env, HOME: homeOf(ALICE), ...(value === undefined ? {} : { [VARIABLE]: value }) },
      });
  const read = (value: string | undefined) =>
    readEmbeddedConfigDir({ username: ALICE, cwd: root, timeoutMs: 5_000, runAsUserImpl: withLoginVariable(value) });

  it("takes the variable of the account's environment, else its ~/.claude", async () => {
    expect(await read('/srv/from-profile')).toEqual({ ok: true, dir: '/srv/from-profile' });
    expect(await read(undefined)).toEqual({ ok: true, dir: `${homeOf(ALICE)}/.claude` });
    expect(await read('')).toEqual({ ok: true, dir: `${homeOf(ALICE)}/.claude` });
  });

  it('reports a command that fails', async () => {
    const failed = await readEmbeddedConfigDir({
      username: ALICE,
      cwd: path.join(root, 'absent'),
      timeoutMs: 5_000,
      runAsUserImpl: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false, cwdFailed: false }),
    });

    expect(failed).toEqual({ ok: false, reason: 'exit code 1' });
  });
});
