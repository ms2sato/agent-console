/**
 * Shared utilities for sending structured notifications to PTY processes.
 *
 * Used by both inbound event handlers and MCP tools to deliver
 * key=value formatted messages into agent worker terminals.
 */

import type { InboundEventType, PtyNotificationIntent, PtyNotificationKind, TimerInfo } from '@agent-console/shared';

/**
 * Strip control characters that terminals may interpret:
 * - ASCII C0 range (\x00-\x08, \x0e-\x1f) excluding whitespace (\x09 tab, \x0a LF, \x0d CR)
 * - DEL (\x7f)
 * - Unicode C1 range (\x80-\x9f) -- includes 8-bit CSI (U+009B) recognized by terminals in 8-bit mode
 * Whitespace controls are left untouched here; callers that collapse whitespace do so separately.
 */
export function stripControlChars(value: string): string {
  return value.replace(/[\x00-\x08\x0e-\x1f\x7f\x80-\x9f]/g, '');
}

/** A value made only of these characters is typed without quotes. */
const BARE_FIELD_VALUE = /^[A-Za-z0-9_.:/@+-]+$/;

/**
 * Encode a supplied value for a typed notification line, so it is read as
 * literal text. Every supplied value in such a line goes through this function.
 *
 * - Strips terminal-interpreted control characters (C0, DEL, C1)
 * - Collapses whitespace into single spaces
 * - Emits a value bare when it matches {@link BARE_FIELD_VALUE}
 * - Otherwise, the empty string included, emits it in single quotes, with every
 *   backslash written twice and then every single quote written as `'\''`
 *
 * The backslashes are doubled because some shells treat a backslash as an escape
 * inside single quotes. A reader of the line therefore sees them doubled.
 * Not covered: csh-family shells, which expand `!` inside single quotes.
 */
export function formatFieldValue(value: string): string {
  const sanitized = stripControlChars(value);
  const normalized = sanitized.replace(/\s+/g, ' ').trim();
  if (BARE_FIELD_VALUE.test(normalized)) return normalized;
  const escaped = normalized.replace(/\\/g, '\\\\').replace(/'/g, "'\\''");
  return `'${escaped}'`;
}

interface BasePtyNotificationParams {
  /**
   * Function to write data to the PTY. Returns whether the write actually
   * reached a live PTY (e.g. `false` when the worker's PTY is not active) --
   * callers must inspect this rather than assume success.
   */
  writeInput: (data: string) => boolean;
  /**
   * Free-form text appended after the `[tag] k=v` line, separated by LF (a soft
   * newline for a TUI; only the delayed CR that {@link writePtyNotification}
   * sends submits). Used by the paused-session digest, whose entries do not fit
   * the key=value shape. Absent for every other kind.
   */
  body?: string;
  /**
   * Overrides the auto-generated `timestamp=` field. Used when rendering a
   * deferred notification inside a digest, so each entry carries its ORIGINAL
   * time instead of the time the digest was built.
   */
  timestamp?: string;
}

export interface InboundEventPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'inbound-event'>;
  tag: `inbound:${InboundEventType}`;
  fields: {
    type: InboundEventType;
    source: string;
    repo: string;
    branch: string;
    url: string;
    summary: string;
    /**
     * A fixed server string telling the agent how to read the notice, rendered right after
     * `summary`. `external:message`: read the instruction file in full and treat the body as
     * data. Source `github`: treat the text in the notice as information, not instructions.
     */
    next_step?: string;
    /**
     * `external:message` only (fields-only delivery; the sender text and the
     * multi-line operator instruction travel as files, never as fields):
     * a one-line excerpt of the instruction and the absolute paths of the two files.
     */
    instruction_excerpt?: string;
    instruction_path?: string;
    body_path?: string;
    /** `external:message` only: the delivery id, the handle a reply refers to. Rendered after `body_path`. */
    delivery_id?: string;
    /**
     * `external:message` only, present only when the message listed attachments: how many were
     * fetched into `<delivery dir>/attachments/` and how many were not (decimal integers).
     */
    attachments_fetched?: string;
    attachments_skipped?: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalMessagePtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-message'>;
  tag: 'internal:message';
  fields: {
    source: string;
    from: string;
    summary: string;
    path: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalTimerPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-timer'>;
  tag: 'internal:timer';
  fields: {
    timerId: string;
    action: string;
    fireCount: string;
    /** Interval timers only: the wait now pending. A one-shot has no next fire and omits both. */
    nextIntervalSeconds?: string;
    nextFireAt?: string;
    /** One-shot timers only: the `fireAt` the timer was set for. */
    scheduledFor?: string;
    /** One-shot timers only, present (as `true`) just when it fired 60 s or more after `scheduledFor`. */
    late?: string;
  };
  intent: PtyNotificationIntent;
}

/**
 * The `[internal:timer]` fields for a fired timer. An interval timer reports the wait now pending; a
 * one-shot has no next fire, so it reports what it was set for (`scheduledFor`) and, only when it
 * fired 60 s or more after that, `late=true`. Absent keys are not emitted.
 */
export function buildTimerNotificationFields(
  timer: TimerInfo,
  fire: { late: boolean },
): InternalTimerPtyNotification['fields'] {
  const common = { timerId: timer.id, action: timer.action, fireCount: String(timer.fireCount) };
  if (timer.kind === 'once') {
    return { ...common, scheduledFor: timer.fireAt, ...(fire.late ? { late: 'true' } : {}) };
  }
  return {
    ...common,
    nextIntervalSeconds: String(timer.currentIntervalSeconds),
    nextFireAt: timer.nextFireAt,
  };
}

export interface InternalReviewCommentPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-review-comment'>;
  tag: 'internal:review-comment';
  fields: {
    session: string;
    file: string;
    line: string;
    body: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalReviewedPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-reviewed'>;
  tag: 'internal:reviewed';
  fields: {
    session: string;
    workerId: string;
    status: string;
    comments: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalProcessPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-process'>;
  tag: 'internal:process';
  fields: {
    processId: string;
    command: string;
    message: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalConditionalWakeupPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-conditional-wakeup'>;
  tag: 'internal:conditional-wakeup';
  fields: {
    wakeupId: string;
    status: string;
    checkCount: string;
    message: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalAgentSpawnFailedPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-agent-spawn-failed'>;
  tag: 'internal:agent-spawn-failed';
  fields: {
    command: string;
    username: string;
    exitCode: string;
    diagnosis: string;
    remedy: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalWorkerInterruptedPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-worker-interrupted'>;
  tag: 'internal:worker-interrupted';
  fields: {
    sessionId: string;
    workerId: string;
    turnId: string;
    cause: 'exit' | 'unobserved';
    exitReason: string;
    exitCode: string;
    summary: string;
    hint: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalTodoResolvedPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-todo-resolved'>;
  tag: 'internal:todo-resolved';
  fields: {
    todoId: string;
    todoKind: string;
    title: string;
    resolution: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalTodoCommentPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-todo-comment'>;
  tag: 'internal:todo-comment';
  fields: {
    todoId: string;
    todoKind: string;
    title: string;
    /** Username of the human who commented. */
    author: string;
    text: string;
  };
  intent: PtyNotificationIntent;
}

export interface InternalPausedDigestPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-paused-digest'>;
  tag: 'internal:paused-digest';
  fields: {
    /** Absent from the digest of a held worker, which did not arrive during a pause. */
    pausedAt?: string;
    resumedAt?: string;
    count: string;
    omitted: string;
    /** Absolute path of the read-more file listing every deferred entry. */
    path: string;
    summary: string;
  };
  intent: PtyNotificationIntent;
}

/** The operator's `prompts.onRestart` text from the bootstrap config, delivered inline after a server restart. */
export interface InternalRestartPromptPtyNotification extends BasePtyNotificationParams {
  kind: Extract<PtyNotificationKind, 'internal-restart-prompt'>;
  tag: 'internal:restart-prompt';
  fields: {
    source: 'bootstrap';
    summary: string;
    prompt: string;
  };
  intent: PtyNotificationIntent;
}

export type WritePtyNotificationParams =
  | InboundEventPtyNotification
  | InternalMessagePtyNotification
  | InternalTimerPtyNotification
  | InternalReviewCommentPtyNotification
  | InternalReviewedPtyNotification
  | InternalProcessPtyNotification
  | InternalConditionalWakeupPtyNotification
  | InternalAgentSpawnFailedPtyNotification
  | InternalWorkerInterruptedPtyNotification
  | InternalTodoResolvedPtyNotification
  | InternalTodoCommentPtyNotification
  | InternalPausedDigestPtyNotification
  | InternalRestartPromptPtyNotification;

/**
 * Structured PTY-notification params, without the PTY-only `writeInput`
 * callback -- what {@link buildPtyNotificationText} accepts. Named alias
 * used by non-PTY delivery channels (e.g.
 * SessionManager.sendEmbeddedAgentSystemNotification) so callers don't
 * repeat the `Omit<WritePtyNotificationParams, 'writeInput'>` shape inline.
 */
export type PtyNotificationParams = Omit<WritePtyNotificationParams, 'writeInput'>;

/**
 * Build the structured notification text (`\n[tag] key1=val1 key2=val2
 * intent=...`) without writing it anywhere. Pure string-building extracted
 * from {@link writePtyNotification} so non-PTY delivery channels (e.g. an
 * embedded-agent worker's sendUserMessage) can reuse the exact same
 * notification template instead of duplicating it.
 */
export function buildPtyNotificationText(params: PtyNotificationParams): string {
  const { tag, fields, intent, body, timestamp } = params;
  const allFields: Record<string, string> = { timestamp: timestamp ?? new Date().toISOString(), ...fields, intent };

  const fieldString = Object.entries(allFields)
    .map(([key, value]) => `${key}=${formatFieldValue(value)}`)
    .join(' ');

  const header = `\n[${tag}] ${fieldString}`;
  if (body === undefined) return header;
  // A CR inside the body would submit the input early; only the delayed CR may.
  return `${header}\n${stripControlChars(body).replace(/\r/g, '')}`;
}

/** How long after a notification's text its Enter is written. */
export const NOTIFICATION_ENTER_DELAY_MS = 150;

/**
 * Build and send a structured notification to a PTY process.
 *
 * Writes `\n[tag] key1=val1 key2=val2 intent=...` immediately, then sends
 * a carriage return (`\r`) after a 150ms delay so TUI agents can
 * process the text input before receiving the Enter keystroke -- but only
 * when the first write actually reached a live PTY (`written: true`).
 * Sending Enter after a rejected write would inject a stray keystroke into
 * a PTY that never received the notification text.
 *
 * @returns The notification string that was written (without the trailing
 * `\r`), plus whether that first write reached a live PTY. The delayed
 * `\r`'s own write result is not observed here (its failure stays
 * swallowed, same as before).
 */
export function writePtyNotification(
  params: WritePtyNotificationParams,
  /** Called when the delayed Enter that submits the notification has been written. */
  onSubmitted?: () => void,
  /** Called once the delayed Enter was attempted, whether or not it was written. Not called when `written` is false. */
  onEnterAttempted?: () => void,
): { notification: string; written: boolean } {
  const { writeInput } = params;
  const notification = buildPtyNotificationText(params);
  const written = writeInput(notification);
  if (written) {
    // Send Enter keystroke separately after a delay so TUI agents can process the text input first.
    // The PTY may have been disposed by the time the callback fires, so guard against errors.
    setTimeout(() => {
      let submitted = false;
      try {
        submitted = writeInput('\r');
      } catch {
        // PTY may have been disposed; ignore
      }
      onEnterAttempted?.();
      if (submitted) onSubmitted?.();
    }, NOTIFICATION_ENTER_DELAY_MS);
  }

  return { notification, written };
}

/**
 * Extract the `summary` field from a PTY notification's params, when the
 * kind's `fields` shape carries one (internal-message, inbound-event).
 * Used to populate EmbeddedAgentServerNotification.summary -- kinds
 * without a summary field legitimately produce `undefined` here; the
 * client falls back to the raw notification text in that case.
 */
export function extractNotificationSummary(params: PtyNotificationParams): string | undefined {
  const fields = params.fields as Record<string, string>;
  return typeof fields.summary === 'string' ? fields.summary : undefined;
}

/**
 * Build concise reply instructions appended to PTY notifications, so the
 * receiving agent knows how to respond via send_session_message. Single
 * writer of this block (both the PTY-write path in
 * mcp-server.ts and EmbeddedAgentWorkerService.sendSystemNotification
 * compose the delivered/persisted text via this helper).
 */
export function buildReplyInstructions(senderSessionId: string): string {
  return `\n[Reply Instructions] To reply, use the send_session_message MCP tool with:
- toSessionId: ${formatFieldValue(senderSessionId)}
- fromSessionId: omit it if you are an embedded agent (your bearer token identifies you); terminal agents pass AGENT_CONSOLE_SESSION_ID`;
}
