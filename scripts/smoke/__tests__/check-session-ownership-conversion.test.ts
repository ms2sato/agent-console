import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  UsageError,
  assessReceiptFile,
  buildManualRemovalCommandForTarget,
  buildSafeDirectoryTargets,
  buildScratchRootScopePattern,
  classifyConversionConflict,
  interpretGitConfigGetAll,
  buildManualRemovalCommand,
  buildSafeDirectoryUnsetCommand,
  buildUnsetCommandForPattern,
  buildValueExactPattern,
  buildWorktreeScopePattern,
  SHARED_GROUP,
  escapeEre,
  extractConversationIdArg,
  extractPromptFilePath,
  findForbiddenFreshStartTokens,
  findSafeDirectoryResidue,
  isMemberOfGroup,
  parseArgs,
  parseConfigLines,
  shellQuote,
  noteWorkerSpawn,
  type SpawnFailPlan,
  type SpawnRecord,
} from '../check-session-ownership-conversion.js';
import { isConfigDirProbe, readAgentWorkerConfigDir } from '../../../packages/server/src/services/claude-config-dir.js';
import type { PtySpawnRequest } from '../../../packages/server/src/services/user-mode.js';

/**
 * Pure helpers of `scripts/smoke/check-session-ownership-conversion.ts`. The
 * scenarios themselves need two real OS accounts and run only on the real host.
 *
 * The removal-pattern tests run the REAL `git config --unset-all` against a
 * throwaway config FILE (`--file`), never `--global`, so they exercise git's
 * own regular-expression dialect without touching any account's config.
 */

const SENTINEL = 'reserved:fresh-start';

function git(args: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const proc = Bun.spawnSync(['git', ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir(), ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode, out: proc.stdout.toString() };
}

/** Applies the smoke's removal command (its `git config --global` swapped for `--file`) to a throwaway file. */
function removeFromFile(file: string, command: string): void {
  const swapped = command.replace('git config --global', `git config --file ${shellQuote(file)}`);
  const proc = Bun.spawnSync(['sh', '-c', swapped], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir() },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // git exits 5 when nothing matched; anything else is a failure of the command itself.
  expect([0, 5]).toContain(proc.exitCode);
}

function withConfigFile(values: string[], run: (file: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ac-conv-smoke-unit-'));
  const file = path.join(dir, 'gitconfig');
  try {
    for (const v of values) {
      expect(git(['config', '--file', file, '--add', 'safe.directory', v]).code).toBe(0);
    }
    run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function remaining(file: string): string[] {
  const res = git(['config', '--file', file, '--get-all', 'safe.directory']);
  return res.code === 0 ? parseConfigLines(res.out) : [];
}

describe('parseArgs', () => {
  it('skips when there are no arguments (also behind a leading --)', () => {
    expect(parseArgs([])).toEqual({ kind: 'skip' });
    expect(parseArgs(['--'])).toEqual({ kind: 'skip' });
  });

  it('runs with two different account names', () => {
    expect(parseArgs(['acct-a', 'acct_b'])).toEqual({ kind: 'run', accountA: 'acct-a', accountB: 'acct_b' });
    expect(parseArgs(['--', 'acct-a', 'acct_b'])).toEqual({ kind: 'run', accountA: 'acct-a', accountB: 'acct_b' });
  });

  it.each([
    [['one'], 'missing <account-A-username> and/or <account-B-username>'],
    [['a', 'b', 'c'], 'unexpected extra argument(s): c'],
    [['a', 'b', '--bogus'], 'unknown flag: --bogus'],
    [['a', 'a'], 'account A and account B must be different accounts'],
    [['a', "b'; rm"], "account B 'b'; rm' is not a plain OS account name"],
    [['A B', 'b'], "account A 'A B' is not a plain OS account name"],
  ])('rejects %j with a usage error', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('escapeEre / buildValueExactPattern', () => {
  it('escapes every ERE metacharacter and leaves path characters alone', () => {
    expect(escapeEre('a.b+c(d)[e]{f}|g?h*i^j$k\\l')).toBe('a\\.b\\+c\\(d\\)\\[e\\]\\{f\\}\\|g\\?h\\*i\\^j\\$k\\\\l');
    expect(escapeEre('/tmp/ac-x_y/wt-001-ab12')).toBe('/tmp/ac-x_y/wt-001-ab12');
  });

  it('anchors the pattern at both ends', () => {
    expect(buildValueExactPattern('/tmp/x.y')).toBe('^/tmp/x\\.y$');
  });
});

describe('the value-exact removal command removes ONLY the intended value (real git, throwaway config file)', () => {
  const target = '/tmp/ac-session-conversion-smoke-home-Ab12Cd/repositories/o/r/worktrees/wt-001-ab12';

  it('does not remove a path that merely has the target as a prefix or a substring', () => {
    const others = [
      `${target}1`, // target plus a trailing character
      `${target}/sub`, // a path below the target
      `/prefix${target}`, // target as a suffix/substring
      target.replace('wt-001-ab12', 'wt-001-ab13'), // sibling
      '/home/someone/real-project', // an unrelated, pre-existing entry
    ];
    withConfigFile([...others.slice(0, 2), target, ...others.slice(2)], (file) => {
      removeFromFile(file, buildSafeDirectoryUnsetCommand(target));
      expect(remaining(file)).toEqual(others);
    });
  });

  it('removes every duplicate of the target (a racing add can write it twice)', () => {
    withConfigFile([target, '/keep/me', target], (file) => {
      removeFromFile(file, buildSafeDirectoryUnsetCommand(target));
      expect(remaining(file)).toEqual(['/keep/me']);
    });
  });

  it('treats regex metacharacters in the path as literal characters', () => {
    const tricky = '/tmp/a.b+c(d)[e]{f}|g/wt-001';
    // Each of these would match an UNESCAPED pattern built from `tricky`.
    const lookalikes = ['/tmp/aXb+c(d)[e]{f}|g/wt-001', '/tmp/a.bbc(d)[e]{f}|g/wt-001', '/tmp/a.b+cd[e]{f}|g/wt-001', '/tmp/a.b+c(d)e{f}|g/wt-001'];
    withConfigFile([...lookalikes, tricky], (file) => {
      removeFromFile(file, buildSafeDirectoryUnsetCommand(tricky));
      expect(remaining(file)).toEqual(lookalikes);
    });
  });

  it('polarity: an UNANCHORED, UNESCAPED pattern would have removed the neighbours', () => {
    const neighbour = `${target}1`;
    withConfigFile([target, neighbour], (file) => {
      removeFromFile(file, buildUnsetCommandForPattern(target));
      expect(remaining(file)).toEqual([]);
    });
  });

  it('the home-scoped worktree pattern matches only worktrees of that home', () => {
    const home = '/tmp/ac-session-conversion-smoke-home-Ab12Cd';
    const mine = [`${home}/repositories/org/repo/worktrees/wt-001-ab12`, `${home}/repositories/_local/repo/worktrees/wt-012-Zz9x`];
    const notMine = [
      `${home}-other/repositories/org/repo/worktrees/wt-001-ab12`,
      `${home}/repositories/org/repo/worktrees/wt-001-ab12/inner`,
      `${home}/repositories/org/repo`,
      '/tmp/ac-session-conversion-smoke-home-XXXXXX/repositories/org/repo/worktrees/wt-001-ab12',
    ];
    withConfigFile([...mine, ...notMine], (file) => {
      removeFromFile(file, buildUnsetCommandForPattern(buildWorktreeScopePattern(home)));
      expect(remaining(file)).toEqual(notMine);
    });
  });
});

describe('command builders', () => {
  it('quotes a pattern containing a single quote', () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    expect(buildSafeDirectoryUnsetCommand("/tmp/it's")).toBe("git config --global --unset-all safe.directory '^/tmp/it'\\''s$'");
  });

  it('wraps the command for the operator, switching to the account with its own HOME', () => {
    expect(buildManualRemovalCommand('acct-a', buildSafeDirectoryUnsetCommand('/tmp/x'))).toBe(
      "sudo -u acct-a -H git config --global --unset-all safe.directory '^/tmp/x$'",
    );
  });
});

describe('findSafeDirectoryResidue', () => {
  const exact = ['/tmp/scratch/repo/r-1'];
  const scope = ['/tmp/home-1'];

  it('finds an exact path, a scope dir itself and anything under a scope dir', () => {
    const lines = ['/tmp/scratch/repo/r-1', '/tmp/home-1', '/tmp/home-1/repositories/o/r/worktrees/wt-001-ab12', '/unrelated'];
    expect(findSafeDirectoryResidue(lines, exact, scope)).toEqual([
      '/tmp/scratch/repo/r-1',
      '/tmp/home-1',
      '/tmp/home-1/repositories/o/r/worktrees/wt-001-ab12',
    ]);
  });

  it('does not report a prefix-only or substring-only neighbour', () => {
    expect(findSafeDirectoryResidue(['/tmp/scratch/repo/r-10', '/tmp/home-10/x', '/x/tmp/home-1/y', '/tmp/scratch/repo'], exact, scope)).toEqual([]);
  });

  it('ignores blank lines and de-duplicates', () => {
    expect(findSafeDirectoryResidue(['', '  ', '/tmp/scratch/repo/r-1', '/tmp/scratch/repo/r-1'], exact, scope)).toEqual(['/tmp/scratch/repo/r-1']);
  });

  it('returns nothing for an empty list', () => {
    expect(findSafeDirectoryResidue([], exact, scope)).toEqual([]);
  });
});

describe('rendered command inspection', () => {
  it('flags a bare -c (plain or quoted, as continueFallback renders it), --resume and the sentinel', () => {
    expect(findForbiddenFreshStartTokens("cat # -c ''", SENTINEL)).toEqual(['-c']);
    expect(findForbiddenFreshStartTokens("cat # '-c'", SENTINEL)).toEqual(['-c']);
    expect(findForbiddenFreshStartTokens("cat # --resume 'x'", SENTINEL)).toEqual(['--resume']);
    expect(findForbiddenFreshStartTokens(`cat # --session-id '${SENTINEL}'`, SENTINEL)).toEqual([SENTINEL]);
    expect(findForbiddenFreshStartTokens(`cat # -c --resume ${SENTINEL}`, SENTINEL)).toEqual(['-c', '--resume', SENTINEL]);
  });

  it('does not flag a clean fresh-start command or tokens that merely contain "-c"', () => {
    const clean = "cat # --session-id 123e4567-e89b-12d3-a456-426614174000 \"$(cat '/home/b/.agent-console/prompts/w-c.prompt')\"";
    expect(findForbiddenFreshStartTokens(clean, SENTINEL)).toEqual([]);
    expect(findForbiddenFreshStartTokens('cat # --cwd x -ab', SENTINEL)).toEqual([]);
  });

  it('reads the conversation id after --session-id or --resume, quoted or not', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    expect(extractConversationIdArg(`cat # --session-id ${id} `, 'session-id')).toBe(id);
    expect(extractConversationIdArg(`cat # --resume '${id}' `, 'resume')).toBe(id);
    expect(extractConversationIdArg(`cat # --resume '${id}' `, 'session-id')).toBeNull();
    expect(extractConversationIdArg('cat # ', 'resume')).toBeNull();
  });

  it('reads the prompt file path from the prompt substitution', () => {
    expect(extractPromptFilePath("cat # --session-id x \"$(cat '/home/b/.agent-console/prompts/w1.prompt')\"")).toBe('/home/b/.agent-console/prompts/w1.prompt');
    expect(extractPromptFilePath("cat # --session-id x ''")).toBeNull();
  });
});

describe('isMemberOfGroup', () => {
  it('finds the shared group in `id -nG` output, whole names only', () => {
    expect(SHARED_GROUP).toBe('agent-console-users');
    expect(isMemberOfGroup('acct-a users agent-console-users\n', SHARED_GROUP)).toBe(true);
    expect(isMemberOfGroup('agent-console-users', SHARED_GROUP)).toBe(true);
  });

  it('does not match a missing group, a longer or shorter name, or empty output', () => {
    expect(isMemberOfGroup('acct-a users docker\n', SHARED_GROUP)).toBe(false);
    expect(isMemberOfGroup('acct-a agent-console-users2', SHARED_GROUP)).toBe(false);
    expect(isMemberOfGroup('acct-a console-users', SHARED_GROUP)).toBe(false);
    expect(isMemberOfGroup('', SHARED_GROUP)).toBe(false);
  });
});

describe('safe.directory targets (the invoking user is handled too)', () => {
  it('lists account A, account B and the invoking user; only the invoking user is not switched to', () => {
    const targets = buildSafeDirectoryTargets('acct-a', 'acct-b', 'svc-user');
    expect(targets.map((t) => [t.label, t.username, t.elevated])).toEqual([
      ['account A', 'acct-a', true],
      ['account B', 'acct-b', true],
      ['invoking user', 'svc-user', false],
    ]);
  });

  it('the manual command for the invoking user is the bare local command; accounts get the switch wrapper', () => {
    const [a, , invoking] = buildSafeDirectoryTargets('acct-a', 'acct-b', 'svc-user');
    const cmd = buildSafeDirectoryUnsetCommand('/tmp/x');
    expect(buildManualRemovalCommandForTarget(invoking, cmd)).toBe(cmd);
    expect(buildManualRemovalCommandForTarget(a, cmd)).toBe(buildManualRemovalCommand('acct-a', cmd));
  });

  it('the scratch-root pattern removes only values under this run\'s scratch root, from the invoking user\'s config', () => {
    const root = '/tmp/ac-session-conversion-smoke-Ab12Cd';
    const mine = [`${root}/repo/tmpX1`, `${root}/repo/tmpX1/.git`];
    const notMine = [root, `${root}-other/repo/x`, '/home/svc/other-repo', '/tmp/ac-session-conversion-smoke-ZZZZZZ/repo/x'];
    withConfigFile([...mine, ...notMine], (file) => {
      removeFromFile(file, buildUnsetCommandForPattern(buildScratchRootScopePattern(root)));
      expect(remaining(file)).toEqual(notMine);
    });
  });
});

describe('interpretGitConfigGetAll: a failed read is not an empty list', () => {
  it('exit 0 gives the lines', () => {
    expect(interpretGitConfigGetAll({ exitCode: 0, stdout: '/a\n/b\n', stderr: '', timedOut: false })).toEqual({ ok: true, lines: ['/a', '/b'] });
  });

  it('exit 1 with nothing on either stream is git\'s key-not-present: an empty list', () => {
    expect(interpretGitConfigGetAll({ exitCode: 1, stdout: '', stderr: '', timedOut: false })).toEqual({ ok: true, lines: [] });
  });

  it('a timeout, exit 1 with stderr, or any other exit code is a failed read', () => {
    for (const run of [
      { exitCode: 137, stdout: '', stderr: '', timedOut: true },
      { exitCode: 1, stdout: '', stderr: 'fatal: unable to read config file', timedOut: false },
      { exitCode: 128, stdout: '', stderr: '', timedOut: false },
      { exitCode: 3, stdout: '', stderr: 'error: invalid config', timedOut: false },
    ]) {
      expect(interpretGitConfigGetAll(run).ok).toBe(false);
    }
  });
});

describe('classifyConversionConflict', () => {
  it('tells the zero-row compare-and-set apart from the guards that share its error code', () => {
    const wrap = (detail: string) => `Session s1 was changed by another request while it was being converted: ${detail}`;
    expect(classifyConversionConflict(wrap('another conversion won'))).toBe('compare-and-set');
    expect(classifyConversionConflict(wrap('the session was resumed during the conversion'))).toBe('live-session-guard');
    expect(classifyConversionConflict(wrap('the owner changed'))).toBe('owner-changed');
    expect(classifyConversionConflict(wrap('another conversion of this session is in progress'))).toBe('in-progress');
    expect(classifyConversionConflict('something else')).toBe('other');
    expect(classifyConversionConflict('')).toBe('other');
  });
});

describe('assessReceiptFile', () => {
  it('accepts a group-writable file carrying the shared group', () => {
    expect(assessReceiptFile('664 agent-console-users\n', SHARED_GROUP)).toBeNull();
    expect(assessReceiptFile('660 agent-console-users', SHARED_GROUP)).toBeNull();
  });

  it('rejects the umask-0022 shape (0644), a wrong group, a world-writable file and garbage', () => {
    expect(assessReceiptFile('644 agent-console-users', SHARED_GROUP)).toContain('no group-write bit');
    expect(assessReceiptFile('664 acct-a', SHARED_GROUP)).toContain("expected 'agent-console-users'");
    expect(assessReceiptFile('666 agent-console-users', SHARED_GROUP)).toContain('world-writable');
    expect(assessReceiptFile('', SHARED_GROUP)).toContain('unreadable');
  });
});

describe('noteWorkerSpawn', () => {
  const request = (username: string, workerId: string): PtySpawnRequest => ({
    type: 'agent',
    username,
    cwd: '/wt',
    additionalEnvVars: {},
    cols: 80,
    rows: 24,
    command: `agent ${workerId}`,
    agentConsoleContext: { baseUrl: '', sessionId: 's', workerId },
    sentinel: 'READY',
  });
  const isProbe = (spawned: PtySpawnRequest) => spawned.type === 'agent' && spawned.agentConsoleContext.workerId === 'probe';

  it('records and counts worker spawns only, so the probe neither shows up nor uses up the failure', () => {
    const log: SpawnRecord[] = [];
    const plan: SpawnFailPlan = { username: 'b', failOnNth: 2, seen: 0 };

    noteWorkerSpawn(request('b', 'probe'), isProbe, log, plan);
    noteWorkerSpawn(request('b', 'w1'), isProbe, log, plan);
    noteWorkerSpawn(request('b', 'probe'), isProbe, log, plan);
    noteWorkerSpawn(request('a', 'w1'), isProbe, log, plan);

    expect(plan.seen).toBe(1);
    expect(() => noteWorkerSpawn(request('b', 'w2'), isProbe, log, plan)).toThrow('injected PTY spawn failure');
    expect(log.map((record) => `${record.username} ${record.command}`)).toEqual(['b agent w1', 'a agent w1', 'b agent w2']);
  });

  it('neither records nor counts the request the production config directory probe really spawns', async () => {
    const spawned: PtySpawnRequest[] = [];
    await readAgentWorkerConfigDir({
      spawnPty: (probe) => {
        spawned.push(probe);
        throw new Error('captured');
      },
      sessionId: 's',
      username: 'b',
      cwd: '/wt',
      repositoryEnvVars: {},
      templateEnv: {},
      timeoutMs: 1_000,
    });
    const log: SpawnRecord[] = [];
    const plan: SpawnFailPlan = { username: 'b', failOnNth: 1, seen: 0 };

    expect(spawned).toHaveLength(1);
    noteWorkerSpawn(spawned[0]!, isConfigDirProbe, log, plan);

    expect(log).toEqual([]);
    expect(plan.seen).toBe(0);
  });
});
