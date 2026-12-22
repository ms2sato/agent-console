/**
 * Two OS accounts' Claude homes as real directories, for the conversation
 * carry-over tests. The elevation is stood in for by running the REAL helper
 * without a user switch, with `CLAUDE_CONFIG_DIR` pointing at that account's
 * home: the production scripts, `tar` and the files are all real.
 *
 * Bun-native IO and `$` only: `node:fs` may be memfs in the same test process.
 */

import { $ } from 'bun';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runAsUser, spawnAsUser } from '../../services/privilege-elevation.js';

export const PROJECT_DIR = '-wt-feature';
export const CLI_VERSION = '2.1.346';
/**
 * The working directory the fixture transcripts are filed under. It does not
 * exist on this host, so the resolution of its physical path is answered with
 * itself.
 */
export const FIXTURE_CWD = '/wt/feature';
const RESOLVE_FIXTURE_CWD = `physical=$(cd -- '${FIXTURE_CWD}' && pwd -P) || exit 3`;

export interface ClaudeHomes {
  root: string;
  homeOf: (username: string) => string;
  runAsUserImpl: typeof runAsUser;
  spawnAsUserImpl: typeof spawnAsUser;
  write: (username: string, relative: string, content: string, mode?: string) => Promise<void>;
  read: (username: string, relative: string) => Promise<string>;
  /** Every file under the account's home, sorted, relative to it. */
  files: (username: string) => Promise<string[]>;
  mode: (username: string, relative: string) => Promise<string>;
  cleanup: () => Promise<void>;
}

export function createClaudeHomes(): ClaudeHomes {
  // `-ef` is in every script through this path, as a random UUID would put it
  // there now and then: a test that picks a script by that bare text then fails
  // on every run instead of on some.
  const root = path.join(os.tmpdir(), `agent-console-claude-homes-ef-${randomUUID()}`);
  const homeOf = (username: string) => path.join(root, username, '.claude');
  const envFor = (username: string | null | undefined) => ({ CLAUDE_CONFIG_DIR: homeOf(username ?? '') });
  return {
    root,
    homeOf,
    runAsUserImpl: (opts) =>
      runAsUser({
        ...opts,
        command: opts.command.replace(RESOLVE_FIXTURE_CWD, `physical='${FIXTURE_CWD}'`),
        username: null,
        env: { ...opts.env, ...envFor(opts.username) },
      }),
    spawnAsUserImpl: (opts) => spawnAsUser({ ...opts, username: null, env: { ...opts.env, ...envFor(opts.username) } }),
    async write(username, relative, content, mode = '600') {
      const file = path.join(homeOf(username), relative);
      // A real `mkdir` under umask 077, as the CLI creates its directories (Bun's shell builtin has no modes).
      await $`sh -c 'umask 077 && mkdir -p -- "$1"' sh ${path.dirname(file)}`.quiet();
      await Bun.write(file, content);
      await $`chmod ${mode} ${file}`.quiet();
    },
    read: (username, relative) => Bun.file(path.join(homeOf(username), relative)).text(),
    async files(username) {
      const out = await $`if [ -d ${homeOf(username)} ]; then cd ${homeOf(username)} && find . -type f; fi`.text();
      return out
        .split('\n')
        .filter(Boolean)
        .map((line) => line.slice(2))
        .sort();
    },
    async mode(username, relative) {
      // Not `stat -c`, which only GNU coreutils has.
      return ((await Bun.file(path.join(homeOf(username), relative)).stat()).mode & 0o7777).toString(8);
    },
    async cleanup() {
      await $`chmod -R u+rwX ${root}`.quiet().nothrow();
      await $`rm -rf ${root}`.quiet();
    },
  };
}

export function transcriptLine(sessionId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    parentUuid: null,
    type: 'user',
    message: { role: 'user', content: `hello from ${sessionId}` },
    uuid: randomUUID(),
    timestamp: '2026-12-01T00:00:00.000Z',
    cwd: '/wt/feature',
    sessionId,
    version: CLI_VERSION,
    ...overrides,
  });
}

export function derivedFromLine(sessionId: string, originId: string, via: string): string {
  return JSON.stringify({
    type: 'derived-from',
    v: 1,
    sessionId,
    sessions: [{ type: 'claude_code_session', id: originId, via, started: sessionId }],
  });
}

export function transcriptPathOf(sessionId: string): string {
  return `projects/${PROJECT_DIR}/${sessionId}.jsonl`;
}
