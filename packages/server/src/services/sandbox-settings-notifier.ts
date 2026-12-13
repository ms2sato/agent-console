/**
 * Tells a person about a settings file that blocks commands or has a
 * restriction that is not enforced: one global TODO item per file, written by
 * the server. The rules are in `docs/design/embedded-agent-os-sandbox.md`'s
 * "Settings findings" section.
 *
 * An item is identified by its id, `sandbox-settings:<hash of path>:<uuid>`;
 * the newest item with a file's prefix is the current one. Its body is built
 * deterministically, so "the same findings" means "the same body".
 */
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  toSettingsTextLine,
  type AppServerMessage,
  type SandboxSettingsFinding,
  type Todo,
} from '@agent-console/shared';
import type { TodoRepository } from '../repositories/todo-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import type { SharedAccountRegistry } from './shared-account-registry.js';
import { emitTodosUpdated } from '../lib/todo-triggers.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('sandbox-settings-notifier');

export const SANDBOX_SETTINGS_TODO_ID_PREFIX = 'sandbox-settings:';
export const SANDBOX_SETTINGS_RESOLVED_TEXT = 'the file no longer has this problem';
const TITLE_PREFIX = 'Settings file needs a fix: ';
/** The title limit of the TODO wire schema. */
const MAX_TITLE_LENGTH = 200;
const MAX_FINDINGS_PER_SECTION = 50;
const PATH_HASH_LENGTH = 32;
const FILE_LINE_PREFIX = 'File: ';
const BLOCKS_HEADING = '## Every command is refused';
const WEAKER_HEADING = '## Restrictions that agent-console does not enforce';

/**
 * `embedded`: an embedded worker's activation, a refusal on an embedded
 * surface, or an on-demand check; reports `blocks` and `weaker` findings.
 * `other`: every other trigger; reports `blocks` findings only.
 */
export type SandboxSettingsCheckTrigger = 'embedded' | 'other';

export interface SandboxSettingsReport {
  /** Every finding of the check, of every class. */
  findings: readonly SandboxSettingsFinding[];
  /** Every settings file the check looked at, present or not. */
  checkedFiles: readonly string[];
  /** Whether the check looked the account's home directory up. A refusal did not. */
  homeLookedUp: boolean;
  /** The managed drop-in directory, when the check listed it. */
  managedSettingsDropInDir?: string;
  /** The OS account whose settings were checked. */
  username: string;
  trigger: SandboxSettingsCheckTrigger;
  /** The user whose action ran the check. */
  actingUserId: string | null;
  sessionId: string | null;
  sessionOwnerUserId: string | null;
}

export interface SandboxSettingsNotifierDeps {
  todoRepository: Pick<TodoRepository, 'list' | 'create' | 'update' | 'resolve'>;
  userRepository: Pick<UserRepository, 'findById' | 'findByUsername' | 'findAll'>;
  sharedAccountRegistry: Pick<SharedAccountRegistry, 'isSharedUserId'>;
  broadcastToApp: (msg: AppServerMessage) => void;
}

/** The two parts of an item's body; `null` when the part is absent. */
interface Sections {
  blocks: string | null;
  weaker: string | null;
}

const idPrefixOf = (file: string): string =>
  `${SANDBOX_SETTINGS_TODO_ID_PREFIX}${createHash('sha256').update(file).digest('hex').slice(0, PATH_HASH_LENGTH)}:`;

/** Markdown inline code that no content can close. */
function codeSpan(value: string): string {
  if (value === '') return '(empty)';
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = longestRun > 0 ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

/** The path as a one-line JSON string, so that {@link pathOfItem} reads it back exactly. */
const encodePath = (file: string): string =>
  JSON.stringify(file).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
  );

/** The file an item is about, or `null` when its body no longer says so. */
function pathOfItem(item: Todo): string | null {
  const line = item.body.split('\n', 1)[0];
  const match = /^File: (`+) ?(".*?") ?\1$/.exec(line);
  if (!match) return null;
  try {
    const file: unknown = JSON.parse(match[2]);
    return typeof file === 'string' && item.id.startsWith(idPrefixOf(file)) ? file : null;
  } catch {
    return null;
  }
}

function renderFinding(finding: SandboxSettingsFinding): string {
  const key = finding.key === undefined ? null : `${finding.key}${finding.index === undefined ? '' : `[${finding.index}]`}`;
  const position = finding.line === undefined ? null : `line ${finding.line}, column ${finding.column}`;
  const location = [key && codeSpan(key), position].filter(Boolean).join(', ') || 'the whole file';
  const value = (text: string) => codeSpan(toSettingsTextLine(text));
  return [
    `- Location: ${location}`,
    ...(finding.entry === undefined ? [] : [`  - Entry: ${value(finding.entry)}`]),
    `  - Problem: ${value(finding.problem)}`,
    `  - Effect: ${toSettingsTextLine(finding.effect)}`,
    `  - Fix: ${value(finding.fix)}`,
  ].join('\n');
}

function renderSection(findings: readonly SandboxSettingsFinding[]): string | null {
  // A file that is read as two layers reports each problem twice.
  const rendered = [...new Set(findings.map(renderFinding))];
  if (rendered.length === 0) return null;
  const more = rendered.length - MAX_FINDINGS_PER_SECTION;
  return [
    ...rendered.slice(0, MAX_FINDINGS_PER_SECTION),
    ...(more > 0 ? [`- ${more} more; run check_sandbox_settings for the full list.`] : []),
  ].join('\n');
}

function composeBody(file: string, { blocks, weaker }: Sections): string {
  return [
    `${FILE_LINE_PREFIX}${codeSpan(encodePath(file))}`,
    ...(blocks === null ? [] : [`${BLOCKS_HEADING}\n\n${blocks}`]),
    ...(weaker === null ? [] : [`${WEAKER_HEADING}\n\n${weaker}`]),
  ].join('\n\n');
}

/** Reads the parts of a stored body back. Every line taken from settings starts with a list marker, so none is a heading. */
function sectionsOf(body: string): Sections {
  const sections: Sections = { blocks: null, weaker: null };
  for (const part of body.split(/\n\n(?=## )/)) {
    if (part.startsWith(`${BLOCKS_HEADING}\n\n`)) sections.blocks = part.slice(BLOCKS_HEADING.length + 2);
    if (part.startsWith(`${WEAKER_HEADING}\n\n`)) sections.weaker = part.slice(WEAKER_HEADING.length + 2);
  }
  return sections;
}

type Action = { kind: 'none' } | { kind: 'create'; body: string } | { kind: 'update'; body: string } | { kind: 'resolve' };

/** What the current item of one file needs, given what this check found in it. */
function decide(
  file: string,
  current: Todo | undefined,
  found: Sections,
  trigger: SandboxSettingsCheckTrigger,
): Action {
  const open = current?.status === 'open';
  const stored = current ? sectionsOf(current.body) : null;

  if (trigger === 'embedded' && (found.blocks !== null || found.weaker !== null)) {
    const body = composeBody(file, found);
    if (open) return body === current.body ? { kind: 'none' } : { kind: 'update', body };
    return current?.status === 'dismissed' && current.body === body ? { kind: 'none' } : { kind: 'create', body };
  }

  // A file with nothing left of either class is fixed, whoever looked.
  if (found.blocks === null && found.weaker === null) return open ? { kind: 'resolve' } : { kind: 'none' };
  // `other`: compares the blocks part alone and never writes a weaker finding
  // the item does not already store.
  if (found.blocks === null) {
    if (!open || stored?.blocks == null) return { kind: 'none' };
    return stored.weaker === null
      ? { kind: 'resolve' }
      : { kind: 'update', body: composeBody(file, { blocks: null, weaker: stored.weaker }) };
  }
  if (stored?.blocks === found.blocks && (open || current?.status === 'dismissed')) return { kind: 'none' };
  return open
    ? { kind: 'update', body: composeBody(file, { blocks: found.blocks, weaker: stored?.weaker ?? null }) }
    : { kind: 'create', body: composeBody(file, { blocks: found.blocks, weaker: null }) };
}

export class SandboxSettingsNotifier {
  /** The last queued work per file, so that two checks cannot create two items. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: SandboxSettingsNotifierDeps) {}

  /** Brings the items of every file this check looked at up to date. Never throws: a failure is logged. */
  async report(report: SandboxSettingsReport): Promise<void> {
    let files: string[];
    try {
      files = await this.lookedAtFiles(report);
    } catch (err) {
      logger.error({ err }, 'Failed to read the settings TODO items');
      return;
    }
    for (const file of files) {
      await this.serialized(file, async () => {
        try {
          await this.reportFile(file, report);
        } catch (err) {
          logger.error({ err, file }, 'Failed to write the TODO item of a settings file');
        }
      });
    }
  }

  private serialized(file: string, work: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(file) ?? Promise.resolve()).then(work);
    this.queues.set(file, next);
    return next.finally(() => {
      if (this.queues.get(file) === next) this.queues.delete(file);
    });
  }

  /**
   * The files this check can speak about: those it read or found something in,
   * the home-less placeholder once a lookup of the home resolves it, and a managed drop-in
   * that has an item but is no longer listed.
   */
  private async lookedAtFiles(report: SandboxSettingsReport): Promise<string[]> {
    const files = new Set([...report.checkedFiles, ...report.findings.map((finding) => finding.file)]);
    // Without a home directory the user file has this placeholder path as a
    // finding; a check that looked the home up and has no such finding resolved it.
    if (report.homeLookedUp) files.add(`~${report.username}/.claude/settings.json`);

    const dir = report.managedSettingsDropInDir;
    if (dir !== undefined && !report.findings.some((finding) => finding.file === dir)) {
      files.add(dir);
      for (const item of await this.deps.todoRepository.list({ scope: 'global', status: 'open' })) {
        if (!item.id.startsWith(SANDBOX_SETTINGS_TODO_ID_PREFIX)) continue;
        const file = pathOfItem(item);
        if (file !== null && path.dirname(file) === dir && file.endsWith('.json')) files.add(file);
      }
    }
    return [...files];
  }

  private async currentItem(file: string): Promise<Todo | undefined> {
    const prefix = idPrefixOf(file);
    // Newest first. An open item is the current one even beside a closed one of the same instant.
    const items = (await this.deps.todoRepository.list({ scope: 'global' })).filter((item) =>
      item.id.startsWith(prefix),
    );
    return items.find((item) => item.status === 'open') ?? items[0];
  }

  private async reportFile(file: string, report: SandboxSettingsReport): Promise<void> {
    const findings = report.findings.filter((finding) => finding.file === file);
    const found: Sections = {
      blocks: renderSection(findings.filter((finding) => finding.class === 'blocks')),
      weaker: renderSection(findings.filter((finding) => finding.class === 'weaker')),
    };
    const current = await this.currentItem(file);
    const action = decide(file, current, found, report.trigger);

    let written: Todo | null = null;
    if (action.kind === 'create') written = await this.create(file, action.body, findings, report);
    else if (action.kind === 'update') written = await this.deps.todoRepository.update(current!.id, { body: action.body });
    else if (action.kind === 'resolve') {
      written = await this.deps.todoRepository.resolve(current!.id, {
        text: SANDBOX_SETTINGS_RESOLVED_TEXT,
        resolvedByUserId: null,
      });
    }
    if (written) emitTodosUpdated(this.deps.broadcastToApp, written.sessionId);
  }

  private async create(
    file: string,
    body: string,
    findings: readonly SandboxSettingsFinding[],
    report: SandboxSettingsReport,
  ): Promise<Todo | null> {
    const creator = await this.creatorUserId(report.actingUserId);
    if (creator === null) {
      logger.warn({ file }, 'No user to create a settings TODO item as; nothing written');
      return null;
    }
    const isUserFile = findings.some((finding) => finding.layer === 'user');
    const isProjectFile =
      !isUserFile && findings.some((finding) => finding.layer === 'project' || finding.layer === 'project-local');

    let assigneeUserId: string | null = null;
    if (isUserFile) {
      assigneeUserId = (await this.deps.userRepository.findByUsername(report.username))?.id ?? null;
    } else if (isProjectFile) {
      const owner = report.sessionOwnerUserId;
      if (owner !== null && !this.deps.sharedAccountRegistry.isSharedUserId(owner)) {
        assigneeUserId = (await this.deps.userRepository.findById(owner))?.id ?? null;
      }
    }

    return this.deps.todoRepository.create({
      id: `${idPrefixOf(file)}${randomUUID()}`,
      kind: 'action',
      scope: 'global',
      title: `${TITLE_PREFIX}${toSettingsTextLine(file)}`.slice(0, MAX_TITLE_LENGTH),
      body,
      sessionId: isProjectFile ? report.sessionId : null,
      createdBy: { userId: creator },
      assigneeUserId,
    });
  }

  /** The acting user; without one, the only user of a single-user team. */
  private async creatorUserId(actingUserId: string | null): Promise<string | null> {
    if (actingUserId !== null) {
      const user = await this.deps.userRepository.findById(actingUserId);
      if (user) return user.id;
    }
    const users = await this.deps.userRepository.findAll();
    return users.length === 1 ? users[0].id : null;
  }
}
