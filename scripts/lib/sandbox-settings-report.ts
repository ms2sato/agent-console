/**
 * The logic of `scripts/check-sandbox-settings.ts`: which accounts to check,
 * what to print and which exit code to end with. Reads nothing itself.
 */
import * as path from 'node:path';
import type { SandboxSettingsFinding } from '../../packages/shared/src/utils/embedded-agent-sandbox-settings.js';
import { toSettingsTextLine } from '../../packages/shared/src/utils/sandbox-settings-text.js';

export const USAGE = 'usage: bun scripts/check-sandbox-settings.ts [--user <name>] [--project <path>]';

/** No `blocks` finding. */
export const EXIT_OK = 0;
/** At least one `blocks` finding. */
export const EXIT_BLOCKED = 1;
/** Bad usage, or the check could not run. */
export const EXIT_UNUSABLE = 2;

/** The lowest uid of an account a person logs in with. */
const FIRST_PERSON_UID = 1000;

export interface CheckArgs {
  user?: string;
  projectPath?: string;
}

/** `null` when the arguments are not understood. */
export function parseArgs(argv: readonly string[]): CheckArgs | null {
  const args: CheckArgs = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return null;
    if (argv[i] === '--user') args.user = value;
    else if (argv[i] === '--project') args.projectPath = path.resolve(value);
    else return null;
  }
  return args;
}

/** The accounts of `getent passwd` output that have a login shell and a uid of 1000 or more. */
export function loginAccounts(passwd: string): string[] {
  return passwd.split('\n').flatMap((line) => {
    const fields = line.split(':');
    if (fields.length < 7) return [];
    const [name, , uid, , , , shell] = fields;
    const noLogin = /\/(nologin|false)$/.test(shell);
    return Number(uid) >= FIRST_PERSON_UID && !noLogin ? [name] : [];
  });
}

function findingLines(finding: SandboxSettingsFinding): string[] {
  const text = toSettingsTextLine;
  const key = finding.key === undefined ? '' : ` ${text(finding.key)}${finding.index === undefined ? '' : `[${finding.index}]`}`;
  const position = finding.line === undefined ? '' : ` line ${finding.line}, column ${finding.column}`;
  return [
    `  [${finding.class}] ${text(finding.file)}${position}${key}`,
    ...(finding.entry === undefined ? [] : [`    entry: ${text(finding.entry)}`]),
    `    problem: ${text(finding.problem)}`,
    `    effect: ${text(finding.effect)}`,
    `    fix: ${text(finding.fix)}`,
  ];
}

export interface CheckDeps {
  listAccounts: () => Promise<string[]>;
  inspect: (target: { username: string; projectPath?: string }) => Promise<{
    findings: readonly SandboxSettingsFinding[];
    sandboxEnabledBySettings: boolean;
  }>;
  /** The mode `inspect` runs in, from `AGENT_CONSOLE_OS_SANDBOX`. */
  osSandbox: 'on' | 'off';
  print: (line: string) => void;
}

/** Prints the findings of one or every account; returns the exit code. Writes nothing else. */
export async function runCheck(args: CheckArgs, deps: CheckDeps): Promise<number> {
  deps.print(`OS sandbox mode: ${deps.osSandbox} (AGENT_CONSOLE_OS_SANDBOX)`);
  const accounts = args.user === undefined ? await deps.listAccounts() : [args.user];
  if (accounts.length === 0) {
    deps.print('No account to check.');
    return EXIT_UNUSABLE;
  }

  let blocked = false;
  const wouldEnable: string[] = [];
  for (const username of accounts) {
    const { findings, sandboxEnabledBySettings } = await deps.inspect({ username, projectPath: args.projectPath });
    if (sandboxEnabledBySettings) wouldEnable.push(toSettingsTextLine(username));
    blocked ||= findings.some((finding) => finding.class === 'blocks');
    deps.print(`${toSettingsTextLine(username)}: ${findings.length === 0 ? 'no findings' : `${findings.length} finding(s)`}`);
    for (const line of findings.flatMap(findingLines)) deps.print(line);
  }
  if (deps.osSandbox === 'off') {
    deps.print('=== THE OS SANDBOX IS OFF (AGENT_CONSOLE_OS_SANDBOX=off) ===');
    const names = wouldEnable.length === 0 ? '' : `: ${wouldEnable.join(', ')}`;
    deps.print(`Inspected users whose settings would have enabled it: ${wouldEnable.length}${names}`);
  }
  return blocked ? EXIT_BLOCKED : EXIT_OK;
}
