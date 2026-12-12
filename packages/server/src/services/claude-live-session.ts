/**
 * The CLI's own record of the process running in a worker's PTY:
 * `<claude home>/sessions/<pid>.json`, whose `sessionId` follows `/clear` and
 * `/resume`. The file is deleted when the process exits, so it has to be read
 * before the session is paused.
 *
 * The file is not a documented interface, so it is read as external input: a
 * record that cannot be read, or has another shape, is ignored and the caller
 * falls back to the transcripts. It is read as the previous owner, and counts
 * only when its process is alive, is inside the worker's PTY process tree,
 * started when the record says it did, and works in the worker's directory.
 * A process below one that has a record of its own, accepted or not, is a
 * `claude` that CLI started, never the worker's. Needs `/proc`; without it no
 * record is accepted.
 */

import { runAsUser } from './privilege-elevation.js';
import { shellEscape } from './elevation-args.js';
import { CLAUDE_HOME_ASSIGNMENT, SCRIPT_END_MARKER, runMarkedScript } from './claude-conversation-tip.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('claude-live-session');

export type LiveConversation =
  | { kind: 'live'; sessionId: string }
  /** No record to go by: resolve from the transcripts. */
  | { kind: 'none' }
  /** A record that says the conversation cannot be told right now: do not fall back. */
  | { kind: 'refused'; reason: string };

export interface ReadLiveConversationInput {
  /** OS user the worker runs as. */
  username: string;
  /** Root process of the worker's PTY; the CLI is it or a descendant. */
  ptyPid: number;
  /** The worker's working directory. */
  cwd: string;
  timeoutMs: number;
  runAsUserImpl?: typeof runAsUser;
}

/** `AC_PROC:<pid>:<start time>:<pids from it up to the PTY root>` then the record itself. */
function script(ptyPid: number, cwd: string): string {
  return [
    CLAUDE_HOME_ASSIGNMENT,
    'for f in "$H"/sessions/*.json; do',
    // An unreadable file still says that its process is a CLI.
    '  [ -f "$f" ] || continue',
    '  pid=${f##*/}; pid=${pid%.json}',
    '  case "$pid" in \'\'|*[!0-9]*) continue ;; esac',
    '  [ -r "/proc/$pid/stat" ] || continue',
    '  p=$pid; inside=0; depth=0; chain=',
    '  while [ -n "$p" ] && [ "$p" -gt 1 ] && [ "$depth" -lt 64 ]; do',
    `    if [ "$p" -eq ${ptyPid} ]; then inside=1; break; fi`,
    '    chain="$chain$p,"',
    // Fields after the command name: state, ppid, ... and the start time as the 20th (field 22 of the line).
    `    p=$(sed 's/^.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f2)`,
    '    depth=$((depth + 1))',
    '  done',
    '  [ "$inside" -eq 1 ] || continue',
    `  start=$(sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f20)`,
    `  printf 'AC_PROC:%s:%s:%s\\n' "$pid" "$start" "$chain"`,
    `  printf 'AC_RECORD:%s\\n' "$([ -r "$f" ] && tr -d '\\n' < "$f")"`,
    'done',
    `printf 'AC_CWD:%s\\n' "$(cd ${shellEscape(cwd)} 2>/dev/null && pwd -P)"`,
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

interface AcceptedRecord {
  pid: number;
  /** This process and its parents up to (not including) the PTY root. */
  chain: number[];
  sessionId: string;
  dialogOpen: boolean;
}

function acceptRecord(
  text: string,
  proc: { pid: number; startTime: string; chain: number[] },
  cwds: Set<string>,
): AcceptedRecord | null {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof record !== 'object' || record === null) return null;
  const { pid, sessionId, cwd, procStart, kind, status, waitingFor } = record as Record<string, unknown>;
  if (pid !== proc.pid || kind !== 'interactive') return null;
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
  if (typeof cwd !== 'string' || !cwds.has(cwd)) return null;
  if ((typeof procStart !== 'string' && typeof procStart !== 'number') || String(procStart) !== proc.startTime) return null;
  // Any other status or reason, known or not, leaves the record valid.
  return { pid, chain: proc.chain, sessionId, dialogOpen: status === 'waiting' && waitingFor === 'dialog open' };
}

/** A file whose start time is another's was left by an earlier process with the same id. */
function isLeftOver(text: string, startTime: string): boolean {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof record !== 'object' || record === null) return false;
  const { procStart } = record as Record<string, unknown>;
  return (typeof procStart === 'string' || typeof procStart === 'number') && String(procStart) !== startTime;
}

export async function readLiveConversation(input: ReadLiveConversationInput): Promise<LiveConversation> {
  const { username, ptyPid, cwd, timeoutMs, runAsUserImpl } = input;
  if (!Number.isInteger(ptyPid) || ptyPid <= 1) return { kind: 'none' };
  const result = await runMarkedScript(username, script(ptyPid, cwd), timeoutMs, runAsUserImpl);
  if (!result.ok) {
    logger.warn({ username, reason: result.reason }, "Could not read the CLI's session records");
    return { kind: 'none' };
  }

  const physical = result.lines.find((line) => line.startsWith('AC_CWD:'))?.slice('AC_CWD:'.length);
  const cwds = new Set([cwd, ...(physical ? [physical] : [])]);
  const accepted: AcceptedRecord[] = [];
  /** Every process of the tree with a record of its own, whether or not it is accepted. */
  const owners = new Set<number>();
  let proc: { pid: number; startTime: string; chain: number[] } | null = null;
  for (const line of result.lines) {
    if (line.startsWith('AC_PROC:')) {
      const [pid, startTime, chain] = line.slice('AC_PROC:'.length).split(':');
      proc = { pid: Number(pid), startTime, chain: chain.split(',').filter(Boolean).map(Number) };
    } else if (line.startsWith('AC_RECORD:') && proc) {
      const text = line.slice('AC_RECORD:'.length);
      if (!isLeftOver(text, proc.startTime)) owners.add(proc.pid);
      const record = acceptRecord(text, proc, cwds);
      if (record) accepted.push(record);
      proc = null;
    }
  }

  // A `claude` the agent started itself sits below the worker's own CLI. A
  // chain stops short of the PTY root, which everything else is below.
  const outermost = accepted.filter(
    (record) =>
      record.pid === ptyPid ||
      (!owners.has(ptyPid) && !record.chain.some((pid) => pid !== record.pid && owners.has(pid))),
  );
  if (outermost.length === 0) return { kind: 'none' };
  if (outermost.length > 1) {
    return { kind: 'refused', reason: 'more than one Claude process is running in it' };
  }
  const [record] = outermost;
  if (record.dialogOpen) {
    return { kind: 'refused', reason: 'a dialog is open in its terminal; close the dialog and try again' };
  }
  return { kind: 'live', sessionId: record.sessionId };
}
