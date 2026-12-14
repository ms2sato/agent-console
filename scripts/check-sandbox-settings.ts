/**
 * Operator check of the Claude Code settings files that embedded agents and
 * server-run commands apply. Prints every finding, writes no TODO item.
 *
 *   bun scripts/check-sandbox-settings.ts [--user <name>] [--project <path>]
 *
 * Without `--user`, every account with a login shell and a uid of 1000 or
 * more. Exit 0 with no `blocks` finding, 1 with one, 2 when it cannot run.
 * Reading another user's files needs the server's service user.
 */
// Must stay the first import: see the module's comment.
import './lib/check-sandbox-settings-env.js';
import { inspectEmbeddedAgentSandboxConfig } from '../packages/server/src/services/embedded-agent-sandbox-config.js';
import { serverConfig } from '../packages/server/src/lib/server-config.js';
import { EXIT_UNUSABLE, USAGE, loginAccounts, parseArgs, runCheck } from './lib/sandbox-settings-report.js';

async function listAccounts(): Promise<string[]> {
  const proc = Bun.spawn(['getent', 'passwd'], { stdout: 'pipe', stderr: 'inherit' });
  const passwd = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error('getent passwd failed; name one account with --user');
  return loginAccounts(passwd);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args === null) {
    console.error(USAGE);
    return EXIT_UNUSABLE;
  }
  return runCheck(args, {
    listAccounts,
    inspect: inspectEmbeddedAgentSandboxConfig,
    osSandbox: serverConfig.AGENT_CONSOLE_OS_SANDBOX,
    print: (line) => console.log(line),
  });
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(EXIT_UNUSABLE);
  }
}
