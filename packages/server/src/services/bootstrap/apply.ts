/**
 * Apply a loaded bootstrap config: make the listed repositories and inbound webhook endpoints exist.
 * Spec: docs/design/bootstrap-config.md (rules R1-R9).
 *
 * Nothing here updates an existing resource (R2). A failed entry is reported and skipped together
 * with what depends on it (R7). Under `dryRun` every decision is computed and nothing is written
 * (R8): the only reads are the ones the real run would make, including the secret file.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import * as v from 'valibot';
import type { Repository } from '@agent-console/shared';
import { CreateInboundWebhookEndpointRequestSchema, InboundWebhookSecretSchema } from '@agent-console/shared';
import { canonicalPath } from '../../lib/canonical-path.js';
import { assertOriginFetchRefspec, resolveGitDir } from '../../lib/git.js';
import { createLogger } from '../../lib/logger.js';
import { classifyRepositoryPath } from '../../lib/repository-path-status.js';
import type { BootstrapBindingRepository } from '../../repositories/bootstrap-binding-repository.js';
import type { InboundWebhookEndpointRepository } from '../../repositories/webhook-endpoint-repository.js';
import {
  loadBootstrapConfig,
  type BootstrapConfig,
  type BootstrapInboundWebhookEntry,
  type BootstrapRepositoryEntry,
} from './config.js';
import {
  buildBootstrapReport,
  logBootstrapReport,
  type BootstrapDecision,
  type BootstrapEntryResult,
  type BootstrapLogger,
  type BootstrapNotInConfig,
  type BootstrapReport,
} from './report.js';

const defaultLogger = createLogger('bootstrap');

/** The part of `RepositoryManager` the bootstrap uses. */
export interface BootstrapRepositoryPort {
  getRepository(id: string): Repository | undefined;
  getAllRepositories(): Repository[];
  registerRepository(repoPath: string): Promise<Repository>;
}

export type RepositoryPathProblem = 'missing' | 'inaccessible' | 'not-a-git-repository' | 'bare-missing-refspec';

export interface BootstrapDeps {
  repositories: BootstrapRepositoryPort;
  bindings: BootstrapBindingRepository;
  endpoints: InboundWebhookEndpointRepository;
  readTextFile: (filePath: string) => Promise<string>;
  /**
   * Read-only check of what `registerRepository` would refuse; null means the path is usable. A dry run
   * relies on it alone; a real run calls it only to explain a refused registration.
   */
  inspectRepositoryPath: (repoPath: string) => Promise<RepositoryPathProblem | null>;
  now: () => Date;
}

const PATH_PROBLEM_REASON: Record<RepositoryPathProblem, string> = {
  missing: 'path does not exist',
  inaccessible: 'path is not accessible',
  'not-a-git-repository': 'path is not a git repository',
  'bare-missing-refspec': 'bare repository has no remote.origin.fetch refspec',
};

type OpenFile = (filePath: string, flags: number) => Promise<Pick<import('node:fs/promises').FileHandle, 'stat' | 'readFile' | 'close'>>;

/**
 * The start-up's default reader, for the config file and every secret file. A FIFO or another
 * non-regular file would block the read forever and stop the start-up, so it is refused before reading.
 *
 * The path is opened once, with `O_NONBLOCK` (opening a FIFO that has no writer then returns at once
 * instead of waiting for one), the file type is read from the opened handle and the content is read
 * through that same handle, so the file that was checked is the file that is read: a path swapped for a
 * FIFO between a check and a read cannot block the start-up. The handle is closed on every path.
 *
 * @internal Exported for testing; `openFile` is the test seam for a handle that disagrees with its path.
 */
export async function readRegularTextFile(filePath: string, openFile: OpenFile = open): Promise<string> {
  const handle = await openFile(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'NOT_A_REGULAR_FILE' });
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    // A close that fails must not replace what the read produced (a text, or its own error).
    await handle.close().catch((error: unknown) => {
      defaultLogger.warn(
        { errorName: error instanceof Error ? error.name : 'unknown' },
        'Bootstrap: a file handle could not be closed',
      );
    });
  }
}

export async function inspectRepositoryPath(repoPath: string): Promise<RepositoryPathProblem | null> {
  const status = await classifyRepositoryPath(repoPath);
  if (status !== 'ok') return status;
  const resolved = await resolveGitDir(repoPath);
  if (resolved === null) return 'not-a-git-repository';
  if (resolved.bare && (await assertOriginFetchRefspec(repoPath)) === 'missing') return 'bare-missing-refspec';
  return null;
}

type RepositoryOutcome = BootstrapEntryResult & { kind: 'repository' };

function failure(kind: BootstrapEntryResult['kind'], key: string, reason: string): BootstrapEntryResult {
  return { kind, key, decision: 'failed', reason };
}

function unexpectedFailure(kind: BootstrapEntryResult['kind'], key: string, error: unknown): BootstrapEntryResult {
  const name = error instanceof Error ? error.name : 'unknown';
  return failure(kind, key, `unexpected error (${name})`);
}

async function findRegisteredByCanonicalPath(
  repositories: BootstrapRepositoryPort,
  canonical: string,
): Promise<Repository | undefined> {
  for (const repo of repositories.getAllRepositories()) {
    if ((await canonicalPath(repo.path)) === canonical) return repo;
  }
  return undefined;
}

async function applyRepository(
  entry: BootstrapRepositoryEntry,
  deps: BootstrapDeps,
  dryRun: boolean,
  claimedPaths: Map<string, string>,
): Promise<RepositoryOutcome> {
  const { key } = entry;
  const binding = await deps.bindings.find('repository', key);
  if (binding !== null && deps.repositories.getRepository(binding.resourceId) !== undefined) {
    return { kind: 'repository', key, decision: 'exists', resourceId: binding.resourceId };
  }
  // A binding whose resource is gone (R4) is handled like no binding, except for the decision name.
  const stale = binding !== null;

  const canonical = await canonicalPath(entry.path);
  const claimedBy = claimedPaths.get(canonical);
  if (claimedBy !== undefined) {
    return { ...failure('repository', key, `same path as repository "${claimedBy}"`), kind: 'repository' };
  }

  const registered = await findRegisteredByCanonicalPath(deps.repositories, canonical);
  if (registered !== undefined) {
    const holder = await deps.bindings.findByResource('repository', registered.id);
    if (holder !== null && holder.key !== key) {
      return { ...failure('repository', key, `already bound to repository "${holder.key}"`), kind: 'repository' };
    }
    claimedPaths.set(canonical, key);
    const decision = stale ? 'recreate' : 'adopt';
    if (dryRun) return { kind: 'repository', key, decision, resourceId: registered.id };
    try {
      if (stale) await deps.bindings.repoint('repository', key, registered.id);
      else await deps.bindings.create({ kind: 'repository', key, resourceId: registered.id, now: deps.now().toISOString() });
    } catch {
      return { ...failure('repository', key, 'binding could not be written'), kind: 'repository' };
    }
    return { kind: 'repository', key, decision, resourceId: registered.id };
  }

  // A dry run has only the inspector to validate with. A real run lets `registerRepository` validate in
  // its own order (it adds the safe.directory entry before reading the git directory, which the inspector
  // cannot do) and asks the inspector only to explain a refusal.
  if (dryRun) {
    const problem = await deps.inspectRepositoryPath(entry.path);
    if (problem !== null) {
      return { ...failure('repository', key, PATH_PROBLEM_REASON[problem]), kind: 'repository' };
    }
    claimedPaths.set(canonical, key);
    return { kind: 'repository', key, decision: stale ? 'recreate' : 'create' };
  }

  claimedPaths.set(canonical, key);
  const decision = stale ? 'recreate' : 'create';
  let created: Repository;
  try {
    created = await deps.repositories.registerRepository(entry.path);
  } catch (error) {
    // The error's message is never logged (R9); the name and the inspector's own wording are.
    const problem = await deps.inspectRepositoryPath(entry.path).catch(() => null);
    if (problem !== null) return { ...failure('repository', key, PATH_PROBLEM_REASON[problem]), kind: 'repository' };
    const name = error instanceof Error ? error.name : 'unknown';
    return { ...failure('repository', key, `registration refused (${name})`), kind: 'repository' };
  }
  try {
    if (stale) await deps.bindings.repoint('repository', key, created.id);
    else await deps.bindings.create({ kind: 'repository', key, resourceId: created.id, now: deps.now().toISOString() });
  } catch {
    // The repository is registered; the next start adopts it by its path and writes the binding.
    return {
      ...failure('repository', key, 'registered, but the binding could not be written'),
      kind: 'repository',
      resourceId: created.id,
    };
  }
  return { kind: 'repository', key, decision, resourceId: created.id };
}

/** Remove exactly one trailing line break (LF or CRLF) from the content of a secret file. */
function removeOneTrailingNewline(text: string): string {
  if (text.endsWith('\r\n')) return text.slice(0, -2);
  if (text.endsWith('\n')) return text.slice(0, -1);
  return text;
}

async function applyInboundWebhook(
  entry: BootstrapInboundWebhookEntry,
  parent: RepositoryOutcome | undefined,
  deps: BootstrapDeps,
  dryRun: boolean,
): Promise<BootstrapEntryResult> {
  const key = entry.id;
  if (parent === undefined || parent.decision === 'failed' || parent.decision === 'skipped') {
    return { kind: 'inboundWebhook', key, decision: 'skipped', reason: `repository "${entry.repository}" failed` };
  }

  // Presence only; the secrets of an existing endpoint are neither read nor kept.
  if ((await deps.endpoints.findWithSecretById(entry.id)) !== null) {
    return { kind: 'inboundWebhook', key, decision: 'exists' };
  }

  // The settings route's own schema decides label, instruction and Reply URL; there is no second validator.
  const fields = v.safeParse(CreateInboundWebhookEndpointRequestSchema, {
    label: entry.label,
    instructionText: entry.instruction,
    ...(entry.replyUrl !== undefined ? { replyUrl: entry.replyUrl } : {}),
  });
  if (!fields.success) return failure('inboundWebhook', key, fields.issues[0]!.message);

  let secretText: string;
  try {
    secretText = await deps.readTextFile(entry.secretFile);
  } catch {
    return failure('inboundWebhook', key, `secret file ${entry.secretFile} cannot be read`);
  }
  const secret = v.safeParse(InboundWebhookSecretSchema, removeOneTrailingNewline(secretText));
  if (!secret.success) {
    return failure('inboundWebhook', key, `secret file ${entry.secretFile}: ${secret.issues[0]!.message}`);
  }

  if (dryRun) return { kind: 'inboundWebhook', key, decision: 'create' };

  if (parent.resourceId === undefined) return failure('inboundWebhook', key, 'repository has no id');
  try {
    await deps.endpoints.create({
      id: entry.id,
      label: fields.output.label,
      repositoryId: parent.resourceId,
      instructionText: fields.output.instructionText,
      ...(fields.output.replyUrl !== undefined ? { replyUrl: fields.output.replyUrl } : {}),
      secret: secret.output,
      now: deps.now().toISOString(),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    return failure('inboundWebhook', key, `create refused (${name})`);
  }
  return { kind: 'inboundWebhook', key, decision: 'create' };
}

/** What the repositories pass decided for one key; the session pass reads it to find the repository id. */
export interface BootstrapRepositoryResult {
  decision: BootstrapDecision;
  /** The repository's id, absent when the entry failed or (in a dry run) would create the repository. */
  resourceId?: string;
}

/** Apply a config that already passed `loadBootstrapConfig`. Never throws for a bad entry. */
export async function applyBootstrapConfig(
  config: BootstrapConfig,
  deps: BootstrapDeps,
  dryRun: boolean,
  logger: BootstrapLogger = defaultLogger,
): Promise<{ report: BootstrapReport; repositories: Map<string, BootstrapRepositoryResult> }> {
  const entries: BootstrapEntryResult[] = [];
  const outcomes = new Map<string, RepositoryOutcome>();
  const claimedPaths = new Map<string, string>();

  for (const entry of config.repositories) {
    let outcome: RepositoryOutcome;
    try {
      outcome = await applyRepository(entry, deps, dryRun, claimedPaths);
    } catch (error) {
      outcome = { ...unexpectedFailure('repository', entry.key, error), kind: 'repository' };
    }
    outcomes.set(entry.key, outcome);
    entries.push(outcome);
  }

  for (const entry of config.inboundWebhooks) {
    try {
      entries.push(await applyInboundWebhook(entry, outcomes.get(entry.repository), deps, dryRun));
    } catch (error) {
      entries.push(unexpectedFailure('inboundWebhook', entry.id, error));
    }
  }

  const configured = new Set(config.repositories.map((r) => r.key));
  // The notices are an extra: when the listing fails the per-entry results and the start report still go out.
  let notInConfig: BootstrapNotInConfig[] = [];
  try {
    notInConfig = (await deps.bindings.list('repository'))
      .filter((b) => !configured.has(b.key))
      .map((b) => ({ kind: 'repository', key: b.key, resourceId: b.resourceId }));
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logger.warn({ errorName: name }, 'Bootstrap: removed-key notices unavailable');
  }

  const repositories = new Map<string, BootstrapRepositoryResult>();
  for (const [key, outcome] of outcomes) {
    repositories.set(key, {
      decision: outcome.decision,
      ...(outcome.resourceId !== undefined ? { resourceId: outcome.resourceId } : {}),
    });
  }
  return { report: buildBootstrapReport(dryRun, entries, notInConfig), repositories };
}

/** What the first pass hands to the session pass: the loaded config and the repository decisions. */
export interface BootstrapHandoff {
  config: BootstrapConfig;
  dryRun: boolean;
  repositories: Map<string, BootstrapRepositoryResult>;
}

export interface RunBootstrapOptions {
  /** `AGENT_CONSOLE_BOOTSTRAP_FILE`; undefined means the feature is off. */
  file: string | undefined;
  dryRun: boolean;
  repositories: BootstrapRepositoryPort;
  bindings: BootstrapBindingRepository;
  endpoints: InboundWebhookEndpointRepository;
  logger?: BootstrapLogger;
  readTextFile?: BootstrapDeps['readTextFile'];
  inspectRepositoryPath?: BootstrapDeps['inspectRepositoryPath'];
  now?: () => Date;
}

/**
 * The start-up entry for repositories and endpoints. No file configured: nothing runs and nothing is
 * logged. A config that fails as a whole logs one `Bootstrap: config rejected` error and applies
 * nothing (B2). Never throws.
 *
 * @returns what the session pass needs, or null when there is nothing to hand over (the feature is
 *   off, the config was rejected, or this pass failed unexpectedly).
 */
export async function runBootstrap(options: RunBootstrapOptions): Promise<BootstrapHandoff | null> {
  if (options.file === undefined) return null;
  const logger = options.logger ?? defaultLogger;
  try {
    const readTextFile = options.readTextFile ?? readRegularTextFile;
    const loaded = await loadBootstrapConfig(options.file, readTextFile);
    if (!loaded.ok) {
      logger.error({ reason: loaded.reason, dryRun: options.dryRun }, 'Bootstrap: config rejected');
      return null;
    }
    const { report, repositories } = await applyBootstrapConfig(
      loaded.config,
      {
        repositories: options.repositories,
        bindings: options.bindings,
        endpoints: options.endpoints,
        readTextFile,
        inspectRepositoryPath: options.inspectRepositoryPath ?? inspectRepositoryPath,
        now: options.now ?? (() => new Date()),
      },
      options.dryRun,
      logger,
    );
    logBootstrapReport(logger, report);
    return { config: loaded.config, dryRun: options.dryRun, repositories };
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logger.error({ errorName: name }, 'Bootstrap: failed unexpectedly');
    return null;
  }
}
