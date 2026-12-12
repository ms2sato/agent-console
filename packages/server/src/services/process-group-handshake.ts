/**
 * Tells the server the process group of a command it starts through the
 * elevation, which it cannot read from outside: the process it holds is the
 * elevation wrapper, and that process's end says nothing about what it
 * started. The command makes itself the leader of a new group and names the
 * group on a line of its stderr, marked for this one command.
 *
 * The line is found by the marker wherever it comes within the bounds, as a
 * login profile or the elevation tool may write to stderr first. It is written
 * before the command does anything else.
 *
 * A command whose line was not seen may still run. `findCopyProcesses` tells
 * whether it does, for a wrapper spawned as the leader of a session
 * (`spawnAsUser`'s `ownSession`).
 */

import { shellEscape } from './elevation-args.js';
import { runAsUser } from './privilege-elevation.js';

const PREFIX = 'ac-copy-pgid:';
/** No line longer than this is a group line; a longer one is skipped, not kept. */
const MAX_LINE_BYTES = 4096;
/** A group line that does not end within this much of stderr is not looked for. */
const MAX_SEARCHED_BYTES = 64 * 1024;
/** How much of the start of stderr is kept, for an error message. */
const MAX_SEEN = 200;
/** How much of the rest of stderr is kept, for an error message. */
const MAX_KEPT = 8192;
const NEWLINE = 10;

/** One per command, so that no other command's line, and no profile's output, passes for its own. */
export function newCopyMarker(): string {
  return `AC_COPY_${crypto.randomUUID().replace(/-/g, '')}`;
}

/**
 * `command` as the leader of its own process group, which everything it starts
 * belongs to. `-w` makes `setsid` wait for it also when it has to fork, which
 * it does when the shell that runs it already leads a group. The line starts
 * with a newline, so that it stands alone also after unterminated output.
 */
export function inOwnProcessGroup(command: string, marker: string): string {
  return `exec setsid -w sh -c ${shellEscape(`printf '\\n${PREFIX}${marker}:%s\\n' "$$" >&2\n${command}`)}`;
}

export interface ProcessGroupLine {
  /** Null when this command's line did not arrive within the bounds. */
  pgid: number | null;
  /** How stderr began, shortened, for an error message. */
  seen: string;
  /**
   * What follows the line, shortened. Reading stderr goes on whether or not
   * anyone awaits it, so that the command never blocks on a full pipe.
   */
  rest: Promise<string>;
}

export async function readProcessGroupLine(
  stderr: ReadableStream<Uint8Array>,
  marker: string,
  timeoutMs: number,
): Promise<ProcessGroupLine> {
  const reader = stderr.getReader();
  const pattern = new RegExp(`^${PREFIX}${marker}:([1-9]\\d*)$`);
  let seen = '';
  /** The unfinished line, unless it is already too long to be the one. */
  let line = '';
  let skipping = false;
  let searched = 0;
  let found: { pgid: number | null; after: Uint8Array } | undefined;

  const search = (bytes: Uint8Array): void => {
    for (let start = 0; start < bytes.length && !found; ) {
      const newline = bytes.indexOf(NEWLINE, start);
      const end = newline === -1 ? bytes.length : newline;
      if (!skipping) {
        // One character per byte, so that lengths are counted in bytes.
        line += Buffer.from(bytes.subarray(start, end)).toString('latin1');
        if (line.length > MAX_LINE_BYTES) {
          skipping = true;
          line = '';
        }
      }
      if (newline === -1 || searched + newline + 1 > MAX_SEARCHED_BYTES) break;
      const match = skipping ? null : pattern.exec(line);
      // Group 1 is never signalled: `kill -- -1` means every process of the user.
      if (match) found = { pgid: Number(match[1]) > 1 ? Number(match[1]) : null, after: bytes.subarray(newline + 1) };
      line = '';
      skipping = false;
      start = newline + 1;
    }
    searched += bytes.length;
  };

  let pending = reader.read();
  let consumed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    while (!found && searched < MAX_SEARCHED_BYTES) {
      const read = await Promise.race([pending, deadline]);
      if (read === 'timeout') break;
      consumed = true;
      if (read.done) break;
      if (seen.length < MAX_SEEN) seen = (seen + new TextDecoder().decode(read.value)).slice(0, MAX_SEEN);
      search(read.value);
      if (found || searched >= MAX_SEARCHED_BYTES) break;
      pending = reader.read();
      consumed = false;
    }
  } finally {
    clearTimeout(timer);
  }

  const drain = async (): Promise<string> => {
    const decoder = new TextDecoder();
    let kept = found ? decoder.decode(found.after, { stream: true }) : '';
    let next = consumed ? reader.read() : pending;
    for (;;) {
      const { done, value } = await next;
      if (done) return kept;
      if (kept.length < MAX_KEPT) kept += decoder.decode(value, { stream: true });
      next = reader.read();
    }
  };
  // A stream that breaks has nothing more to say.
  return { pgid: found?.pgid ?? null, seen, rest: drain().catch(() => '') };
}

export type CopyProcessesLeft = { state: 'none' } | { state: 'found'; pids: number[] } | { state: 'unknown'; reason: string };

const PROCESS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/;

/**
 * The live processes that may belong to a command whose group is not known,
 * from one complete listing taken as `username`: those in one of `sessions`,
 * and those with `marker` in their command line. `sessions` starts with the
 * wrapper's, which holds all that has not called `setsid`; the session of a
 * process that has the marker and leads one is added to it, so that what such
 * a command started is still found once it is gone.
 *
 * Not seen: a process that a login profile put in a session of its own, which
 * is no part of the command; and what a command started in a session of its
 * own, if its leader ended before the first listing.
 */
export async function findCopyProcesses(
  search: { marker: string; sessions: Set<number>; username: string | null | undefined },
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser },
): Promise<CopyProcessesLeft> {
  const impl = opts.runAsUserImpl ?? runAsUser;
  // A frame of this listing's own, so that nothing printed before it passes for it.
  const token = crypto.randomUUID().replace(/-/g, '');
  const listBegin = `AC_PS_BEGIN_${token}`;
  const listEnd = `AC_PS_END_${token}`;
  const result = await impl({
    username: search.username ?? null,
    command: `printf '\\n${listBegin}\\n'; ps -ww -A -o pid=,sid=,stat=,args= && printf '${listEnd}\\n'`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
  if (result.timedOut) return { state: 'unknown', reason: 'listing the processes timed out' };
  const lines = result.stdout.split('\n');
  const begin = lines.indexOf(listBegin);
  const end = lines.indexOf(listEnd, begin + 1);
  const complete =
    result.exitCode === 0 && begin !== -1 && end !== -1 && lines.lastIndexOf(listBegin) === begin && lines.lastIndexOf(listEnd) === end;
  const rows =
    !complete
      ? []
      : lines.slice(begin + 1, end).flatMap((row) => {
          const match = PROCESS_ROW.exec(row);
          if (!match) return [];
          const [, pid, sid, stat, args] = match;
          return [{ pid: Number(pid), sid: Number(sid), zombie: stat!.startsWith('Z'), marked: args!.includes(search.marker) }];
        });
  // A listing names at least the process that made it.
  if (rows.length === 0) {
    return {
      state: 'unknown',
      reason: `the processes could not be listed (exit code ${result.exitCode}: ${result.stderr.trim().slice(0, 200)})`,
    };
  }
  for (const row of rows) {
    if (row.marked && row.pid === row.sid) search.sessions.add(row.sid);
  }
  const pids = rows.filter((row) => !row.zombie && (row.marked || search.sessions.has(row.sid))).map((row) => row.pid);
  return pids.length === 0 ? { state: 'none' } : { state: 'found', pids };
}
