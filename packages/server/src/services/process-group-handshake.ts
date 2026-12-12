/**
 * Tells the server the process group of a command it starts through the
 * elevation, which it cannot read from outside: the process it holds is the
 * elevation wrapper, and that process's end says nothing about what it
 * started. The command makes itself the leader of a new group and names the
 * group on the first line of its stderr.
 *
 * The line has to be the first: anything written to stderr before the command
 * starts (a login profile, the elevation tool's own warnings) means the group
 * is not known.
 */

import { shellEscape } from './elevation-args.js';

const PREFIX = 'ac-pgid:';
const GROUP_LINE = new RegExp(`^${PREFIX}([1-9]\\d*)$`);
/** No line longer than this is a group line. */
const MAX_LINE = 4096;
/** How much of the rest of stderr is kept, for an error message. */
const MAX_KEPT = 8192;

/**
 * `command` as the leader of its own process group, which everything it starts
 * belongs to. `-w` makes `setsid` wait for it also when it has to fork, which
 * it does when the shell that runs it already leads a group.
 */
export function inOwnProcessGroup(command: string): string {
  return `exec setsid -w sh -c ${shellEscape(`printf '${PREFIX}%s\\n' "$$" >&2\n${command}`)}`;
}

export interface ProcessGroupLine {
  /** Null when the first line did not arrive in time or is not a group line. */
  pgid: number | null;
  /** What was read as the first line, shortened, for an error message. */
  line: string;
  /**
   * The rest of stderr, shortened. Reading it goes on whether or not anyone
   * awaits it, so that the command never blocks on a full pipe.
   */
  rest: Promise<string>;
}

export async function readProcessGroupLine(
  stderr: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<ProcessGroupLine> {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let pending = reader.read();
  let consumed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    for (;;) {
      const read = await Promise.race([pending, deadline]);
      if (read === 'timeout') break;
      consumed = true;
      if (read.done) break;
      text += decoder.decode(read.value, { stream: true });
      if (text.includes('\n') || text.length > MAX_LINE) break;
      pending = reader.read();
      consumed = false;
    }
  } finally {
    clearTimeout(timer);
  }

  const end = text.indexOf('\n');
  const line = end === -1 ? text : text.slice(0, end);
  const match = end === -1 ? null : GROUP_LINE.exec(line);
  // Group 1 is never signalled: `kill -- -1` means every process of the user.
  const pgid = match && Number(match[1]) > 1 ? Number(match[1]) : null;

  const drain = async (): Promise<string> => {
    let kept = end === -1 ? '' : text.slice(end + 1);
    let next = consumed ? reader.read() : pending;
    for (;;) {
      const { done, value } = await next;
      if (done) return kept;
      if (kept.length < MAX_KEPT) kept += decoder.decode(value, { stream: true });
      next = reader.read();
    }
  };
  // A stream that breaks has nothing more to say.
  return { pgid, line: line.slice(0, 200), rest: drain().catch(() => '') };
}
