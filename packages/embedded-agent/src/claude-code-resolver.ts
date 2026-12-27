/**
 * Which Claude Code binary the claude-sdk engine runs: the one the executing
 * account already has installed
 * (docs/design/embedded-agent-sdk-engine.md §3.4). This module is the only
 * place that decides it.
 */

import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/**
 * The oldest Claude Code the engine accepts: the SDK's declared
 * `claudeCodeVersion`. A constant because a bundle has no `package.json` at run
 * time; a test compares it with the installed SDK's.
 */
export const DECLARED_CLAUDE_CODE_VERSION = '2.1.238';

const VERSION_TIMEOUT_MS = 5000;
const BINARY_NAME = 'claude';

/** Every text shown when the engine refuses to start. None carries a path or an account name. */
const REFUSAL_TEXT = {
  notInstalled: 'Claude Code is not installed for this account. Install it, then start the agent again.',
  tooOld: (found: string, needed: string) =>
    `The installed Claude Code (${found}) is older than this server supports (${needed} or newer). Update it, then start the agent again.`,
  unreadable:
    'The version of the installed Claude Code could not be read. Update or reinstall it, then start the agent again.',
};

/** A refusal to start whose message is shown to the user exactly as it is. */
export class ClaudeCodeRefusalError extends Error {}

export interface ClaudeCodeLookup {
  /** The executing account's home directory. Defaults to `os.homedir()`. */
  homeDir?: string;
  /** The `PATH` to search. Defaults to `process.env.PATH`. */
  pathEnv?: string;
}

export interface ResolvedClaudeCode {
  path: string;
  version: string;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * `<home>/.local/bin/claude`, else the first `claude` on an absolute `PATH`
 * entry, else null. Relative and empty entries are skipped: they would be
 * resolved against the working directory.
 */
export function findClaudeCode(lookup: ClaudeCodeLookup = {}): string | null {
  const { homeDir = homedir(), pathEnv = process.env.PATH ?? '' } = lookup;
  const directories = [join(homeDir, '.local', 'bin'), ...pathEnv.split(':')];
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, BINARY_NAME);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** The leading `major.minor.patch` of a `--version` output, or null. */
export function parseClaudeCodeVersion(output: string): string | null {
  return /^\d+\.\d+\.\d+/.exec(output.trimStart())?.[0] ?? null;
}

function isOlderVersion(found: string, needed: string): boolean {
  const foundParts = found.split('.').map(Number);
  const neededParts = needed.split('.').map(Number);
  for (const [index, neededPart] of neededParts.entries()) {
    if (foundParts[index] !== neededPart) return foundParts[index] < neededPart;
  }
  return false;
}

/** Runs `<path> --version` without a shell. Null on a failed start, a non-zero exit, a timeout or no version. */
function readClaudeCodeVersion(path: string, cwd: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const child = execFile(path, ['--version'], { cwd }, (error, stdout) => {
        clearTimeout(timer);
        resolve(error ? null : parseClaudeCodeVersion(stdout));
      });
      child.stdin?.end();
      // Own timer rather than `execFile`'s: a process the binary started can
      // hold the pipes open after the binary itself is killed.
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve(null);
      }, timeoutMs);
    } catch {
      resolve(null);
    }
  });
}

/**
 * The binary to hand the SDK, checked against the version floor.
 *
 * @throws ClaudeCodeRefusalError when none is installed, its version cannot be
 * read, or it is older than {@link DECLARED_CLAUDE_CODE_VERSION}.
 */
export async function resolveClaudeCode(
  options: ClaudeCodeLookup & {
    versionTimeoutMs?: number;
    /** Called once the version has been read, before it is checked against the floor. */
    onVersionRead?: (version: string) => void;
  } = {},
): Promise<ResolvedClaudeCode> {
  const { homeDir = homedir(), versionTimeoutMs = VERSION_TIMEOUT_MS } = options;
  const path = findClaudeCode({ ...options, homeDir });
  if (path === null) throw new ClaudeCodeRefusalError(REFUSAL_TEXT.notInstalled);
  const version = await readClaudeCodeVersion(path, homeDir, versionTimeoutMs);
  if (version === null) throw new ClaudeCodeRefusalError(REFUSAL_TEXT.unreadable);
  options.onVersionRead?.(version);
  if (isOlderVersion(version, DECLARED_CLAUDE_CODE_VERSION)) {
    throw new ClaudeCodeRefusalError(REFUSAL_TEXT.tooOld(version, DECLARED_CLAUDE_CODE_VERSION));
  }
  return { path, version };
}
