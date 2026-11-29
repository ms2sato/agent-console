#!/usr/bin/env bun
/**
 * Real-host smoke for how `runAsUser`'s elevated branch delivers `env`, `cwd`,
 * the command and the caller's stdin to the target user's shell.
 *
 * The elevated login shell joins its trailing arguments and re-parses them, so
 * anything carried there has `$name` expanded before the inner shell sees it,
 * even inside single quotes. Only a real switch to a different OS user goes
 * through that login shell (`shouldElevateForUser` bypasses elevation when the
 * target is the server-process user), so unit tests cannot observe it.
 *
 * Cases:
 *   - control:      `id -un` prints <target-user>, so the elevated branch ran
 *   - rejoin-rule:  canary for the rule the boot line relies on: the
 *                   elevation tool leaves only alphanumerics, `_`, `-` and `$`
 *                   unescaped (punctuation arrives intact, `$HOME` expands)
 *   - env:<v>:      an env value containing `$` / quotes arrives byte for byte,
 *                   without and with caller stdin
 *   - cwd:          a directory whose name contains `$` is entered as named,
 *                   without and with caller stdin
 *   - script:       a multi-line command that sets and reads a variable runs
 *   - template:     caller stdin is written to a `$id.tsx` path under that name
 *   - binary:       1 MiB of caller stdin arrives with the same sha256
 *   - interactive:  a long-lived child behind `buildStdinPreambleDelivery`
 *                   answers each line before the next one is written
 *
 * Usage:
 *   bun scripts/smoke/check-run-as-user-delivery.ts <target-user>
 *
 * Requirements: elevation privilege for <target-user>, a real OS user other
 * than the invoking one. Free: no `claude` CLI, no provider key.
 *
 * Exit codes: 0 all assertions passed; 1 an assertion failed; 2 bad usage or
 * the smoke could not run.
 */

import './_env.js';
import * as os from 'node:os';
import {
  buildStdinPreambleDelivery,
  runAsUser,
  shellEscape,
} from '../../packages/server/src/services/privilege-elevation.js';

export const ENV_VALUES: readonly string[] = [
  'a$HOME-b',
  'feat/a$b',
  "it's $USER",
  '$(id -un)',
  '${HOME}',
];

const TIMEOUT_MS = 30_000;

/**
 * Feed a long-lived elevated child through `buildStdinPreambleDelivery` one line
 * at a time, waiting for each reply before writing the next. The first line is
 * written together with the preamble, so an over-reading boot line would eat it.
 */
async function converse(targetUser: string, lines: number): Promise<string> {
  const { shellArgs, preamble } = buildStdinPreambleDelivery(
    'while IFS= read -r line; do echo "got:$line"; done; echo eof',
    '/',
    undefined,
  );
  const proc = Bun.spawn(['sudo', '-u', targetUser, '-i', ...shellArgs], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: '/',
    timeout: TIMEOUT_MS,
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  const waitFor = async (needle: string): Promise<boolean> => {
    while (!seen.includes(needle)) {
      const next = await Promise.race([reader.read(), Bun.sleep(5_000).then(() => null)]);
      if (next === null || next.done) return false;
      seen += decoder.decode(next.value);
    }
    return true;
  };

  let replies = 0;
  proc.stdin.write(Buffer.concat([preamble, Buffer.from('line1\n')]));
  await proc.stdin.flush();
  for (let i = 1; i <= lines; i++) {
    if (i > 1) {
      proc.stdin.write(`line${i}\n`);
      await proc.stdin.flush();
    }
    if (!(await waitFor(`got:line${i}\n`))) break;
    replies++;
  }
  await proc.stdin.end();
  const eof = await waitFor('eof\n');
  if (!eof) proc.kill();
  return `replies=${replies}/${lines} eof=${eof} exit=${await proc.exited}`;
}

async function main(): Promise<void> {
  const targetUser = process.argv[2];
  if (!targetUser) {
    console.error('usage: bun scripts/smoke/check-run-as-user-delivery.ts <target-user>');
    process.exit(2);
  }
  const invokingUser = Bun.spawnSync(['id', '-un']).stdout.toString().trim() || os.userInfo().username;
  if (invokingUser === targetUser) {
    console.error(`cannot run: <target-user> '${targetUser}' is the invoking user, so nothing would be elevated`);
    process.exit(2);
  }
  // Read at call time by the elevation helpers.
  process.env.AUTH_MODE = 'multi-user';

  let failures = 0;
  const check = (name: string, actual: string, expected: string, detail: string): void => {
    if (actual === expected) {
      console.log(`  OK    ${name}: ${JSON.stringify(actual.slice(0, 200))}`);
    } else {
      failures++;
      console.log(`  FAIL  ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)} (${detail})`);
    }
  };
  const run = (
    command: string,
    extra: { cwd?: string; env?: Record<string, string>; stdin?: string | Uint8Array } = {},
  ) => runAsUser({ username: targetUser, command, timeoutMs: TIMEOUT_MS, ...extra });
  const describe = (r: Awaited<ReturnType<typeof run>>): string =>
    `exit=${r.exitCode} stderr=${JSON.stringify(r.stderr.trim())}`;

  // The stdout of a run that succeeded. A run that failed or timed out can have
  // printed the right bytes, so its status is put in front of them.
  const out = (r: Awaited<ReturnType<typeof run>>): string =>
    r.exitCode === 0 && !r.timedOut ? r.stdout : `[exit=${r.exitCode} timedOut=${r.timedOut}] ${r.stdout}`;

  const control = await run('id -un');
  if (control.exitCode !== 0) {
    console.error(`COULD NOT RUN: elevation to '${targetUser}' failed: ${describe(control)}`);
    process.exit(2);
  }
  check('control-id', control.stdout.trim(), targetUser, describe(control));

  // Not through `runAsUser`: this is the rule itself, not a use of it.
  const punctuation = '!"#%&\'()*+,./:;<=>?@[\\]^`{|}~ x';
  const canary = Bun.spawnSync(
    ['sudo', '-u', targetUser, '-i', 'printf', '%s\\n', punctuation, '${HOME}', '$HOME'],
    { cwd: '/' },
  );
  const targetHome = (await run('printf %s "$HOME"')).stdout;
  check(
    'rejoin-rule',
    canary.stdout.toString(),
    `${punctuation}\n\${HOME}\n${targetHome}\n`,
    `exit=${canary.exitCode} stderr=${JSON.stringify(canary.stderr.toString().trim())}`,
  );

  // Fixtures are made and removed by scripts on stdin with every path quoted.
  const root = `/tmp/ac-delivery-smoke-${crypto.randomUUID()}`;
  const dir = `${root}/a$HOME-b $(id -un) \${HOME} it's`;
  const made = await run('sh -s', { stdin: `mkdir -p -- ${shellEscape(dir)}\n` });
  if (made.exitCode !== 0) {
    console.error(`COULD NOT RUN: fixture directory not created: ${describe(made)}`);
    process.exit(2);
  }
  try {
    // `cat` shows what is left on stdin: nothing without caller stdin, exactly
    // the caller's bytes with it.
    for (const stdin of [undefined, 'from-caller']) {
      const form = stdin === undefined ? 'no-stdin' : 'stdin';
      const tail = stdin ?? '';
      for (const value of ENV_VALUES) {
        const r = await run('printenv PROBE; cat', { env: { PROBE: value }, stdin });
        check(`${form} env ${JSON.stringify(value)}`, out(r), `${value}\n${tail}`, describe(r));
      }
      const r = await run('pwd; cat', { cwd: dir, stdin });
      check(`${form} cwd`, out(r), `${dir}\n${tail}`, `${describe(r)} cwdFailed=${r.cwdFailed}`);
      const s = await run('x=set-inside\necho "$x"; cat', { stdin });
      check(`${form} script`, out(s), `set-inside\n${tail}`, describe(s));
    }

    const template = `${dir}/$id.tsx`;
    const body = 'const a = `${b} $c`;\n';
    const wrote = await run(`cat > ${shellEscape(template)}`, { stdin: body });
    const listed = await run(`ls -A -- ${shellEscape(dir)}; cat -- ${shellEscape(template)}`);
    check('template', `${out(wrote)}${out(listed)}`, `$id.tsx\n${body}`, `write ${describe(wrote)}; read ${describe(listed)}`);

    const payload = new Uint8Array(1 << 20);
    for (let i = 0; i < payload.length; i += 65536) crypto.getRandomValues(payload.subarray(i, i + 65536));
    const sum = await run('sha256sum', { env: { PROBE: 'a$HOME-b' }, stdin: payload });
    check(
      'binary',
      out(sum).split(' ')[0] ?? '',
      new Bun.CryptoHasher('sha256').update(payload).digest('hex'),
      describe(sum),
    );

    check('interactive', await converse(targetUser, 10), 'replies=10/10 eof=true exit=0', 'long-lived stdin');
  } finally {
    await run('sh -s', { stdin: `find ${shellEscape(root)} -depth -delete\n` });
  }

  console.log(failures === 0 ? 'PASSED: all runAsUser delivery cases' : `FAILED: ${failures} case(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`COULD NOT RUN: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
