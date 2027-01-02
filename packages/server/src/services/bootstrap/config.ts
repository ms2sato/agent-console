/**
 * The bootstrap config: its strict schema and its loader. Spec: docs/design/bootstrap-config.md.
 *
 * Nothing here reaches the database. The loader answers one question, "is this file acceptable as a
 * whole?", and its rejection reason never carries file content (rule R9): a reason is built from the
 * path of the failing field and a fixed phrase, never from valibot's messages (which embed the
 * received value) and never from the YAML parser's message.
 */
import * as path from 'node:path';
import * as v from 'valibot';

/** Keys and endpoint ids: lowercase, start with a letter or digit, at most 64 characters. */
export const BOOTSTRAP_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const KeySchema = v.pipe(v.string(), v.regex(BOOTSTRAP_KEY_PATTERN, 'key format'));
const AbsolutePathSchema = v.pipe(
  v.string(),
  v.check((value) => path.isAbsolute(value), 'path must be absolute'),
);

/**
 * valibot's strict object decides "known field" with the `in` operator, which also answers true for
 * names inherited from Object.prototype (`toString`, `constructor`, ...). A prototype-less entries
 * object makes a field known only when this file declares it.
 */
function ownEntries<T extends v.ObjectEntries>(entries: T): T {
  return Object.assign(Object.create(null), entries);
}

const RepositoryEntrySchema = v.strictObject(
  ownEntries({
    key: KeySchema,
    path: AbsolutePathSchema,
  }),
);

// `label`, `instruction` and `replyUrl` are only typed here. Their rules (length, URL shape) are the
// settings route's schema, applied per entry at apply time, so that one bad endpoint fails that
// entry (R7) instead of rejecting the whole file (B2).
const InboundWebhookEntrySchema = v.strictObject(
  ownEntries({
    id: KeySchema,
    repository: KeySchema,
    label: v.string(),
    instruction: v.string(),
    secretFile: AbsolutePathSchema,
    replyUrl: v.optional(v.string()),
  }),
);

const TimerEntrySchema = v.strictObject(
  ownEntries({
    key: KeySchema,
    // The timer manager's own bounds are applied per entry at apply time (R7), not here.
    intervalSeconds: v.pipe(v.number(), v.integer()),
    action: v.string(),
  }),
);

const MAX_ON_RESTART_LENGTH = 4000;

const SessionPromptsSchema = v.strictObject(
  ownEntries({
    onCreate: v.optional(v.string()),
    // Delivered inline on one line of the agent's input, so it is bounded.
    onRestart: v.optional(v.pipe(v.string(), v.maxLength(MAX_ON_RESTART_LENGTH))),
  }),
);

const NonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));

// A branch name that starts with `-` would be read by git as an option.
const BranchNameSchema = v.pipe(
  NonEmptyStringSchema,
  v.check((value) => !value.startsWith('-'), 'must not start with "-"'),
);

// Fields a parent session and a child share. `repository` and `orchestrator` differ and are added below.
const sessionCommonEntries = {
  key: KeySchema,
  branch: BranchNameSchema,
  baseBranch: v.optional(BranchNameSchema),
  title: v.optional(v.string()),
  agent: v.optional(NonEmptyStringSchema),
  model: v.optional(NonEmptyStringSchema),
  prompts: v.optional(SessionPromptsSchema),
  timers: v.optional(v.array(TimerEntrySchema)),
};

// A child has no `orchestrator` and no `children`; its `repository` defaults to its parent's.
const ChildSessionEntrySchema = v.strictObject(
  ownEntries({
    ...sessionCommonEntries,
    repository: v.optional(KeySchema),
  }),
);

const SessionEntrySchema = v.strictObject(
  ownEntries({
    ...sessionCommonEntries,
    repository: KeySchema,
    orchestrator: v.optional(v.boolean()),
    children: v.optional(v.array(ChildSessionEntrySchema)),
  }),
);

const BootstrapConfigSchema = v.strictObject(
  ownEntries({
    version: v.literal(1),
    repositories: v.optional(v.array(RepositoryEntrySchema)),
    inboundWebhooks: v.optional(v.array(InboundWebhookEntrySchema)),
    sessions: v.optional(v.array(SessionEntrySchema)),
  }),
);

export type BootstrapRepositoryEntry = v.InferOutput<typeof RepositoryEntrySchema>;
export type BootstrapInboundWebhookEntry = v.InferOutput<typeof InboundWebhookEntrySchema>;
export type BootstrapTimerEntry = v.InferOutput<typeof TimerEntrySchema>;
export type BootstrapChildSessionEntry = v.InferOutput<typeof ChildSessionEntrySchema>;
export type BootstrapSessionEntry = v.InferOutput<typeof SessionEntrySchema>;

/** A config that passed every check; absent sections are empty lists. */
export interface BootstrapConfig {
  repositories: BootstrapRepositoryEntry[];
  inboundWebhooks: BootstrapInboundWebhookEntry[];
  sessions: BootstrapSessionEntry[];
}

export type LoadBootstrapConfigResult =
  | { ok: true; config: BootstrapConfig }
  | { ok: false; reason: string };

/** `repositories[0].key` style location of an issue. Only keys and indices: never a value. */
function formatIssuePath(issue: v.BaseIssue<unknown>): string {
  const parts = issue.path ?? [];
  let out = '';
  for (const item of parts) {
    const key = (item as { key: unknown }).key;
    if (typeof key === 'number') out += `[${key}]`;
    else out += out === '' ? String(key) : `.${String(key)}`;
  }
  return out === '' ? '(root)' : out;
}

/** A fixed phrase per issue type. Custom check messages above are constants this file wrote. */
function describeIssue(issue: v.BaseIssue<unknown>): string {
  switch (issue.type) {
    case 'strict_object':
      return 'unknown field';
    case 'object':
      return 'must be a mapping, or a required field is missing';
    case 'array':
      return 'must be a list';
    case 'string':
      return 'must be a string';
    case 'literal':
      return 'unsupported value';
    case 'number':
      return 'must be a number';
    case 'integer':
      return 'must be an integer';
    case 'boolean':
      return 'must be true or false';
    case 'min_length':
      return 'must not be empty';
    case 'regex':
      return 'invalid key format';
    case 'check':
      return issue.message;
    default:
      return `invalid (${issue.type})`;
  }
}

function findDuplicateOrUnknown(config: BootstrapConfig): string | null {
  const repositoryKeys = new Set<string>();
  for (const [index, entry] of config.repositories.entries()) {
    if (repositoryKeys.has(entry.key)) return `repositories[${index}].key: duplicate key`;
    repositoryKeys.add(entry.key);
  }
  const endpointIds = new Set<string>();
  for (const [index, entry] of config.inboundWebhooks.entries()) {
    if (endpointIds.has(entry.id)) return `inboundWebhooks[${index}].id: duplicate key`;
    endpointIds.add(entry.id);
    if (!repositoryKeys.has(entry.repository)) {
      return `inboundWebhooks[${index}].repository: names a repository key that is not in repositories`;
    }
  }

  // Sessions and children share the `session` kind, so one key space for the whole tree.
  const sessionKeys = new Set<string>();
  for (const [index, session] of config.sessions.entries()) {
    const at = `sessions[${index}]`;
    const problem =
      checkSessionKey(session.key, `${at}.key`, sessionKeys) ??
      checkRepositoryKey(session.repository, `${at}.repository`, repositoryKeys) ??
      checkTimerKeys(session.timers ?? [], at);
    if (problem !== null) return problem;
    for (const [childIndex, child] of (session.children ?? []).entries()) {
      const childAt = `${at}.children[${childIndex}]`;
      const childProblem =
        checkSessionKey(child.key, `${childAt}.key`, sessionKeys) ??
        (child.repository === undefined
          ? null
          : checkRepositoryKey(child.repository, `${childAt}.repository`, repositoryKeys)) ??
        checkTimerKeys(child.timers ?? [], childAt);
      if (childProblem !== null) return childProblem;
    }
  }
  return null;
}

function checkSessionKey(key: string, at: string, seen: Set<string>): string | null {
  if (seen.has(key)) return `${at}: duplicate key`;
  seen.add(key);
  return null;
}

function checkRepositoryKey(key: string, at: string, repositoryKeys: Set<string>): string | null {
  return repositoryKeys.has(key) ? null : `${at}: names a repository key that is not in repositories`;
}

/** A timer key is unique within its session; the session key makes `<session>/<timer>` unique overall. */
function checkTimerKeys(timers: BootstrapTimerEntry[], at: string): string | null {
  const seen = new Set<string>();
  for (const [index, timer] of timers.entries()) {
    const problem = checkSessionKey(timer.key, `${at}.timers[${index}].key`, seen);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * A repeated top-level key: `Bun.YAML` keeps the later value and does not expose duplicates, so
 * scan the non-indented `key:` lines. Block-scalar content is always indented and cannot match.
 * Returns the first repeated key and the line of its later occurrence, or null.
 */
function findDuplicateTopLevelKey(text: string): { key: string; line: number } | null {
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = /^(?:'([^']*)'|"([^"]*)"|([^\s:#][^:\s]*))\s*:(?:\s|$)/.exec(line);
    if (match === null) continue;
    const key = match[1] ?? match[2] ?? match[3]!;
    if (seen.has(key)) return { key, line: index + 1 };
    seen.add(key);
  }
  return null;
}

/**
 * Read, parse and check the config at `filePath`. Never throws: every failure is a
 * `{ ok: false, reason }` whose reason names the failing place and nothing of the file's content.
 */
export async function loadBootstrapConfig(
  filePath: string,
  readTextFile: (filePath: string) => Promise<string>,
): Promise<LoadBootstrapConfigResult> {
  let text: string;
  try {
    text = await readTextFile(filePath);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { ok: false, reason: `config file cannot be read${typeof code === 'string' ? ` (${code})` : ''}` };
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch {
    return { ok: false, reason: 'config file is not valid YAML' };
  }

  const duplicate = findDuplicateTopLevelKey(text);
  if (duplicate !== null) {
    return { ok: false, reason: `${duplicate.key}: duplicate key on line ${duplicate.line}` };
  }

  const result = v.safeParse(BootstrapConfigSchema, parsed);
  if (!result.success) {
    const first = result.issues[0]!;
    const more = result.issues.length > 1 ? ` (+${result.issues.length - 1} more)` : '';
    return { ok: false, reason: `${formatIssuePath(first)}: ${describeIssue(first)}${more}` };
  }

  const config: BootstrapConfig = {
    repositories: result.output.repositories ?? [],
    inboundWebhooks: result.output.inboundWebhooks ?? [],
    sessions: result.output.sessions ?? [],
  };
  const problem = findDuplicateOrUnknown(config);
  if (problem !== null) return { ok: false, reason: problem };
  return { ok: true, config };
}
