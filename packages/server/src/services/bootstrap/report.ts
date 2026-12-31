/**
 * The bootstrap report: what each entry decided, as log lines.
 *
 * Rule R9: a line carries keys, ids, kinds, decisions, counts and fixed reasons. Never the file's
 * content, an instruction, a Reply URL or a secret. The one path a line may name is a secret file's,
 * and only inside a failure reason.
 */

export interface BootstrapLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export type BootstrapEntryKind = 'repository' | 'inboundWebhook' | 'session' | 'timer';

export const BOOTSTRAP_DECISIONS = ['exists', 'create', 'adopt', 'recreate', 'failed', 'skipped', 'deferred'] as const;
export type BootstrapDecision = (typeof BOOTSTRAP_DECISIONS)[number];

export interface BootstrapEntryResult {
  kind: BootstrapEntryKind;
  key: string;
  decision: BootstrapDecision;
  /** Id of the resource the entry ended on (or would end on), when there is one. */
  resourceId?: string;
  /** A re-created session that was attached to its old, still existing branch instead of a new one. */
  branchReused?: boolean;
  /** A re-created session that was started on its old, still existing worktree. */
  worktreeReused?: boolean;
  /** The entry's session was made, but its Orchestrator mark could not be applied (not retried). */
  orchestratorMarkFailed?: boolean;
  /** The entry's session was made, but its embedded agent could not be started (not retried). */
  embeddedActivationFailed?: boolean;
  /** The running session's worker took the restart prompt. */
  restartPromptSent?: boolean;
  /** The restart prompt is recorded and delivered later (the session or its worker could not take it yet). */
  restartPromptQueued?: boolean;
  /** The entry has a restart prompt, but its session is not running, so nothing was written. */
  restartPromptSkipped?: boolean;
  /** The restart prompt of the running session could not be handed over (not retried). */
  restartPromptFailed?: boolean;
  /** A child session's link to a deleted parent was written to the parent's current session. */
  parentLinkUpdated?: boolean;
  /** Dry run: the child's link names a deleted session, so a real run would write it. */
  parentLinkWouldChange?: boolean;
  /** The deleted session the child's link named. */
  previousParentSessionId?: string;
  /** The session the link now names (unknown in a dry run whose parent would be created). */
  parentSessionId?: string;
  /** The child's link could not be checked or written; the next start tries again. */
  parentLinkFailed?: boolean;
  /** The link was written, but the message telling the child could not be sent (not retried). */
  parentMessageFailed?: boolean;
  /** Why an entry failed, was skipped or was deferred. A fixed phrase; see the module comment. */
  reason?: string;
}

/** A binding whose key is no longer in the config (rule R5). */
export interface BootstrapNotInConfig {
  kind: 'repository' | 'session' | 'timer';
  key: string;
  resourceId: string;
}

export interface BootstrapReport {
  dryRun: boolean;
  entries: BootstrapEntryResult[];
  notInConfig: BootstrapNotInConfig[];
  counts: Record<BootstrapDecision, number>;
}

export function buildBootstrapReport(
  dryRun: boolean,
  entries: BootstrapEntryResult[],
  notInConfig: BootstrapNotInConfig[],
): BootstrapReport {
  const counts = Object.fromEntries(BOOTSTRAP_DECISIONS.map((d) => [d, 0])) as Record<BootstrapDecision, number>;
  for (const entry of entries) counts[entry.decision] += 1;
  return { dryRun, entries, notInConfig, counts };
}

function logEntry(logger: BootstrapLogger, dryRun: boolean, entry: BootstrapEntryResult): void {
  const fields = {
    kind: entry.kind,
    key: entry.key,
    ...(entry.resourceId !== undefined ? { resourceId: entry.resourceId } : {}),
    ...(entry.branchReused === true ? { branchReused: true } : {}),
    ...(entry.worktreeReused === true ? { worktreeReused: true } : {}),
    ...(entry.orchestratorMarkFailed === true ? { orchestratorMarkFailed: true } : {}),
    ...(entry.embeddedActivationFailed === true ? { embeddedActivationFailed: true } : {}),
    ...(entry.restartPromptSent === true ? { restartPromptSent: true } : {}),
    ...(entry.restartPromptQueued === true ? { restartPromptQueued: true } : {}),
    ...(entry.restartPromptSkipped === true ? { restartPromptSkipped: true } : {}),
    ...(entry.restartPromptFailed === true ? { restartPromptFailed: true } : {}),
    ...(entry.parentLinkUpdated === true ? { parentLinkUpdated: true } : {}),
    ...(entry.parentLinkWouldChange === true ? { parentLinkWouldChange: true } : {}),
    ...(entry.previousParentSessionId !== undefined ? { previousParentSessionId: entry.previousParentSessionId } : {}),
    ...(entry.parentSessionId !== undefined ? { parentSessionId: entry.parentSessionId } : {}),
    ...(entry.parentLinkFailed === true ? { parentLinkFailed: true } : {}),
    ...(entry.parentMessageFailed === true ? { parentMessageFailed: true } : {}),
  };
  switch (entry.decision) {
    case 'exists':
      logger.info(fields, 'Bootstrap: exists');
      return;
    case 'create':
      logger.info(fields, dryRun ? 'Bootstrap: would create' : 'Bootstrap: created');
      return;
    case 'adopt':
      logger.info(fields, dryRun ? 'Bootstrap: would adopt' : 'Bootstrap: adopted');
      return;
    case 'recreate':
      // R4: a binding whose resource is gone is the one decision that is a warning by itself.
      logger.warn(fields, dryRun ? 'Bootstrap: would recreate' : 'Bootstrap: recreated');
      return;
    case 'failed':
      logger.error({ ...fields, reason: entry.reason }, 'Bootstrap: entry failed');
      return;
    case 'skipped':
      logger.warn({ ...fields, reason: entry.reason }, 'Bootstrap: entry skipped');
      return;
    case 'deferred':
      // Something to wait out (a paused parent, a paused session), not a defect: info, not warn.
      logger.info({ ...fields, reason: entry.reason }, 'Bootstrap: entry deferred');
      return;
    default: {
      const _exhaustive: never = entry.decision;
      throw new Error(`Unhandled bootstrap decision: ${String(_exhaustive)}`);
    }
  }
}

export const START_REPORT_MESSAGE = 'Bootstrap: start report';
export const SESSIONS_REPORT_MESSAGE = 'Bootstrap: sessions report';

/** One line per entry, one info line per R5 binding, then the report line (`message`). */
export function logBootstrapReport(
  logger: BootstrapLogger,
  report: BootstrapReport,
  message: string = START_REPORT_MESSAGE,
): void {
  for (const entry of report.entries) logEntry(logger, report.dryRun, entry);
  for (const item of report.notInConfig) {
    logger.info(
      { kind: item.kind, key: item.key, resourceId: item.resourceId },
      'Bootstrap: bound but no longer in the config, left as is',
    );
  }
  logger.info(
    {
      dryRun: report.dryRun,
      counts: report.counts,
      notInConfig: report.notInConfig.length,
      entries: report.entries.map((e) => ({ kind: e.kind, key: e.key, decision: e.decision })),
    },
    message,
  );
}
