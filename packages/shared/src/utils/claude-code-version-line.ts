/**
 * The one stderr line by which the embedded-agent loop tells the server which
 * Claude Code an activation found, shared by the writer (the loop) and the
 * reader (the server).
 */

export interface ClaudeCodeVersions {
  /** The version the bundled SDK declares. */
  declared: string;
  /** The version of the installed Claude Code. */
  found: string;
}

/**
 * Matches a whole line only, with bounded digit counts: stderr is written by a
 * process running as the account.
 */
const VERSION_LINE_PATTERN =
  /^Claude Code version: declared=(\d{1,5}\.\d{1,5}\.\d{1,5}) found=(\d{1,5}\.\d{1,5}\.\d{1,5})$/;

export function formatClaudeCodeVersionLine(declared: string, found: string): string {
  return `Claude Code version: declared=${declared} found=${found}`;
}

/** null unless `line` (without its newline) is exactly the version line. */
export function parseClaudeCodeVersionLine(line: string): ClaudeCodeVersions | null {
  const match = VERSION_LINE_PATTERN.exec(line);
  return match ? { declared: match[1], found: match[2] } : null;
}
