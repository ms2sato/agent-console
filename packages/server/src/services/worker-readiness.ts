/**
 * When an agent terminal is ready to take typed text. This is the only place that knows the rule
 * (docs/design/session-pause-resume.md, "Readiness gate"). The outer cap is the caller's.
 */

export interface ReadinessRule {
  /** Fast path: at least this many bytes since the command was typed, then `settleMs` of quiet. */
  minOutputBytes: number;
  settleMs: number;
  /** Quiet path: this long without output is ready, whatever the byte count. */
  quietUnderFloorMs: number;
}

export interface ReadinessInputs {
  /** When the start command was typed into the login shell; null until then. */
  injectedAt: number | null;
  /** Latest output chunk since then; null when there was none. */
  lastOutputAt: number | null;
  /** Bytes of output since the command was typed. */
  outputBytes: number;
  now: number;
  config: ReadinessRule;
}

/**
 * How long until the terminal is ready if it stays quiet: `0` = ready now, `null` = the command has
 * not been typed, so no amount of waiting makes it ready. Any new output chunk changes the answer.
 */
export function msUntilReady({ injectedAt, lastOutputAt, outputBytes, now, config }: ReadinessInputs): number | null {
  if (injectedAt === null) return null;
  const { minOutputBytes, settleMs, quietUnderFloorMs } = config;
  const requiredQuietMs = outputBytes >= minOutputBytes ? Math.min(settleMs, quietUnderFloorMs) : quietUnderFloorMs;
  return Math.max(0, (lastOutputAt ?? injectedAt) + requiredQuietMs - now);
}

/** The byte counts to report when a ready terminal is under the floor (the quiet path decided); else null. */
export function underFloor(outputBytes: number, config: ReadinessRule): { outputBytes: number; minOutputBytes: number } | null {
  return outputBytes < config.minOutputBytes ? { outputBytes, minOutputBytes: config.minOutputBytes } : null;
}
