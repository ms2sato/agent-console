import { shellEscape } from './elevation-args.js';

/**
 * Runtime flags for the Bun we start for a session.
 * `--no-install`: Bun does not fetch a missing package while running.
 */
export const SESSION_BUN_FLAGS = ['--no-install'] as const;

/** The shell command that runs the embedded-agent loop entry. */
export function buildEmbeddedAgentLoopCommand(
  bunPath: string,
  entryPath: string,
  args: readonly string[] = [],
): string {
  return [bunPath, ...SESSION_BUN_FLAGS, entryPath, ...args].map(shellEscape).join(' ');
}
