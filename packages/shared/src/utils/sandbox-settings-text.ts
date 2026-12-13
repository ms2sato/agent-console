/**
 * Text built from settings findings. Everything that comes from a settings
 * file (and every path) is made safe here before it reaches a terminal or a
 * TODO item.
 */
import type { SandboxSettingsFinding } from './embedded-agent-sandbox-settings.js';

/** Longest settings-derived value (an entry, a problem, a fix, a path) shown anywhere. */
export const SETTINGS_TEXT_MAX_LENGTH = 300;

const TRUNCATION_MARK = '...';

/** CSI and OSC sequences first, then any other two-character escape. */
const ANSI_ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b./g;
/** Control and format characters (bidirectional overrides included). */
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

/** One line without ANSI escapes or control characters, cut to {@link SETTINGS_TEXT_MAX_LENGTH}. */
export function toSettingsTextLine(value: string): string {
  const line = value
    .replace(ANSI_ESCAPES, '')
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
    .replace(UNPRINTABLE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (line.length <= SETTINGS_TEXT_MAX_LENGTH) return line;
  const head = line.slice(0, SETTINGS_TEXT_MAX_LENGTH - TRUNCATION_MARK.length);
  // A cut inside a surrogate pair leaves a lone high surrogate.
  return `${head.replace(/[\ud800-\udbff]$/, '')}${TRUNCATION_MARK}`;
}

const withoutFinalPeriods = (text: string): string => text.replace(/\.+$/, '');

/** A finding whose settings-derived text and paths are safe to print. */
export function toShownSettingsFinding(finding: SandboxSettingsFinding): SandboxSettingsFinding {
  return {
    ...finding,
    file: toSettingsTextLine(finding.file),
    problem: toSettingsTextLine(finding.problem),
    fix: toSettingsTextLine(finding.fix),
    ...(finding.key === undefined ? {} : { key: toSettingsTextLine(finding.key) }),
    ...(finding.entry === undefined ? {} : { entry: toSettingsTextLine(finding.entry) }),
  };
}

/**
 * The text of a refusal caused by settings, or `null` when no finding blocks
 * (the caller then keeps its fixed sentence).
 */
export function buildSandboxRefusalText(findings: readonly SandboxSettingsFinding[]): string | null {
  const first = findings.find((finding) => finding.class === 'blocks');
  if (!first) return null;
  const file = toSettingsTextLine(first.file);
  const effect = withoutFinalPeriods(toSettingsTextLine(first.effect));
  const cause = toSettingsTextLine(first.entry ?? '') || withoutFinalPeriods(toSettingsTextLine(first.problem));
  const fix = withoutFinalPeriods(toSettingsTextLine(first.fix));
  const more = findings.filter((finding) => finding.class !== 'info').length - 1;
  const rest = more > 0 ? ` ${more} more problem(s); run check_sandbox_settings for the full list.` : '';
  return `Refused: ${file} cannot be applied (${effect}: ${cause}). Fix: ${fix}.${rest}`;
}
