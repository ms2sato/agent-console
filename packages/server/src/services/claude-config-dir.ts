/**
 * Where an OS account's Claude Code keeps its files: the `CLAUDE_CONFIG_DIR`
 * that a session's worker would get under that account, else `<home>/.claude`.
 *
 * Which of a login profile, a shell's startup file and the repository's
 * environment variables wins depends on the order in which the worker's spawn
 * applies them, so none of it is restated here: a terminal agent's value is
 * read from a PTY spawned the way that agent's is, and an embedded agent's from
 * the login environment its subprocess is spawned with (which gets no
 * repository variables).
 */

import { runAsUser } from './privilege-elevation.js';
import { agentWorkerEnvVars } from '../lib/template.js';
import { shellEscape } from './elevation-args.js';
import type { PtyInstance } from '../lib/pty-provider.js';
import type { PtySpawnRequest } from './user-mode.js';

export type ConfigDirResult = { ok: true; dir: string } | { ok: false; reason: string };

/** The value goes out encoded, so that no character of it can end or imitate the marker line. */
function printScript(marker: string): string {
  return `printf '%s%s:%s:END\\n' ${marker} _DIR "$(printf %s "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}" | base64 | tr -d '\\n')"`;
}

function parseConfigDir(output: string, marker: string): string | null {
  const match = new RegExp(`${marker}_DIR:([A-Za-z0-9+/=]*):END`).exec(output);
  return match ? Buffer.from(match[1]!, 'base64').toString('utf-8') : null;
}

/** What a probe's PTY is spawned as in place of a worker id: it is no worker. */
const PROBE_WORKER_ID = 'config-dir-probe';

/** Tells a probe from a worker for whatever watches `UserMode.spawnPty`. */
export function isConfigDirProbe(request: PtySpawnRequest): boolean {
  return request.type === 'agent' && request.agentConsoleContext.workerId === PROBE_WORKER_ID;
}

const newMarker = () => `AC_CONFIG_${crypto.randomUUID().replace(/-/g, '')}`;

/** How long a probe's shell gets to leave after each request to before the next, stronger one. */
const LEAVE_GRACE_MS = 2_000;

export interface AgentWorkerConfigDirInput {
  /** The spawn a terminal agent worker's PTY goes through. */
  spawnPty: (request: PtySpawnRequest) => PtyInstance;
  sessionId: string;
  username: string;
  /** The session's worktree. */
  cwd: string;
  repositoryEnvVars: Record<string, string>;
  /** What expanding the agent's command yields, which the worker gets too. */
  templateEnv: Record<string, string>;
  timeoutMs: number;
}

export function readAgentWorkerConfigDir(input: AgentWorkerConfigDirInput): Promise<ConfigDirResult> {
  const marker = newMarker();
  const sentinel = `${marker}_READY`;
  let pty: PtyInstance;
  try {
    pty = input.spawnPty({
      type: 'agent',
      username: input.username,
      cwd: input.cwd,
      additionalEnvVars: agentWorkerEnvVars(input.repositoryEnvVars, input.templateEnv),
      agentConsoleContext: { baseUrl: '', sessionId: input.sessionId, workerId: PROBE_WORKER_ID },
      sentinel,
      // Typed below, once the shell is up, as the worker's command is.
      command: '',
      cols: 500,
      rows: 30,
    });
  } catch (err) {
    return Promise.resolve({ ok: false, reason: err instanceof Error ? err.message : String(err) });
  }

  return new Promise<ConfigDirResult>((resolve) => {
    let output = '';
    let typed = false;
    let result: ConfigDirResult | null = null;
    let exited = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;

    /** Ends the shell; the answer is handed over once it has gone, so that it outlives no probe. */
    const leave = (answer: ConfigDirResult) => {
      const kill = () => {
        pty.kill('SIGKILL');
        resolve(answer);
      };
      // An interactive shell ignores SIGTERM.
      const hangUp = () => {
        pty.kill('SIGHUP');
        escalation = setTimeout(kill, LEAVE_GRACE_MS);
      };
      if (!typed) return hangUp();
      pty.write(' exit\r');
      escalation = setTimeout(hangUp, LEAVE_GRACE_MS);
    };
    const finish = (value: ConfigDirResult) => {
      if (result !== null) return;
      result = value;
      clearTimeout(deadline);
      if (exited) resolve(value);
      else leave(value);
    };
    const deadline = setTimeout(() => finish({ ok: false, reason: 'timed out' }), input.timeoutMs);

    pty.onExit(({ exitCode }) => {
      exited = true;
      clearTimeout(escalation);
      if (result !== null) resolve(result);
      else finish({ ok: false, reason: `the shell ended with exit code ${exitCode}` });
    });
    pty.onData((data) => {
      if (result !== null) return;
      output = (output + data).slice(-16_384);
      if (!typed) {
        if (!output.includes(sentinel)) return;
        typed = true;
        // The leading space keeps it out of a shell history that skips such lines.
        pty.write(` sh -c ${shellEscape(printScript(marker))}\r`);
        return;
      }
      const dir = parseConfigDir(output, marker);
      if (dir !== null) finish({ ok: true, dir });
    });
  });
}

export async function readEmbeddedConfigDir(input: {
  username: string;
  cwd: string;
  timeoutMs: number;
  runAsUserImpl?: typeof runAsUser;
}): Promise<ConfigDirResult> {
  const marker = newMarker();
  const run = input.runAsUserImpl ?? runAsUser;
  const result = await run({
    username: input.username,
    command: printScript(marker),
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
  });
  if (result.timedOut) return { ok: false, reason: 'timed out' };
  const dir = result.exitCode === 0 ? parseConfigDir(result.stdout, marker) : null;
  return dir === null ? { ok: false, reason: `exit code ${result.exitCode}` } : { ok: true, dir };
}
