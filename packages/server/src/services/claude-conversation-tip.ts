/**
 * Which Claude conversation is a terminal or `claude-sdk` worker's, given the
 * id the server stored for it?
 *
 * The CLI keeps each conversation as `<claude home>/projects/<key>/<id>.jsonl`
 * under the OS user's own home, and the conversation can move to a new id (a
 * `/clear`, a `/resume`) without the server hearing of it. So the stored id is
 * only a candidate: a live record of the running CLI wins (see
 * `claude-live-session.ts`); otherwise a `derived-from` line with
 * `via: "clear"` is followed forward; and for a terminal worker the candidate
 * is refused when a newer transcript exists that nothing explains, because a
 * `/clear` does not always leave a `derived-from` line. A transcript is never
 * chosen for being the newest.
 *
 * Everything runs as the account that owns the files (only it can read them),
 * and only the matching lines travel back to the server: transcripts can be
 * large. Any outcome that is not cleanly established is `failed`.
 */

import { runAsUser } from './privilege-elevation.js';
import { shellEscape } from './elevation-args.js';

/**
 * `H` in every script: the Claude config directory, resolved beforehand (see
 * `claude-config-dir.ts`), never by the shell that runs the script.
 */
export const claudeHomeAssignment = (configDir: string) => `H=${shellEscape(configDir)}`;

/** Last line of every successful script; without it the output was cut short. */
export const SCRIPT_END_MARKER = 'AC_END';

/** A conversation id is used in file names and patterns, so its alphabet is restricted. */
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const RESOLVE_TIMEOUT_MS = 30_000;

export type ConversationTip =
  | { kind: 'found'; projectDirName: string; sessionId: string }
  /** Cleanly confirmed: there is no transcript to carry. */
  | { kind: 'no-conversation' }
  /** `unreadable`: a look-up did not run or did not finish, so nothing is known either way. */
  | { kind: 'failed'; reason: string; unreadable?: true };

export interface ResolveConversationTipInput {
  storedSessionId: string;
  /** OS user who owns the transcripts. */
  username: string;
  /** Where that user's CLI keeps them. */
  configDir: string;
  /** The id the CLI now running in the worker records for itself; wins over the stored id. */
  liveSessionId?: string;
  /**
   * Set for a conversation the server cannot follow by itself (a terminal
   * worker): the candidate is refused when an unexplained newer one exists.
   */
  unexplainedCheck?: {
    /** Stored ids of the session's other agent workers. */
    otherStoredIds: string[];
    /** When the worker was created (ISO 8601); the reference for a candidate without a file. */
    workerSpawnedAt: string;
    /** The worker's working directory, which its transcripts are filed under. */
    cwd: string;
  };
  /**
   * Epoch milliseconds: when the session's pause was requested. A transcript
   * whose first entry is later comes from the shutdown itself (a session-end
   * hook that runs claude): it is no successor and nothing unexplained.
   */
  ignoreStartedAfter?: number;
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
function locateScript(configDir: string, id: string): string {
  return [
    claudeHomeAssignment(configDir),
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
function derivedFromScript(configDir: string, projectDirName: string | null): string {
  const root = projectDirName === null ? '"$H/projects"' : `"$H/projects/"${shellEscape(projectDirName)}`;
  const depth = projectDirName === null ? '-mindepth 2 -maxdepth 2' : '-mindepth 1 -maxdepth 1';
  return [
    claudeHomeAssignment(configDir),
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
    // A successor's id goes into file names and patterns like the one the walk started from.
    if (!CONVERSATION_ID_PATTERN.test(children[0])) {
      return { ok: false, reason: `a successor of conversation ${current} does not have a valid id` };
    }
    if (chain.includes(children[0])) {
      return { ok: false, reason: `the /clear links of conversation ${current} form a cycle` };
    }
    chain.push(children[0]);
  }
}

/**
 * `cwd` as it is stored and, when that goes through a symbolic link, as the
 * directory it leads to, which is what a CLI records. A path that cannot be
 * entered leaves open which transcripts are the worker's.
 */
async function cwdSpellings(
  run: (script: string) => Promise<ScriptResult>,
  cwd: string,
): Promise<{ ok: true; cwds: string[] } | { ok: false; reason: string }> {
  const resolved = await run(
    [
      `physical=$(cd -- ${shellEscape(cwd)} && pwd -P) || exit 3`,
      `printf 'AC_PHYSICAL:%s\\n' "$physical"`,
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n'),
  );
  const unresolved = (why: string) => ({ ok: false as const, reason: `the working directory could not be resolved: ${why}` });
  if (!resolved.ok) return unresolved(resolved.reason);
  const physical = resolved.lines.find((line) => line.startsWith('AC_PHYSICAL:/'))?.slice('AC_PHYSICAL:'.length);
  if (physical === undefined) return unresolved('no path was printed');
  return { ok: true, cwds: [...new Set([cwd, physical])] };
}

/** The CLI's name for the project directory of `cwd`. */
function projectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Prints the `timestamp` of the first (`first=1`) or last entry that has one at
 * its TOP level. Entries also carry nested timestamps (a file-history
 * snapshot, a tool result), and a text search cannot tell them apart, so the
 * depth is counted over the text outside the strings. A line cut short is not
 * an entry. Exits 2 when the file could not be read through.
 */
const ENTRY_TIME_AWK = [
  '/^AC_GREP:/ { status = substr($0, 9) + 0; next }',
  '{',
  '  s = $0',
  '  if (s !~ /^[{].*[}][ \\t\\r]*$/) next',
  // With the escapes gone, every quote that is left delimits a string.
  '  gsub(/\\\\./, "", s)',
  '  n = split(s, part, "\\"")',
  '  depth = 0; found = ""',
  '  for (i = 1; i <= n; i += 2) {',
  '    t = part[i]',
  '    depth += gsub(/[{[]/, "", t)',
  '    depth -= gsub(/[]}]/, "", t)',
  '    if (depth == 1 && part[i + 1] == "timestamp" && part[i + 2] ~ /^[ \\t]*:[ \\t]*$/) found = part[i + 3]',
  '  }',
  '  if (depth == 0 && found != "" && !(first && stamp != "")) stamp = found',
  '}',
  'END { if (status > 1) exit 2; print stamp }',
].join('\n');

/** Defines `ac_time <first: 0|1> <file>`; it fails when the file cannot be read. */
const ENTRY_TIME_FUNCTION = `ac_time() { { grep -a -F -e '"timestamp"' -- "$2"; echo "AC_GREP:$?"; } | awk -v first="$1" ${shellEscape(ENTRY_TIME_AWK)}; }`;

/** `AC_T:<file><TAB><time of its first entry>` for each of `files`, given relative to `projects/`. */
function startTimesScript(configDir: string, files: string[]): string {
  return [
    claudeHomeAssignment(configDir),
    ENTRY_TIME_FUNCTION,
    'cd "$H/projects" || exit 3',
    `for f in ${files.map(shellEscape).join(' ')}; do`,
    '  at=$(ac_time 1 "$f") || exit 3',
    `  printf 'AC_T:%s\\t%s\\n' "$f" "$at"`,
    'done',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

/** A directory that cannot be listed would silently match nothing. */
const REFUSE_UNLISTABLE_DIRS = '  for d in */; do if [ -d "$d" ] && { [ ! -r "$d" ] || [ ! -x "$d" ]; }; then exit 3; fi; done';

/**
 * `AC_T:<dir>/<id>.jsonl<TAB><time of its last entry>` for every top-level
 * transcript of one project directory, or (for `projectDirName === null`) of
 * every directory that is the worker's by name or whose transcript names its cwd.
 * `cwds` is every spelling of that directory.
 */
function lastEntryScript(configDir: string, projectDirName: string | null, cwds: string[]): string {
  const files = projectDirName === null ? '*/*.jsonl' : `${shellEscape(projectDirName)}/*.jsonl`;
  const ownFilter =
    projectDirName === null
      ? [
          '  case "${f%/*}" in',
          `    ${cwds.map((cwd) => shellEscape(projectKey(cwd))).join('|')}) ;;`,
          // Only status 1 says "no match"; anything else leaves the question open.
          `    *) grep -q -F ${cwds.map((cwd) => `-e ${shellEscape(`"cwd":${JSON.stringify(cwd)}`)}`).join(' ')} -- "$f"; s=$?`,
          '      [ "$s" -ne 1 ] || continue',
          '      [ "$s" -eq 0 ] || exit 3 ;;',
          '  esac',
        ]
      : [];
  return [
    claudeHomeAssignment(configDir),
    ENTRY_TIME_FUNCTION,
    'if [ -e "$H/projects" ]; then',
    '  cd "$H/projects" || exit 3',
    REFUSE_UNLISTABLE_DIRS,
    `  for f in ${files}; do`,
    '  [ -f "$f" ] || continue',
    '  [ -r "$f" ] || exit 3',
    ...ownFilter,
    '  at=$(ac_time 0 "$f") || exit 3',
    `  printf 'AC_T:%s\\t%s\\n' "$f" "$at"`,
    '  done',
    'fi',
    `echo ${SCRIPT_END_MARKER}`,
  ].join('\n');
}

interface EntryTime {
  /** The transcript, relative to `projects/`. */
  file: string;
  id: string;
  /** Epoch milliseconds; null when the transcript has no entry with a time. */
  at: number | null;
}

function parseEntryTimes(lines: string[]): EntryTime[] {
  return lines
    .filter((line) => line.startsWith('AC_T:'))
    .map((line) => {
      const [file, stamp] = line.slice('AC_T:'.length).split('\t');
      const id = file.slice(file.lastIndexOf('/') + 1, -'.jsonl'.length);
      const at = Date.parse(stamp ?? '');
      return { file, id, at: Number.isNaN(at) ? null : at };
    });
}

export interface FindStartedConversationsInput {
  /** OS user who owns the transcripts. */
  username: string;
  /** Where that user's CLI keeps them. */
  configDir: string;
  /** The project directories to look in, besides the one the CLI names after `cwd`. */
  projectDirNames: string[];
  cwd: string;
  /**
   * Epoch milliseconds on this host's clock. The CLI stamps its entries from the
   * same system clock, so the two compare directly; only a step of the clock
   * inside the moments between could reorder them.
   */
  since: number;
  /** When the pause was requested; a conversation started later comes from the shutdown itself. */
  until: number;
  /** Conversations that are accounted for. */
  explained: ReadonlySet<string>;
  timeoutMs?: number;
  runAsUserImpl?: typeof runAsUser;
}

/**
 * The unaccounted-for conversations whose FIRST entry is later than `since` and
 * not later than `until`, a child `claude` process's excepted. A conversation that existed before and
 * is still being written is not one. A transcript without any timed entry holds
 * no turn yet and is passed over.
 */
export async function findStartedConversations(
  input: FindStartedConversationsInput,
): Promise<{ ok: true; ids: string[] } | { ok: false; reason: string }> {
  const { username, configDir, projectDirNames, cwd, since, until, explained, runAsUserImpl = runAsUser } = input;
  const run = (script: string) => runMarkedScript(username, script, input.timeoutMs ?? RESOLVE_TIMEOUT_MS, runAsUserImpl);
  const spellings = await cwdSpellings(run, cwd);
  if (!spellings.ok) return spellings;
  const dirs = [...new Set([...projectDirNames, ...spellings.cwds.map(projectKey)])];
  const listed = await run(
    [
      claudeHomeAssignment(configDir),
      ENTRY_TIME_FUNCTION,
      'if [ -e "$H/projects" ]; then',
      '  cd "$H/projects" || exit 3',
      REFUSE_UNLISTABLE_DIRS,
      `  for f in ${dirs.map((dir) => `${shellEscape(dir)}/*.jsonl`).join(' ')}; do`,
      '  [ -f "$f" ] || continue',
      '  [ -r "$f" ] || exit 3',
      '  at=$(ac_time 1 "$f") || exit 3',
      `  printf 'AC_T:%s\\t%s\\n' "$f" "$at"`,
      '  done',
      'fi',
      `echo ${SCRIPT_END_MARKER}`,
    ].join('\n'),
  );
  if (!listed.ok) return listed;
  const started = parseEntryTimes(listed.lines)
    .filter((entry) => entry.at !== null && entry.at > since && entry.at <= until && !explained.has(entry.id))
    .map((entry) => entry.id);
  if (started.length === 0) return { ok: true, ids: [] };

  const scanned = await run(derivedFromScript(configDir, null));
  if (!scanned.ok) return scanned;
  const edges = parseDerivedEdges(scanned.lines);
  if (!edges) return { ok: false, reason: 'a transcript has a malformed derived-from line' };
  const subprocessChildren = new Set(edges.filter((edge) => edge.via === 'subprocess').map((edge) => edge.child));
  return { ok: true, ids: started.filter((id) => !subprocessChildren.has(id)) };
}

export async function resolveConversationTip(input: ResolveConversationTipInput): Promise<ConversationTip> {
  const { storedSessionId, username, configDir, liveSessionId, unexplainedCheck, runAsUserImpl = runAsUser } = input;
  const timeoutMs = input.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const failed = (reason: string): ConversationTip => ({ kind: 'failed', reason });
  const unreadable = (reason: string): ConversationTip => ({ kind: 'failed', reason, unreadable: true });
  const startId = liveSessionId ?? storedSessionId;
  if (!CONVERSATION_ID_PATTERN.test(startId)) return failed('the conversation id is not a valid id');
  const run = (script: string) => runMarkedScript(username, script, timeoutMs, runAsUserImpl);
  /** Those of `files` that started after the pause was requested. */
  const startedByShutdown = async (files: string[]): Promise<{ ok: true; files: Set<string> } | { ok: false; reason: string }> => {
    const { ignoreStartedAfter } = input;
    if (ignoreStartedAfter === undefined || files.length === 0) return { ok: true, files: new Set() };
    const listed = await run(startTimesScript(configDir, files));
    if (!listed.ok) return listed;
    const later = parseEntryTimes(listed.lines).filter((entry) => entry.at !== null && entry.at > ignoreStartedAfter);
    return { ok: true, files: new Set(later.map((entry) => entry.file)) };
  };

  const located = await run(locateScript(configDir, startId));
  if (!located.ok) return unreadable(`the conversation transcript could not be looked up (${located.reason})`);
  const matches = located.lines.filter((line) => line.startsWith('AC_MATCH:'));
  if (matches.length > 1) return failed(`conversation ${startId} has more than one transcript file`);
  const startDir = matches.length === 1 ? matches[0].split('/').at(-2)! : null;

  // A live record is the running CLI's own answer: no link has to be followed.
  if (liveSessionId !== undefined && startDir !== null) {
    return { kind: 'found', projectDirName: startDir, sessionId: liveSessionId };
  }

  // Without the file there is no directory to look in, so look in all of them.
  const scanned = await run(derivedFromScript(configDir, startDir));
  if (!scanned.ok) return unreadable(`the neighbouring transcripts could not be read (${scanned.reason})`);
  let edges = parseDerivedEdges(scanned.lines);
  if (!edges) return failed('a transcript has a malformed derived-from line');
  const subprocessChildren = new Set(edges.filter((edge) => edge.via === 'subprocess').map((edge) => edge.child));
  const childFile = (edge: DerivedEdge) => `${edge.projectDirName ?? startDir}/${edge.child}.jsonl`;
  const successors = edges.filter((edge) => edge.child !== edge.parent && edge.via !== 'subprocess');
  const shutdownSuccessors = await startedByShutdown([...new Set(successors.map(childFile))]);
  if (!shutdownSuccessors.ok) {
    return unreadable(`the neighbouring transcripts could not be read (${shutdownSuccessors.reason})`);
  }
  edges = edges.filter((edge) => edge.child === edge.parent || !shutdownSuccessors.files.has(childFile(edge)));

  let projectDirName = startDir;
  let chain = [startId];
  if (liveSessionId === undefined) {
    if (projectDirName === null) {
      const dirs = [...new Set(linksFrom(edges, startId).map((edge) => edge.projectDirName))];
      if (dirs.length > 1 || (dirs.length === 1 && dirs[0] === null)) {
        return failed(`conversation ${startId} has successors in more than one place`);
      }
      projectDirName = dirs[0] ?? null;
      if (projectDirName !== null) edges = edges.filter((edge) => edge.projectDirName === projectDirName);
    }
    if (projectDirName !== null) {
      const walked = walkClearChain(edges, startId);
      if (!walked.ok) return failed(walked.reason);
      chain = walked.chain;
    }
  }
  const tipId = chain[chain.length - 1];
  const hasFile = projectDirName !== null;

  if (unexplainedCheck) {
    // With a directory given, nothing is told apart by the working directory.
    const spellings =
      projectDirName === null ? await cwdSpellings(run, unexplainedCheck.cwd) : { ok: true as const, cwds: [] };
    if (!spellings.ok) return unreadable(spellings.reason);
    const listed = await run(lastEntryScript(configDir, projectDirName, spellings.cwds));
    if (!listed.ok) return unreadable(`the neighbouring transcripts could not be read (${listed.reason})`);
    const entries = parseEntryTimes(listed.lines);
    const reference =
      (hasFile ? entries.find((entry) => entry.id === tipId)?.at : null) ??
      Date.parse(unexplainedCheck.workerSpawnedAt);
    const explained = new Set([...chain, ...unexplainedCheck.otherStoredIds, ...subprocessChildren]);
    // One whose time cannot be read may be the newer one.
    const newer = entries.filter((entry) => !explained.has(entry.id) && !(entry.at !== null && entry.at <= reference));
    const shutdown = await startedByShutdown(newer.map((entry) => entry.file));
    if (!shutdown.ok) return unreadable(`the neighbouring transcripts could not be read (${shutdown.reason})`);
    const moved = newer.find((entry) => !shutdown.files.has(entry.file));
    if (moved) {
      return failed(
        `the worker's conversation may have moved and cannot be identified (conversation ${moved.id} is newer and unaccounted for)`,
      );
    }
  }

  return projectDirName === null ? { kind: 'no-conversation' } : { kind: 'found', projectDirName, sessionId: tipId };
}
