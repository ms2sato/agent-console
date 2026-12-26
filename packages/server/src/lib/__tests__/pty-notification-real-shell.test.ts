/**
 * Feeds typed notification text to real shells on stdin and checks that every
 * supplied value is read as literal text.
 *
 * A shell is located through PATH only. One that is not installed is reported as
 * a skip.
 *
 * Real-fs placement: the shells need an empty working directory they can see (a
 * `[tag]` word is a glob), so this file runs in the second (real-fs) `bun test`
 * invocation (`package.json`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import {
  buildPtyNotificationText,
  buildReplyInstructions,
  type PtyNotificationParams,
  type WritePtyNotificationParams,
} from '../pty-notification.js';
import { composePausedDigest, type PausedDigestEntry } from '../paused-digest.js';

type Kind = WritePtyNotificationParams['kind'];

/** Every field of every kind; a missing or unknown name is a type error. */
const FIELD_NAMES: {
  [K in Kind]: Record<keyof Extract<WritePtyNotificationParams, { kind: K }>['fields'], true>;
} = {
  'inbound-event': {
    type: true, source: true, repo: true, branch: true, url: true, summary: true, next_step: true,
    instruction_excerpt: true, instruction_path: true, body_path: true, delivery_id: true,
    attachments_fetched: true, attachments_skipped: true,
  },
  'internal-message': { source: true, from: true, summary: true, path: true },
  'internal-timer': {
    timerId: true, action: true, fireCount: true, nextIntervalSeconds: true, nextFireAt: true,
    scheduledFor: true, late: true,
  },
  'internal-review-comment': { session: true, file: true, line: true, body: true },
  'internal-reviewed': { session: true, workerId: true, status: true, comments: true },
  'internal-process': { processId: true, command: true, message: true },
  'internal-conditional-wakeup': { wakeupId: true, status: true, checkCount: true, message: true },
  'internal-agent-spawn-failed': { command: true, username: true, exitCode: true, diagnosis: true, remedy: true },
  'internal-worker-interrupted': {
    sessionId: true, workerId: true, turnId: true, cause: true, exitReason: true, exitCode: true, summary: true, hint: true,
  },
  'internal-todo-resolved': { todoId: true, todoKind: true, title: true, resolution: true },
  'internal-todo-comment': { todoId: true, todoKind: true, title: true, author: true, text: true },
  'internal-paused-digest': { pausedAt: true, resumedAt: true, count: true, omitted: true, path: true, summary: true },
  'internal-restart-prompt': { source: true, summary: true, prompt: true },
};

const TAGS: { [K in Kind]: Extract<WritePtyNotificationParams, { kind: K }>['tag'] } = {
  'inbound-event': 'inbound:ci:failed',
  'internal-message': 'internal:message',
  'internal-timer': 'internal:timer',
  'internal-review-comment': 'internal:review-comment',
  'internal-reviewed': 'internal:reviewed',
  'internal-process': 'internal:process',
  'internal-conditional-wakeup': 'internal:conditional-wakeup',
  'internal-agent-spawn-failed': 'internal:agent-spawn-failed',
  'internal-worker-interrupted': 'internal:worker-interrupted',
  'internal-todo-resolved': 'internal:todo-resolved',
  'internal-todo-comment': 'internal:todo-comment',
  'internal-paused-digest': 'internal:paused-digest',
  'internal-restart-prompt': 'internal:restart-prompt',
};

const KINDS = Object.keys(FIELD_NAMES) as Kind[];

/**
 * The marker is assembled by `printf` (or by quote removal), so the word
 * `EXPANDED` appears in shell output only if a shell expanded something.
 */
const RUN = 'printf %s%s EXP ANDED >&2';

const CORPUS: Array<[string, string]> = [
  ['dollar-paren substitution', `$(${RUN})`],
  ['backtick substitution', `\`${RUN}\``],
  ['bare-paren substitution', `(${RUN})`],
  ['operators and patterns', `a; ${RUN}; b | c & d > e < f ! g ~ h * i`],
  ['variable references', '$HOME ${UNSET_REF:?EXP""ANDED}'],
  ['both quote kinds, single first', `' $(${RUN}) (${RUN}) " \`${RUN}\``],
  ['both quote kinds, double first', `" $(${RUN}) (${RUN}) ' \`${RUN}\``],
  ['ending in one backslash', `(${RUN}) $(${RUN}) \\`],
  ['backslash directly before a single quote', `a\\' (${RUN}) $(${RUN}) \`${RUN}\``],
  ['two backslashes before a single quote', `a\\\\' (${RUN}) $(${RUN}) \`${RUN}\``],
];

function paramsFor(kind: Kind, value: string): PtyNotificationParams {
  const fields = Object.fromEntries(Object.keys(FIELD_NAMES[kind]).map((name) => [name, value]));
  // Supplied values are put in union-typed slots too.
  return { kind, tag: TAGS[kind], fields, intent: value, timestamp: value } as PtyNotificationParams;
}

function digestText(value: string, held: boolean): string {
  // `internal-message` goes last: the oldest entries are the ones omitted.
  const kinds = [...KINDS.filter((kind) => kind !== 'internal-message'), 'internal-message' as const];
  const entries: PausedDigestEntry[] = kinds.map((kind, index) => ({
    id: `entry-${index}`,
    workerId: value,
    kind,
    params: paramsFor(kind, value),
    sourceId: value,
    replyToSessionId: value,
    createdAt: value,
  }));
  const digest = composePausedDigest(entries, {
    pausedAt: value,
    resumedAt: value,
    held,
    path: value,
    maxEntries: entries.length - 2,
    maxChars: 100_000,
  });
  if (!digest) throw new Error('no digest');
  const text = buildPtyNotificationText({ ...digest, timestamp: value });
  expect(text).toContain('older entries omitted');
  expect(text).toContain('reply: send_session_message');
  return text;
}

/**
 * The one line of the reply block that no shell parses (it has parentheses). It
 * is removed only after matching it character for character, so it can hold no
 * supplied value.
 */
const FIXED_REPLY_LINE =
  '- fromSessionId: omit it if you are an embedded agent (your bearer token identifies you); terminal agents pass AGENT_CONSOLE_SESSION_ID';

function replyBlockText(value: string): string {
  const lines = buildReplyInstructions(value).split('\n');
  expect(lines.filter((line) => line === FIXED_REPLY_LINE)).toHaveLength(1);
  return lines.filter((line) => line !== FIXED_REPLY_LINE).join('\n');
}

function inputsFor(value: string): Array<[string, string]> {
  return [
    ...KINDS.map((kind): [string, string] => [kind, buildPtyNotificationText(paramsFor(kind, value))]),
    ['paused digest', digestText(value, false)],
    ['held digest', digestText(value, true)],
    ['reply instructions', replyBlockText(value)],
  ];
}

/** First words of typed lines that no supplied value controls. */
const FIXED_FIRST_WORDS = new Set([
  ...Object.values(TAGS).map((tag) => `[${tag}]`),
  '[Reply',
  // bash and fish read `-` as the command; zsh reads it as a modifier of the next word.
  '-',
  'toSessionId:',
  'These',
  'the',
]);

const isFixedFirstWord = (word: string): boolean => FIXED_FIRST_WORDS.has(word) || /^\d+$/.test(word);

/** Lines of stderr that are not a "not found" report for a fixed first word. */
type StderrCheck = (lines: string[], inputLines: string[]) => string[];

function singleLineReports(pattern: RegExp): StderrCheck {
  return (lines) =>
    lines.filter((line) => {
      const word = pattern.exec(line)?.[1];
      return word === undefined || !isFixedFirstWord(word);
    });
}

/** fish reports in three lines: the message, the input line, and a caret line. */
const fishReports: StderrCheck = (lines, inputLines) => {
  const unexpected: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const match = /^fish: Unknown command: (.+)$/.exec(lines[i]);
    const word = match?.[1].replace(/^'(.*)'$/, '$1');
    const source = lines[i + 1];
    const caret = lines[i + 2];
    if (word !== undefined && isFixedFirstWord(word) && inputLines.includes(source) && /^\s*\^(~*\^)?$/.test(caret)) {
      i += 3;
    } else {
      unexpected.push(lines[i]);
      i += 1;
    }
  }
  return unexpected;
};

const SHELLS: Array<{ name: string; args: string[]; stderrCheck: StderrCheck }> = [
  {
    name: 'bash',
    args: ['--norc', '--noprofile', '-u'],
    stderrCheck: singleLineReports(/^(?:\S*\/)?bash: line \d+: (.+): command not found$/),
  },
  {
    name: 'zsh',
    // An unmatched `[tag]` stays literal, so the shell goes on to read the rest.
    args: ['-f', '-u', '-o', 'NO_NOMATCH', '-o', 'NO_BAD_PATTERN'],
    stderrCheck: singleLineReports(/^zsh(?::\d+)?: command not found: (.+)$/),
  },
  { name: 'fish', args: ['--no-config'], stderrCheck: fishReports },
];

const SENTINEL = 'SENTINEL_END';

let root: string;
let cwd: string;
let home: string;

/** What a shell did with `text` beyond reporting the fixed first words. Empty when nothing. */
function findProblems(shell: (typeof SHELLS)[number], text: string): string[] {
  const script = `${text}\necho ${SENTINEL}\n`;
  const path = Bun.which(shell.name);
  if (!path) throw new Error(`${shell.name} is not on PATH`);
  const run = Bun.spawnSync([path, ...shell.args], {
    cwd,
    env: { PATH: process.env.PATH ?? '', HOME: home },
    stdin: Buffer.from(script),
  });
  const stdout = run.stdout.toString();
  const stderr = run.stderr.toString();
  const problems: string[] = [];
  if (stdout !== `${SENTINEL}\n`) problems.push(`stdout: ${JSON.stringify(stdout)}`);
  if (stderr.includes('EXPANDED')) problems.push('a marker was written');
  const lines = stderr.split('\n').filter((line) => line !== '');
  problems.push(...shell.stderrCheck(lines, script.split('\n')).map((line) => `stderr: ${line}`));
  const created = readdirSync(cwd);
  if (created.length > 0) problems.push(`files created: ${created.join(', ')}`);
  return problems;
}

beforeAll(async () => {
  await assertRealFs('pty-notification-real-shell');
  root = await mkdtemp(join(tmpdir(), 'typed-values-'));
  cwd = join(root, 'cwd');
  home = join(root, 'home');
  await mkdir(cwd);
  await mkdir(home);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

for (const shell of SHELLS) {
  describe.skipIf(!Bun.which(shell.name))(`typed notification text read by ${shell.name}`, () => {
    afterAll(async () => {
      await rm(cwd, { recursive: true, force: true });
      await mkdir(cwd);
    });

    it('positive control: the harness reports an expansion', () => {
      expect(findProblems(shell, `[internal:timer] action="$(${RUN})"`)).toContain('a marker was written');
    });

    it('positive control: the harness reports input the shell did not finish reading', () => {
      expect(findProblems(shell, "[internal:timer] action='open").join()).toContain('stdout');
    });

    it.each(CORPUS)('reads every supplied value literally: %s', async (_name, value) => {
      // Start each case from an empty directory, whatever an earlier one left.
      await rm(cwd, { recursive: true, force: true });
      await mkdir(cwd);
      const failures = inputsFor(value)
        .map(([label, text]) => [label, findProblems(shell, text)] as const)
        .filter(([, problems]) => problems.length > 0)
        .map(([label, problems]) => `${label}: ${problems[0]}`);
      expect(failures).toEqual([]);
    });
  });
}
