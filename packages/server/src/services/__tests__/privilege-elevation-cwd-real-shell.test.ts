/**
 * Runs the inner shell strings the elevated runner (`buildInnerCommand`) and the
 * elevated PTY path (`buildElevationArgs`) build against a REAL `sh` and a REAL
 * directory, so "a failed cd never reaches the command" is observed, not read off
 * the string. A command that leaves a sentinel file when it runs is the observable:
 * the sentinel must be absent when the cwd is missing and present when it exists.
 *
 * Real-fs placement: the fixtures need a directory a real `sh` can see, so this
 * file runs in the second (real-fs) `bun test` invocation (`package.json`) and
 * calls `assertRealFs` first. The builders are obtained from a fresh `bun` child
 * because `privilege-elevation.js` and `elevation-args.js` may be replaced
 * process-globally by mocks in sibling test files.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const SERVICES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVILEGE_ELEVATION_TS = join(SERVICES_DIR, 'privilege-elevation.ts');
const ELEVATION_ARGS_TS = join(SERVICES_DIR, 'elevation-args.ts');

let workDir: string;
let existingCwd: string;
let missingCwd: string;
let sentinel: string;

async function runShell(cmd: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

/** Evaluates `expression` (JSON-serialisable result) in a fresh bun child. */
async function evalInChild<T>(imports: string, expression: string, args: string[], cwd = workDir): Promise<T> {
  const script = `${imports}\nconsole.log(JSON.stringify(${expression}));`;
  const r = await runShell(['bun', '-e', script, ...args], cwd);
  if (r.code !== 0) throw new Error(`child failed (${r.code}): ${r.err}`);
  return JSON.parse(r.out.trim().split('\n').pop()!) as T;
}

/** The real `buildInnerCommand(command, cwd, env)`. */
function buildInner(command: string, cwd: string, env?: Record<string, string>): Promise<string> {
  return evalInChild<string>(
    `import { buildInnerCommand } from ${JSON.stringify(PRIVILEGE_ELEVATION_TS)};`,
    'buildInnerCommand(process.argv[1], process.argv[2], JSON.parse(process.argv[3]) ?? undefined)',
    [command, cwd, JSON.stringify(env ?? null)],
  );
}

/** The real `buildElevationArgs(...).innerCommand`. */
function buildPtyInner(command: string, cwd: string): Promise<string> {
  return evalInChild<string>(
    `import { buildElevationArgs } from ${JSON.stringify(ELEVATION_ARGS_TS)};`,
    'buildElevationArgs({ username: "alice", cwd: process.argv[2], additionalEnvVars: {}, command: process.argv[1] }).innerCommand',
    [command, cwd],
  );
}

/** The real `deriveCwdFailed(...)` applied to a real shell run's outcome. */
function deriveFailed(run: { code: number; err: string }, cwd: string): Promise<boolean> {
  return evalInChild<boolean>(
    `import { deriveCwdFailed } from ${JSON.stringify(PRIVILEGE_ELEVATION_TS)};`,
    'deriveCwdFailed({ elevated: true, cwd: process.argv[3], timedOut: false, exitCode: Number(process.argv[1]), stderr: process.argv[2] })',
    [String(run.code), run.err, cwd],
  );
}

const TOUCH_SENTINEL = () => `touch ${JSON.stringify(sentinel)}; echo ran`;

describe('cwd guard in a real shell', () => {
  beforeAll(async () => {
    await assertRealFs('privilege-elevation-cwd-real-shell');
    workDir = await mkdtemp(join(tmpdir(), 'cwd-guard-'));
    existingCwd = join(workDir, 'exists');
    await mkdir(existingCwd);
    missingCwd = join(workDir, 'gone');
    sentinel = join(workDir, 'sentinel');
  });

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true });
  });

  describe('buildInnerCommand', () => {
    it('cwd missing: the command does not run, nothing on stdout, exit 125', async () => {
      const inner = await buildInner(TOUCH_SENTINEL(), missingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(125);
      expect(r.out).toBe('');
      expect(existsSync(sentinel)).toBe(false);
    });

    it('cwd missing with env: the exports and the command are both skipped', async () => {
      const inner = await buildInner(`${TOUCH_SENTINEL()}; echo "$GUARD_PROBE"`, missingCwd, { GUARD_PROBE: 'set' });
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(125);
      expect(r.out).toBe('');
      expect(existsSync(sentinel)).toBe(false);
    });

    it('cwd missing: the real stderr and exit code derive cwdFailed true (positive control for the next case)', async () => {
      const inner = await buildInner(TOUCH_SENTINEL(), missingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(await deriveFailed(r, missingCwd)).toBe(true);
    });

    it('cwd exists and the user command itself exits 125: exit 125 but cwdFailed is false', async () => {
      const inner = await buildInner('echo nope >&2; exit 125', existingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(125);
      expect(r.err).not.toContain('agent-console: working directory');
      expect(await deriveFailed(r, existingCwd)).toBe(false);
    });

    it('positive control: cwd exists, the command runs in it and the exit code is the command\'s', async () => {
      const inner = await buildInner(`${TOUCH_SENTINEL()}; pwd`, existingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(0);
      expect(existsSync(sentinel)).toBe(true);
      expect(r.out).toContain('ran');
      expect(r.out.trim().endsWith(existingCwd)).toBe(true);
      await rm(sentinel);
    });
  });

  describe('buildElevationArgs inner command (PTY login path)', () => {
    it('cwd missing: prints a clear line on stderr, exits 125, the shell command never runs', async () => {
      const inner = await buildPtyInner(TOUCH_SENTINEL(), missingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(125);
      expect(r.out).toBe('');
      expect(r.err).toContain(`agent-console: working directory ${missingCwd} is not available`);
      expect(existsSync(sentinel)).toBe(false);
    });

    it('positive control: cwd exists, the command runs and the exports are applied', async () => {
      const inner = await buildPtyInner(`${TOUCH_SENTINEL()}; echo "$COLORTERM"`, existingCwd);
      const r = await runShell(['sh', '-c', inner], workDir);
      expect(r.code).toBe(0);
      expect(existsSync(sentinel)).toBe(true);
      expect(r.out).toContain('truecolor');
      await rm(sentinel);
    });
  });
});

/**
 * EMULATION of what the elevation tool does to the arguments after `-i`: it
 * joins them with spaces, backslash-escaping every character except
 * alphanumerics, `_`, `-` and `$`, and the target login shell parses that one
 * string. The injected `spawn` below runs the joined string with a real `sh -c`
 * from a directory standing in for the target user's HOME, with a reset
 * environment, and forwards stdin. No user switch happens here; the real-host
 * check is `scripts/smoke/check-run-as-user-delivery.ts`.
 *
 * `EMULATED_DRAIN` additionally models a login profile that reads stdin before
 * the shell named in argv starts: everything, the first line, every byte in
 * front of the first `exec sh -c` found in stdin (for the current preamble,
 * only the begin marker line), or every byte in front of a `#ac-begin` line
 * that the command itself contains.
 */
const EMULATED_LOGIN_SHELL = String.raw`
const emulatedSpawn = (args, options) => {
  const joined = args
    .slice(args.indexOf('-i') + 1)
    .map((arg) => arg.replace(/[^A-Za-z0-9_$-]/gu, '\\$&'))
    .join(' ');
  const home = process.env.EMULATED_HOME;
  // A drain target that is not in stdin would drain nothing and pass for a run that was never tested.
  const bytesBefore = (text) => {
    const at = Buffer.from(options.stdin).indexOf(text);
    if (at <= 0) throw new Error('drain target not found in stdin: ' + JSON.stringify(text));
    return 'dd bs=1 count=' + at + ' of=/dev/null 2>/dev/null; ';
  };
  const drain = {
    none: () => '',
    all: () => 'cat >/dev/null; ',
    'first-line': () => 'read -r _; ',
    'to-command': () => bytesBefore('exec sh -c'),
    'to-inner-line': () => bytesBefore('#ac-begin\nprintf'),
  }[process.env.EMULATED_DRAIN || 'none']();
  return Bun.spawn(['sh', '-c', drain + joined], {
    ...options,
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, USER: 'emulated-user' },
  });
};
`;

interface DeliveredRun {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  /** Binary caller stdin, base64-encoded for the trip into the child. */
  stdinBase64?: string;
  drain?: Drain;
}

type Drain = 'none' | 'all' | 'first-line' | 'to-command' | 'to-inner-line';

/** The real `runAsUser` on its elevated branch, in a child, behind the emulated login shell. */
function runElevated(run: DeliveredRun): Promise<{ stdout: string; stderr: string; exitCode: number; cwdFailed: boolean }> {
  return evalInChild(
    [
      `import { runAsUser } from ${JSON.stringify(PRIVILEGE_ELEVATION_TS)};`,
      `process.env.AUTH_MODE = 'multi-user';`,
      `process.env.EMULATED_HOME = process.argv[2];`,
      EMULATED_LOGIN_SHELL,
      `const { stdinBase64, drain, ...run } = JSON.parse(process.argv[1]);`,
      `process.env.EMULATED_DRAIN = drain ?? 'none';`,
      `if (stdinBase64 !== undefined) run.stdin = new Uint8Array(Buffer.from(stdinBase64, 'base64'));`,
    ].join('\n'),
    `await runAsUser({ username: 'agent-console-emulated-user', timeoutMs: 20000, ...run }, emulatedSpawn)`,
    [JSON.stringify(run), emulatedHome],
    emulatedHome,
  );
}

/** Values the login shell would rewrite if they travelled in its arguments. */
const DOLLAR_VALUES = ['a$HOME-b', 'feat/a$b', "it's $USER", '$(id -un)', '${HOME}'];

let emulatedHome: string;

describe('runAsUser elevated delivery through the login-shell re-join (emulated)', () => {
  let root: string;
  let dollarDir: string;

  beforeAll(async () => {
    await assertRealFs('privilege-elevation-cwd-real-shell');
    root = await mkdtemp(join(tmpdir(), 'elevated-delivery-'));
    emulatedHome = join(root, 'home');
    dollarDir = join(root, 'd$USER ${HOME} $(id -un)');
    await mkdir(emulatedHome);
    await mkdir(dollarDir);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true });
  });

  for (const form of ['without caller stdin', 'with caller stdin'] as const) {
    describe(form, () => {
      const withStdin = form === 'with caller stdin';
      const stdin = withStdin ? 'from-caller' : undefined;
      const tail = withStdin ? '; cat' : '';
      const expectedTail = withStdin ? 'from-caller' : '';

      it('control: the command runs behind the emulated login shell, in its HOME', async () => {
        const r = await runElevated({ command: `pwd${tail}`, stdin });
        expect(r.stderr).toBe('');
        expect(r.stdout).toBe(`${emulatedHome}\n${expectedTail}`);
      });

      for (const value of DOLLAR_VALUES) {
        it(`env value ${JSON.stringify(value)} arrives byte for byte`, async () => {
          const r = await runElevated({ command: `printenv PROBE${tail}`, env: { PROBE: value }, stdin });
          expect(r.stdout).toBe(`${value}\n${expectedTail}`);
          expect(r.exitCode).toBe(0);
        });
      }

      it('a cwd with `$` in its name is entered as named', async () => {
        const r = await runElevated({ command: `pwd${tail}`, cwd: dollarDir, stdin });
        expect(r.stdout).toBe(`${dollarDir}\n${expectedTail}`);
        expect(r.cwdFailed).toBe(false);
      });

      it('a missing cwd still reports cwdFailed and the command does not run', async () => {
        const r = await runElevated({ command: 'echo ran', cwd: join(root, 'gone'), stdin });
        expect(r.stdout).toBe('');
        expect(r.exitCode).toBe(125);
        expect(r.cwdFailed).toBe(true);
      });

      it('an env PATH applies to the command, not to finding the shell that runs it', async () => {
        const r = await runElevated({ command: '/bin/echo "$PATH"; /bin/cat', env: { PATH: '/missing' }, stdin });
        expect({ code: r.exitCode, out: r.stdout }).toEqual({ code: 0, out: `/missing\n${expectedTail}` });
      });

      it('a multi-line command that sets a variable and reads it runs as written', async () => {
        const r = await runElevated({ command: `x=set-inside\nprintf '%s\\n' "$x"${tail}`, stdin });
        expect(r.stdout).toBe(`set-inside\n${expectedTail}`);
      });
    });
  }

  it('writes to a `$id.tsx` path under that name, with caller stdin', async () => {
    const target = join(root, '$id.tsx');
    const r = await runElevated({ command: `cat > '${target}'`, stdin: 'route-body\n' });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('route-body\n');
  });

  it('writes to a `$id.tsx` path under that name, without caller stdin', async () => {
    const target = join(root, '$name.tsx');
    const r = await runElevated({ command: `printf route > '${target}'` });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('route');
  });

  it('binary caller stdin starting with newlines passes through untouched, behind non-ASCII env values', async () => {
    const payload = Buffer.from([0x0a, 0x0a, 0x00, 0xff, 0x24, 0x80, 0x0d, 0x0a, 0x0a]);
    const target = join(root, 'binary');
    const r = await runElevated({
      command: `printenv PROBE; cat > '${target}'`,
      env: { PROBE: 'café ☃ \u{1F600} $HOME' },
      stdinBase64: payload.toString('base64'),
    });
    expect(r.stdout).toBe('café ☃ \u{1F600} $HOME\n');
    expect(r.exitCode).toBe(0);
    expect(readFileSync(target).equals(payload)).toBe(true);
  });
});

interface BootRun {
  command: string;
  /** Added to the preamble length wherever the boot line carries it: a wrong N. */
  countDelta?: number;
  /** Bytes cut off the end of the preamble. */
  cut?: number;
  callerStdin?: string;
  drain?: Drain;
  /**
   * Make the caller stdin exactly as long as what the drain removed and end it
   * with the end marker, so the boot line reads the right number of bytes that
   * end the right way and only their beginning is wrong.
   */
  refillDrain?: boolean;
}

/** The real `buildStdinPreambleDelivery`, optionally tampered with, behind the emulated login shell. */
function runBoot(run: BootRun): Promise<{ code: number; out: string; count: number; preambleBytes: number }> {
  return evalInChild(
    [
      `import { buildStdinPreambleDelivery } from ${JSON.stringify(PRIVILEGE_ELEVATION_TS)};`,
      `process.env.EMULATED_HOME = process.argv[2];`,
      EMULATED_LOGIN_SHELL,
      `let { command, countDelta = 0, cut = 0, callerStdin = '', drain = 'none', refillDrain } = JSON.parse(process.argv[1]);`,
      `process.env.EMULATED_DRAIN = drain;`,
      `const { shellArgs, preamble } = buildStdinPreambleDelivery(command, undefined, { PROBE: 'caf\\u00e9' });`,
      `const count = Number(/count=(\\d+)/.exec(shellArgs[2])[1]);`,
      `const boot = shellArgs[2]`,
      `  .replace('count=' + count, 'count=' + (count + countDelta))`,
      `  .replace(/-eq (\\d+)/, (_, n) => '-eq ' + (Number(n) + countDelta));`,
      `const target = drain === 'to-inner-line' ? '#ac-begin\\nprintf' : 'exec sh -c';`,
      `if (refillDrain) callerStdin = 'x'.repeat(Buffer.from(preamble).indexOf(target) - 7) + '#ac-end';`,
      `const stdin = Buffer.concat([preamble.subarray(0, preamble.length - cut), Buffer.from(callerStdin)]);`,
      `const proc = emulatedSpawn(['-i', shellArgs[0], shellArgs[1], boot], { stdin, stdout: 'pipe', stderr: 'pipe' });`,
      `const out = await new Response(proc.stdout).text();`,
    ].join('\n'),
    `{ code: await proc.exited, out, count, preambleBytes: preamble.length }`,
    [JSON.stringify(run), emulatedHome],
    emulatedHome,
  );
}

// Measured reach, by mutating `buildStdinPreambleDelivery` (behaviour cases;
// the boot-line text itself is also pinned in privilege-elevation.test.ts):
// - dropping the count check fails only "one byte too large, nothing after a
//   complete preamble";
// - dropping both marker matches fails six refusal cases here, both "front
//   drain that leaves something to read" cases and "with caller data that
//   restores the length and the end marker" for the look-alike command;
// - dropping only the begin-marker match fails the two "caller data that
//   restores the length and the end marker" cases;
// - dropping only the end-marker match fails six refusal cases here (the
//   count-too-small, too-large-with-caller-data and truncated-then-caller ones);
// - a fixed begin marker fails the look-alike command's "with caller data" case;
// - counting with `.length` instead of bytes fails the positive control here
//   and the binary-stdin case above, among others;
// - a bare `$ac` in the boot line, or caller bytes placed before the preamble,
//   fails delivery cases above;
// - putting `cd` / `export` back in front of the `exec sh -c` fails the two
//   "env PATH applies to the command" cases;
// - dropping only `echo .` (the `.` stays in the case pattern, the count and
//   the eval) refuses a whole, untruncated read with exit 70, because the
//   pattern requires the trailing `.`. It fails every case that expects the
//   command to run, among them "positive control: the exact count runs the
//   command, and caller stdin starts right after the preamble" and the
//   `spawnAsUser` "positive control" below;
// - dropping `echo .` consistently (case pattern, count and eval rewritten
//   with it) fails no behaviour case, only the boot-line text pin "the boot
//   line is one line with no `$` form the login shell would expand" in
//   privilege-elevation.test.ts. The preamble has no trailing newline, so
//   `$()` strips nothing from a whole read, and the count already refuses a
//   read that lost trailing newlines.
//
// "drain all" stays at exit 70 under each boot-line mutation: an empty read
// never matches. It guards against the check moving into stdin content.
describe('stdin preamble boot line is fail-closed', () => {
  let root: string;
  let marker: string;

  beforeAll(async () => {
    await assertRealFs('privilege-elevation-cwd-real-shell');
    root = await mkdtemp(join(tmpdir(), 'preamble-boot-'));
    emulatedHome = join(root, 'home');
    await mkdir(emulatedHome);
    marker = join(root, 'ran');
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true });
  });

  const command = () => `touch '${marker}'; printf '%s|' "$PROBE"; cat`;

  afterEach(async () => {
    await rm(marker, { force: true });
  });

  it('positive control: the exact count runs the command, and caller stdin starts right after the preamble', async () => {
    const r = await runBoot({ command: command(), callerStdin: '\n\ncaller\n' });
    expect(r.code).toBe(0);
    expect(r.out).toBe('café|\n\ncaller\n');
    expect(r.count).toBe(r.preambleBytes);
    expect(existsSync(marker)).toBe(true);
  });

  it.each([
    ['a count one byte too large, nothing after a complete preamble', { countDelta: 1 }],
    ['a count one byte too small', { countDelta: -1, callerStdin: 'caller' }],
    ['a count far too small', { countDelta: -20, callerStdin: 'caller' }],
    ['a count one byte too large, caller stdin starting with newlines', { countDelta: 1, callerStdin: '\n\ncaller' }],
    ['a count two bytes too large, caller stdin being only newlines', { countDelta: 2, callerStdin: '\n\n\n' }],
    ['a count too large, ordinary caller stdin', { countDelta: 3, callerStdin: 'caller' }],
    ['a truncated preamble with nothing after it', { cut: 3 }],
    ['a truncated preamble followed by caller stdin', { cut: 3, callerStdin: 'caller' }],
  ] as Array<[string, Omit<BootRun, 'command'>]>)('%s: exit 70 and nothing runs', async (_label, tamper) => {
    const r = await runBoot({ command: command(), ...tamper });
    expect({ code: r.code, out: r.out, ran: existsSync(marker) }).toEqual({ code: 70, out: '', ran: false });
  });
});

/**
 * A script that is itself the stdin of `sh -s`, with its guard (`|| exit`)
 * inside that stdin. Kept here as a fixture, not production code, to show why
 * such a guard cannot fail closed: it is only evaluated if it is read.
 */
function stdinScriptShape(command: string): string {
  return (
    `ac_script=$(cat <<'AC_FIXTURE'\n${command}\nAC_FIXTURE_END\nAC_FIXTURE\n) || exit\n` +
    `exec sh -c "\${ac_script%?AC_FIXTURE_END}" </dev/null\n`
  );
}

/** Runs the fixture shape as `sh -s` behind the emulated login shell. */
function runStdinScript(command: string, drain: Drain): Promise<{ code: number; out: string }> {
  return evalInChild(
    [
      `process.env.EMULATED_HOME = process.argv[2];`,
      `process.env.EMULATED_DRAIN = process.argv[3];`,
      EMULATED_LOGIN_SHELL,
      `const proc = emulatedSpawn(['-i', 'sh', '-s'], { stdin: Buffer.from(process.argv[1]), stdout: 'pipe', stderr: 'pipe' });`,
      `const out = await new Response(proc.stdout).text();`,
    ].join('\n'),
    `{ code: await proc.exited, out }`,
    [stdinScriptShape(command), emulatedHome, drain],
    emulatedHome,
  );
}

describe('a login profile that reads stdin before the argv shell starts', () => {
  let root: string;
  let marker: string;

  beforeAll(async () => {
    await assertRealFs('privilege-elevation-cwd-real-shell');
    root = await mkdtemp(join(tmpdir(), 'drained-stdin-'));
    emulatedHome = join(root, 'home');
    await mkdir(emulatedHome);
    marker = join(root, 'ran');
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true });
  });

  afterEach(async () => {
    await rm(marker, { force: true });
  });

  const command = () => `touch '${marker}'; echo ran`;

  describe('a guard placed inside stdin content (fixture): the hole', () => {
    it('positive control: undrained, the command runs', async () => {
      expect(await runStdinScript(command(), 'none')).toEqual({ code: 0, out: 'ran\n' });
    });

    it('stdin fully drained: exit 0 with nothing run', async () => {
      expect(await runStdinScript(command(), 'all')).toEqual({ code: 0, out: '' });
      expect(existsSync(marker)).toBe(false);
    });

    it('first line drained: the command line runs directly in the outer shell', async () => {
      const r = await runStdinScript(command(), 'first-line');
      expect(r.out).toBe('ran\n');
      expect(existsSync(marker)).toBe(true);
    });
  });

  describe('buildStdinPreambleDelivery, with no caller bytes after the preamble', () => {
    it('positive control: undrained, the command runs', async () => {
      const r = await runBoot({ command: command() });
      expect(r.code).toBe(0);
      expect(existsSync(marker)).toBe(true);
    });

    it.each(['all', 'first-line', 'to-command'] as const)('drain %s: exit 70 and nothing runs', async (drain) => {
      const r = await runBoot({ command: command(), drain });
      expect({ code: r.code, out: r.out, ran: existsSync(marker) }).toEqual({ code: 70, out: '', ran: false });
    });
  });

  describe('a front drain that leaves something to read', () => {
    it.each([
      ['ordinary caller data behind it', { callerStdin: 'x'.repeat(200) }],
      ['caller data that restores the length and the end marker', { refillDrain: true }],
    ] as Array<[string, Omit<BootRun, 'command'>]>)('%s: exit 70 and nothing runs', async (_label, extra) => {
      const r = await runBoot({ command: command(), drain: 'to-command', ...extra });
      expect({ code: r.code, out: r.out, ran: existsSync(marker) }).toEqual({ code: 70, out: '', ran: false });
    });
  });

  describe('a command containing a line that looks like a begin marker, drained up to that line', () => {
    const lookalike = '#ac-begin\nprintf ran\n#';

    it('positive control: undrained, the command runs', async () => {
      const r = await runElevated({ command: lookalike });
      expect({ code: r.exitCode, out: r.stdout }).toEqual({ code: 0, out: 'ran' });
    });

    it('exit 70 and nothing runs', async () => {
      const r = await runElevated({ command: lookalike, drain: 'to-inner-line' });
      expect({ code: r.exitCode, out: r.stdout }).toEqual({ code: 70, out: '' });
    });

    // Length and end marker are both satisfied here; only the begin marker can refuse it.
    it('with caller data that restores the length and the end marker: exit 70 and nothing runs', async () => {
      const r = await runBoot({ command: lookalike, drain: 'to-inner-line', refillDrain: true });
      expect({ code: r.code, out: r.out }).toEqual({ code: 70, out: '' });
    });
  });

  describe('through runAsUser', () => {
    for (const [form, stdin] of [['no stdin option', undefined], ['empty caller stdin', '']] as const) {
      describe(form, () => {
        const run = (drain: Drain) =>
          runElevated({ command: command(), cwd: root, env: { PROBE: 'set' }, stdin, drain });

        it('positive control: undrained, the command runs', async () => {
          const r = await run('none');
          expect(r.exitCode).toBe(0);
          expect(existsSync(marker)).toBe(true);
        });

        it.each(['all', 'first-line', 'to-command'] as const)('drain %s: exit 70 and nothing runs', async (drain) => {
          const r = await run(drain);
          expect({ code: r.exitCode, out: r.stdout, ran: existsSync(marker) }).toEqual({ code: 70, out: '', ran: false });
        });
      });
    }
  });
});

interface SpawnedRun {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  newProcessGroup?: boolean;
  /** Written to the returned sink: the first before any await, each later one a while after. */
  writes?: string[];
}

/** The real `spawnAsUser` on its elevated branch, in a child, behind the emulated login shell. */
function spawnElevated(run: SpawnedRun): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return evalInChild(
    [
      `import { spawnAsUser } from ${JSON.stringify(PRIVILEGE_ELEVATION_TS)};`,
      `process.env.AUTH_MODE = 'multi-user';`,
      `process.env.EMULATED_HOME = process.argv[2];`,
      EMULATED_LOGIN_SHELL,
      `const { writes = [], ...opts } = JSON.parse(process.argv[1]);`,
      `const { subprocess, stdin } = spawnAsUser({ username: 'agent-console-emulated-user', ...opts }, emulatedSpawn);`,
      // No await between the return and the first write: the caller's earliest possible write.
      `for (const [index, chunk] of writes.entries()) {`,
      `  if (index > 0) await Bun.sleep(100);`,
      `  stdin.write(chunk);`,
      `  await stdin.flush();`,
      `}`,
      `await stdin.end();`,
      `const [stdout, stderr] = await Promise.all([new Response(subprocess.stdout).text(), new Response(subprocess.stderr).text()]);`,
    ].join('\n'),
    `{ stdout, stderr, exitCode: await subprocess.exited }`,
    [JSON.stringify(run), emulatedHome],
    emulatedHome,
  );
}

// Measured reach in this describe, by mutating `spawnAsUser`'s elevated branch.
// Names: [control] "positive control: the command runs...", [multi] "a
// multi-line command runs as written", [var] "a variable assigned and read...",
// [for] "a for loop...", [env-HOME] / [env-b] / [env-quoted] the three "env
// value ... arrives byte for byte" cases, [cwd] "a cwd with `$` in its name...",
// [bytes] "bytes the caller writes after the return...", [group]
// "newProcessGroup: the shell running the command leads its own group...".
// - dropping the preamble write fails all of [control] [multi] [var] [for]
//   [env-HOME] [env-b] [env-quoted] [cwd] [bytes] [group];
// - writing the preamble in a microtask after the return fails those same ten;
// - putting the command back in argv with no preamble fails [multi] [var]
//   [for] [env-HOME] [env-b] [env-quoted] [cwd] [group];
// - removing the setsid wrapper fails [group];
// - `setsid` in argv in front of the boot line instead fails nothing here (the
//   `exec` chain keeps the group leader's pid); privilege-elevation.test.ts
//   pins the placement;
// - dropping the flush, or not catching a returned promise, fails nothing here.
describe('spawnAsUser elevated delivery through the login-shell re-join (emulated)', () => {
  let root: string;
  let dollarDir: string;

  beforeAll(async () => {
    await assertRealFs('privilege-elevation-cwd-real-shell');
    root = await mkdtemp(join(tmpdir(), 'spawned-delivery-'));
    emulatedHome = join(root, 'home');
    dollarDir = join(root, 'd$USER ${HOME}');
    await mkdir(emulatedHome);
    await mkdir(dollarDir);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true });
  });

  it('positive control: the command runs behind the emulated login shell, in its HOME', async () => {
    const r = await spawnElevated({ command: 'pwd' });
    expect(r).toEqual({ stdout: `${emulatedHome}\n`, stderr: '', exitCode: 0 });
  });

  it.each([
    ['a multi-line command', 'echo first\necho second', 'first\nsecond\n'],
    ['a variable assigned and read', `x=set-inside\nprintf '%s\\n' "$x"`, 'set-inside\n'],
    ['a for loop', 'for i in a b\ndo\n  echo "item $i"\ndone', 'item a\nitem b\n'],
  ])('%s runs as written', async (_label, command, stdout) => {
    const r = await spawnElevated({ command });
    expect(r).toEqual({ stdout, stderr: '', exitCode: 0 });
  });

  it.each(['a$HOME-b', 'feat/a$b', `it's "quoted" $USER`])('env value %j arrives byte for byte', async (value) => {
    const r = await spawnElevated({ command: 'printenv PROBE', env: { PROBE: value } });
    expect(r).toEqual({ stdout: `${value}\n`, stderr: '', exitCode: 0 });
  });

  it('a cwd with `$` in its name is entered as named', async () => {
    const r = await spawnElevated({ command: 'pwd', cwd: dollarDir });
    expect(r).toEqual({ stdout: `${dollarDir}\n`, stderr: '', exitCode: 0 });
  });

  it('bytes the caller writes after the return, over two turns, arrive right after the preamble', async () => {
    const r = await spawnElevated({ command: 'cat', writes: ['\nfirst $x\n', 'second\n'] });
    expect(r).toEqual({ stdout: '\nfirst $x\nsecond\n', stderr: '', exitCode: 0 });
  });

  // `setsid` is a Linux (util-linux) program.
  it.skipIf(Bun.which('setsid') === null)(
    'newProcessGroup: the shell running the command leads its own group, and still reads the caller bytes',
    async () => {
      const probe = `echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')"\ncat`;
      const grouped = await spawnElevated({ command: probe, newProcessGroup: true, writes: ['caller\n'] });
      const control = await spawnElevated({ command: probe, writes: ['caller\n'] });

      const [ids, ...rest] = grouped.stdout.split('\n');
      const [pid, pgid] = ids!.split(' ');
      expect(pid).toMatch(/^\d+$/);
      expect(pgid).toBe(pid);
      expect(rest.join('\n')).toBe('caller\n');
      // Control: without the option the same probe does not lead a group.
      const [controlPid, controlPgid] = control.stdout.split('\n')[0]!.split(' ');
      expect(controlPgid).toMatch(/^\d+$/);
      expect(controlPgid).not.toBe(controlPid);
    },
  );
});
