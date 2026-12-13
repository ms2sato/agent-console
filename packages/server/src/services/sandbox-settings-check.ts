/**
 * When settings are checked: joins the reader (`embedded-agent-sandbox-config`)
 * to the TODO writer (`sandbox-settings-notifier`). See the "When the check
 * runs" part of `docs/design/embedded-agent-os-sandbox.md`.
 *
 * Every automatic check is deliberately NOT awaited by the operation that
 * triggered it, and can neither fail nor delay it: the work is detached here,
 * its failure is logged, and {@link SandboxSettingsCheck.settled} tells when
 * all of it has finished. Its reads are bounded by the reader's one timeout.
 */
import type { SandboxSettingsFinding } from '@agent-console/shared';
import {
  inspectEmbeddedAgentSandboxConfig,
  type EmbeddedAgentSandboxInspection,
} from './embedded-agent-sandbox-config.js';
import type { SandboxSettingsCheckTrigger, SandboxSettingsNotifier } from './sandbox-settings-notifier.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('sandbox-settings-check');

/** Whose settings a check is about, and on whose behalf it ran. */
export interface SandboxSettingsSubject {
  /** The OS account whose settings are checked. */
  username: string;
  sessionId: string | null;
  sessionOwnerUserId: string | null;
  /** The user whose action ran the check. */
  actingUserId: string | null;
}

/** The subject of a check that one session triggered. */
export function sessionSettingsSubject(
  session: { id: string; createdBy?: string; initiatedBy?: string },
  username: string,
): SandboxSettingsSubject {
  return {
    username,
    sessionId: session.id,
    sessionOwnerUserId: session.createdBy ?? null,
    actingUserId: session.initiatedBy ?? session.createdBy ?? null,
  };
}

type Deferred<T> = T | (() => Promise<T>);

const resolveDeferred = async <T extends object>(value: Deferred<T>): Promise<T> =>
  typeof value === 'function' ? (value as () => Promise<T>)() : value;

export interface SandboxSettingsCheckDeps {
  notifier: Pick<SandboxSettingsNotifier, 'report'>;
  /** Test seam: the settings reader. */
  inspect?: typeof inspectEmbeddedAgentSandboxConfig;
}

export class SandboxSettingsCheck {
  private readonly pending = new Set<Promise<void>>();
  private readonly inspect: typeof inspectEmbeddedAgentSandboxConfig;

  constructor(private readonly deps: SandboxSettingsCheckDeps) {
    this.inspect = deps.inspect ?? inspectEmbeddedAgentSandboxConfig;
  }

  /**
   * Reads the settings and brings the TODO items up to date, in the
   * background. Without a `projectPath` only the managed and user layers are
   * looked at.
   */
  checkInBackground(
    trigger: SandboxSettingsCheckTrigger,
    target: Deferred<{ subject: SandboxSettingsSubject; projectPath?: string }>,
  ): void {
    this.detach(async () => {
      const { subject, projectPath } = await resolveDeferred(target);
      await this.check(trigger, subject, projectPath);
    });
  }

  /** Records an inspection the caller already made; nothing is read again. */
  reportInspection(
    trigger: SandboxSettingsCheckTrigger,
    subject: SandboxSettingsSubject,
    inspection: EmbeddedAgentSandboxInspection,
  ): void {
    this.detach(() =>
      this.deps.notifier.report({
        ...subject,
        trigger,
        findings: inspection.findings,
        checkedFiles: inspection.checkedFiles,
        managedSettingsDropInDir: inspection.managedSettingsDropInDir,
      }),
    );
  }

  /** Records the findings a refusal was made for. Only the files they name are looked at. */
  reportRefusal(
    trigger: SandboxSettingsCheckTrigger,
    subject: Deferred<SandboxSettingsSubject>,
    findings: readonly SandboxSettingsFinding[],
  ): void {
    this.detach(async () => {
      await this.deps.notifier.report({
        ...(await resolveDeferred(subject)),
        trigger,
        findings,
        checkedFiles: [...new Set(findings.map((finding) => finding.file))],
      });
    });
  }

  /** The awaited form, for an on-demand check: returns every finding. */
  async check(
    trigger: SandboxSettingsCheckTrigger,
    subject: SandboxSettingsSubject,
    projectPath: string | undefined,
  ): Promise<SandboxSettingsFinding[]> {
    const inspection = await this.inspect({
      username: subject.username,
      projectPath,
      sessionId: subject.sessionId,
    });
    await this.deps.notifier.report({
      ...subject,
      trigger,
      findings: inspection.findings,
      checkedFiles: inspection.checkedFiles,
      managedSettingsDropInDir: inspection.managedSettingsDropInDir,
    });
    return inspection.findings;
  }

  /** Resolves once no background check is left. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
  }

  private detach(work: () => Promise<void>): void {
    const running: Promise<void> = Promise.resolve()
      .then(work)
      .catch((err) => {
        logger.error({ err }, 'A settings check failed');
      })
      .finally(() => this.pending.delete(running));
    this.pending.add(running);
  }
}
