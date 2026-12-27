import { SESSION_BUN_FLAGS } from '@agent-console/shared';
import { shellEscape } from './elevation-args.js';

/** The shell command that runs the embedded-agent loop entry. */
export function buildEmbeddedAgentLoopCommand(
  bunPath: string,
  entryPath: string,
  args: readonly string[] = [],
): string {
  return [bunPath, ...SESSION_BUN_FLAGS, entryPath, ...args].map(shellEscape).join(' ');
}
