#!/usr/bin/env bun
/**
 * Real-host smoke for how `spawnAsUser`'s elevated branch delivers `env`, the
 * command and the caller's later stdin to the target user's shell, driven
 * through the two shipping callers of `spawnCallerCommand`:
 * `InteractiveProcessManager.runProcess` / `writeResponse` (`run_process`) and
 * the conditional-wakeup shape (spawn, then close stdin at once).
 *
 * Only a real switch to a different OS user goes through the elevated login
 * shell that re-parses its trailing arguments, so unit tests cannot observe it.
 *
 * Cases:
 *   - control:      `id -un` prints <target-user>, so the elevated branch ran
 *   - multi-line:   a command with newlines runs as written
 *   - variable:     a variable the command sets is readable by it
 *   - for-loop:     a multi-line `for` loop runs
 *   - env:<v>:      an env value containing `$` / quotes arrives byte for byte,
 *                   and a line written afterwards still reaches the command
 *   - interactive:  `writeResponse` bytes are the first bytes the command reads,
 *                   over two turns, NUL terminator included
 *   - closed-stdin: with stdin closed at once the command runs and reads EOF
 *   - large:        a command larger than a pipe buffer survives an immediate
 *                   stdin close
 *
 * Usage:
 *   bun scripts/smoke/check-spawn-as-user-delivery.ts <target-user>
 *
 * Requirements: elevation privilege for <target-user>, a real OS user other
 * than the invoking one. Free: no `claude` CLI, no provider key.
 *
 * Exit codes: 0 all assertions passed; 1 an assertion failed; 2 bad usage or
 * the smoke could not run.
 */

import './_env.js';
import * as os from 'node:os';
import { spawnCallerCommand, type CallerCommandContext } from '../../packages/server/src/services/caller-command-execution.js';
import { InteractiveProcessManager } from '../../packages/server/src/services/interactive-process-manager.js';
import { ENV_VALUES } from './check-run-as-user-delivery.js';

const CONTEXT: CallerCommandContext = {
  callerKind: 'terminal-agent',
  originSessionId: null,
  isDesignatedOrchestrator: false,
  sandboxConfig: null,
  bashRules: null,
};

const TIMEOUT_MS = 20_000;

/** One-shot or conversational run through the gateway `run_process` uses. */
async function runGateway(
  username: string,
  command: string,
  opts: { env?: Record<string, string>; input?: string } = {},
): Promise<string> {
  const { subprocess, stdin } = await spawnCallerCommand({ username, command, env: opts.env }, CONTEXT);
  const timer = setTimeout(() => subprocess.kill('SIGKILL'), TIMEOUT_MS);
  try {
    if (opts.input !== undefined) stdin.write(opts.input);
    await stdin.end();
    const [out, err, code] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);
    return code === 0 ? out : `[exit=${code} stderr=${JSON.stringify(err.trim())}] ${out}`;
  } finally {
    clearTimeout(timer);
  }
}

/** `runProcess`, then each response once its prompt appeared; returns all output. */
async function converse(username: string): Promise<string> {
  let output = '';
  let exit: number | undefined;
  const manager = new InteractiveProcessManager(
    (_proc, text) => {
      output += text;
    },
    (proc) => {
      exit = proc.exitCode;
    },
  );
  const waitFor = async (done: () => boolean): Promise<boolean> => {
    const deadline = Date.now() + TIMEOUT_MS;
    while (!done()) {
      if (Date.now() > deadline || (exit !== undefined && !done())) return false;
      await Bun.sleep(50);
    }
    return true;
  };
  // `dd bs=1 count=1` reads the NUL that follows each response, so a byte left
  // over or eaten by the delivery shows up as a different `nul=` value.
  const command = [
    'for turn in 1 2; do',
    '  echo "ask$turn"',
    '  IFS= read -r answer',
    '  nul=$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " ")',
    '  echo "got$turn:$answer nul=$nul"',
    'done',
  ].join('\n');
  try {
    const started = await manager.runProcess({
      sessionId: 'smoke-session',
      workerId: 'smoke-worker',
      command,
      requestUser: username,
      timeoutSeconds: 60,
      inlineWindowMs: 0,
      context: CONTEXT,
    });
    for (const turn of [1, 2]) {
      if (!(await waitFor(() => output.includes(`ask${turn}\n`)))) break;
      await manager.writeResponse(started.id, `reply ${turn} $HOME\n`);
    }
    await waitFor(() => exit !== undefined);
    return `${output}exit=${exit}`;
  } finally {
    manager.disposeAll();
  }
}

async function main(): Promise<void> {
  const targetUser = process.argv[2];
  if (!targetUser) {
    console.error('usage: bun scripts/smoke/check-spawn-as-user-delivery.ts <target-user>');
    process.exit(2);
  }
  if (os.userInfo().username === targetUser) {
    console.error(`cannot run: <target-user> '${targetUser}' is the invoking user, so nothing would be elevated`);
    process.exit(2);
  }
  // Read at call time by the elevation helpers.
  process.env.AUTH_MODE = 'multi-user';
  process.chdir('/');

  let failures = 0;
  const check = (name: string, actual: string, expected: string): void => {
    if (actual === expected) {
      console.log(`  OK    ${name}: ${JSON.stringify(actual.slice(0, 200))}`);
    } else {
      failures++;
      console.log(`  FAIL  ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual.slice(0, 600))}`);
    }
  };

  const control = await runGateway(targetUser, 'id -un');
  if (control.startsWith('[exit=')) {
    console.error(`COULD NOT RUN: elevation to '${targetUser}' failed: ${control}`);
    process.exit(2);
  }
  check('control-id', control, `${targetUser}\n`);

  check('multi-line', await runGateway(targetUser, 'echo one\necho two'), 'one\ntwo\n');
  check('variable', await runGateway(targetUser, 'x=set-inside; echo "$x"'), 'set-inside\n');
  check('for-loop', await runGateway(targetUser, 'for i in a b\ndo\n  echo "item:$i"\ndone'), 'item:a\nitem:b\n');
  for (const value of ENV_VALUES) {
    check(
      `env ${JSON.stringify(value)}`,
      await runGateway(targetUser, 'printenv PROBE; cat', { env: { PROBE: value }, input: 'from-caller' }),
      `${value}\nfrom-caller`,
    );
  }
  check(
    'interactive',
    await converse(targetUser),
    'ask1\ngot1:reply 1 $HOME nul=00\nask2\ngot2:reply 2 $HOME nul=00\nexit=0',
  );
  check('closed-stdin', await runGateway(targetUser, 'cat; echo eof'), 'eof\n');
  check('large', await runGateway(targetUser, `: '${'x'.repeat(100_000)}'; echo ran`), 'ran\n');

  console.log(failures === 0 ? 'PASSED: all spawnAsUser delivery cases' : `FAILED: ${failures} case(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`COULD NOT RUN: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(2);
  });
}
