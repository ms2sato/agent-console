/**
 * Which Claude conversation does a stored session id lead to today?
 *
 * The CLI keeps each conversation as `<claude home>/projects/<key>/<id>.jsonl`
 * under the OS user's own home. A `/clear` moves the conversation to a NEW file
 * whose `derived-from` line names the old id with `via: "clear"`, while the old
 * file stays behind with only the turns before the clear. Anything that resumes
 * or copies a stored id therefore has to walk that chain to its tip first.
 *
 * Everything runs as the account that owns the files (only it can read them),
 * and only the matching lines travel back to the server: transcripts can be
 * large. Any outcome that is not cleanly established is `failed`; the raw
 * stored id is never used as a fallback, because that would silently drop
 * whatever was said after a `/clear`.
 */

import { runAsUser } from './privilege-elevation.js';
import { shellEscape } from './elevation-args.js';

/** The target user's Claude home, resolved inside that user's own shell. */
export const CLAUDE_HOME_ASSIGNMENT = 'H="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';

/** Last line of every successful script; without it the output was cut short. */
export const SCRIPT_END_MARKER = 'AC_END';

/** A conversation id is used in file names and patterns, so its alphabet is restricted. */
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Oldest CLI known to write a `derived-from` line on `/clear`. */
export const MIN_CLEAR_LINKING_VERSION = '2.1.332';

const RESOLVE_TIMEOUT_MS = 30_000;

export type ConversationTip =
  | { kind: 'found'; projectDirName: string; sessionId: string }
  /** Cleanly confirmed: the stored id has no transcript and no `/clear` successor. */
  | { kind: 'no-conversation' }
  | { kind: 'failed'; reason: string };

export interface ResolveConversationTipInput {
  storedSessionId: string;
  /** OS user who owns the transcripts. */
  username: string;
  /**
   * True when the conversation is written by the installed CLI, whose version
   * must be new enough to have linked every `/clear`.
   */
  requireClearLinkingVersion: boolean;
  /** Bound of each script run; one that exceeds it is a failed step. */
  timeoutMs?: number;
  runAsUserImpl?: typeof runAsUser;
}

export type ScriptResult = { ok: true; lines: string[] } | { ok: false; reason: string };

/** Run a script as `username`; success means exit 0 AND the end marker. */
export async function runMarkedScript(
  username: string,
  script: string,
  timeoutMs: number,
  runAsUserImpl: typeof runAsUser = runAsUser,
): Promise<ScriptResult> {
  const result = await runAsUserImpl({ username, command: script, cwd: '/', timeoutMs });
  if (result.timedOut) return { ok: false, reason: 'timed out' };
  const lines = result.stdout.split('\n');
  if (result.exitCode !== 0 || !lines.includes(SCRIPT_END_MARKER)) {
    const detail = result.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
    return { ok: false, reason: `exit code ${result.exitCode}${detail ? `: ${detail}` : ''}` };
  }
  return { ok: true, lines };
}

/** `AC_MATCH:<path>` for every `projects/<key>/<id>.jsonl`; a missing tree is zero matches. */
function locateScript(id: string): string {
  return [
    CLAUDE_HOME_ASSIGNMENT,
    'if [ -e "$H" ] && { [ ! -r "$H" ] || [ ! -x "$H" ]; }; then echo "cannot read $H" >&2; exit 3; fi',
    'if [ -e "$H/projects" ]; then',
    `  find -L "$H/projects" -mindepth 2 -maxdepth 2 -type f -name ${shellEscape(`${id}.jsonl`)} -exec printf 'AC_MATCH:%s\\n' {} \\; || exit 3`,
    'fi',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

/**
 * Every `derived-from` line of the transcripts in one project directory, or (for
 * `projectDirName === null`) in all of them. Each output line is `<path>:<line>`.
 */
function derivedFromScript(projectDirName: string | null): string {
  const root = projectDirName === null ? '"$H/projects"' : `"$H/projects/"${shellEscape(projectDirName)}`;
  const depth = projectDirName === null ? '-mindepth 2 -maxdepth 2' : '-mindepth 1 -maxdepth 1';
  return [
    CLAUDE_HOME_ASSIGNMENT,
    `if [ -e ${root} ]; then`,
    `  cd ${root} || exit 3`,
    // grep's 1 means "no match"; only 2 and above is an error.
    `  find -L . ${depth} -type f -name '*.jsonl' -exec sh -c 'grep -H -F "\\"type\\":\\"derived-from\\"" -- "$@"; [ $? -le 1 ]' sh {} + || exit 3`,
    'fi',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

interface DerivedEdge {
  projectDirName: string | null;
  /** Id of the file the line is in. */
  child: string;
  /** `sessionId` the line itself claims. */
  lineSessionId: string;
  parent: string;
  via: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse `<path>:<json>` lines into parent links. `null` when any matched line is
 * not what it should be: it could be the one naming the id being followed.
 */
function parseDerivedEdges(lines: string[]): DerivedEdge[] | null {
  const edges: DerivedEdge[] = [];
  for (const line of lines) {
    const split = line.indexOf('.jsonl:');
    if (!line.startsWith('./') || split < 0) continue;
    const segments = line.slice(2, split).split('/');
    const child = segments[segments.length - 1];
    let record: unknown;
    try {
      record = JSON.parse(line.slice(split + '.jsonl:'.length));
    } catch {
      return null;
    }
    if (!isRecord(record)) return null;
    // The text can also appear nested inside an ordinary line.
    if (record.type !== 'derived-from') continue;
    if (typeof record.sessionId !== 'string' || !Array.isArray(record.sessions)) return null;
    for (const origin of record.sessions) {
      if (!isRecord(origin) || typeof origin.id !== 'string' || typeof origin.via !== 'string') return null;
      edges.push({
        projectDirName: segments.length > 1 ? segments[0] : null,
        child,
        lineSessionId: record.sessionId,
        parent: origin.id,
        via: origin.via,
      });
    }
  }
  return edges;
}

/** The links that name `parent` as origin and mean something for the walk. */
function linksFrom(edges: DerivedEdge[], parent: string): DerivedEdge[] {
  return edges.filter(
    (edge) =>
      edge.parent === parent &&
      // compact and resume write lines naming their own file.
      edge.child !== parent &&
      // A child `claude` process, not a continuation.
      edge.via !== 'subprocess',
  );
}

type WalkResult = { ok: true; chain: string[] } | { ok: false; reason: string };

/** Follow `via: "clear"` links forward from `start`; the last id of `chain` is the tip. */
function walkClearChain(edges: DerivedEdge[], start: string): WalkResult {
  const chain = [start];
  for (;;) {
    const current = chain[chain.length - 1];
    const links = linksFrom(edges, current);
    const unknown = links.find((edge) => edge.via !== 'clear' || edge.lineSessionId !== edge.child);
    if (unknown) {
      return {
        ok: false,
        reason: `conversation ${unknown.child} is derived from ${current} in a way that is not understood (via "${unknown.via}")`,
      };
    }
    const children = [...new Set(links.map((edge) => edge.child))];
    if (children.length === 0) return { ok: true, chain };
    if (children.length > 1) {
      return { ok: false, reason: `conversation ${current} was cleared into more than one successor` };
    }
    if (chain.includes(children[0])) {
      return { ok: false, reason: `the /clear links of conversation ${current} form a cycle` };
    }
    chain.push(children[0]);
  }
}

function parseVersion(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Numeric comparison; `false` for a version that cannot be read. */
export function isClearLinkingVersion(version: string): boolean {
  const actual = parseVersion(version);
  const minimum = parseVersion(MIN_CLEAR_LINKING_VERSION)!;
  if (!actual) return false;
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i];
  }
  return true;
}

/** The last few lines mentioning a version, per chain file, newest file first. */
function versionScript(projectDirName: string, chain: string[]): string {
  const files = [...chain].reverse().map(shellEscape).join(' ');
  return [
    CLAUDE_HOME_ASSIGNMENT,
    `cd "$H/projects/"${shellEscape(projectDirName)} || exit 3`,
    `for f in ${files}; do`,
    '  [ -e "$f.jsonl" ] || continue',
    '  [ -r "$f.jsonl" ] || exit 3',
    '  echo "AC_FILE:$f"',
    `  grep -F '"version":"' -- "$f.jsonl" | tail -n 20`,
    'done',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

/** The newest top-level `version`: the last one of the first file (newest first) that has any. */
function latestVersion(lines: string[]): string | null {
  let latest: string | null = null;
  for (const line of lines) {
    if (line.startsWith('AC_FILE:')) {
      if (latest !== null) break;
      continue;
    }
    try {
      const record: unknown = JSON.parse(line);
      if (isRecord(record) && typeof record.version === 'string') latest = record.version;
    } catch {
      // Not a transcript line (the end marker, or a partial one).
    }
  }
  return latest;
}

export async function resolveConversationTip(input: ResolveConversationTipInput): Promise<ConversationTip> {
  const { storedSessionId, username, requireClearLinkingVersion, runAsUserImpl = runAsUser } = input;
  const timeoutMs = input.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const failed = (reason: string): ConversationTip => ({ kind: 'failed', reason });
  if (!CONVERSATION_ID_PATTERN.test(storedSessionId)) return failed('the stored conversation id is not a valid id');
  const run = (script: string) => runMarkedScript(username, script, timeoutMs, runAsUserImpl);

  const located = await run(locateScript(storedSessionId));
  if (!located.ok) return failed(`the conversation transcript could not be looked up (${located.reason})`);
  const matches = located.lines.filter((line) => line.startsWith('AC_MATCH:'));
  if (matches.length > 1) return failed(`conversation ${storedSessionId} has more than one transcript file`);
  const storedDir = matches.length === 1 ? matches[0].split('/').at(-2)! : null;

  // Without the stored file there is no directory to look in, so look in all of them.
  const scanned = await run(derivedFromScript(storedDir));
  if (!scanned.ok) return failed(`the neighbouring transcripts could not be read (${scanned.reason})`);
  let edges = parseDerivedEdges(scanned.lines);
  if (!edges) return failed('a transcript has a malformed derived-from line');

  let projectDirName = storedDir;
  if (projectDirName === null) {
    const dirs = [...new Set(linksFrom(edges, storedSessionId).map((edge) => edge.projectDirName))];
    if (dirs.length === 0) return { kind: 'no-conversation' };
    if (dirs.length > 1 || dirs[0] === null) {
      return failed(`conversation ${storedSessionId} has successors in more than one place`);
    }
    projectDirName = dirs[0];
    edges = edges.filter((edge) => edge.projectDirName === projectDirName);
  }

  const walked = walkClearChain(edges, storedSessionId);
  if (!walked.ok) return failed(walked.reason);

  if (requireClearLinkingVersion) {
    const versions = await run(versionScript(projectDirName, walked.chain));
    if (!versions.ok) return failed(`the transcript version could not be read (${versions.reason})`);
    const version = latestVersion(versions.lines);
    if (version === null || !isClearLinkingVersion(version)) {
      return failed(
        `the conversation was written by Claude Code ${version ?? '(unknown version)'}; ` +
          `${MIN_CLEAR_LINKING_VERSION} or newer is needed to know it is complete`,
      );
    }
  }

  return { kind: 'found', projectDirName, sessionId: walked.chain[walked.chain.length - 1] };
}
