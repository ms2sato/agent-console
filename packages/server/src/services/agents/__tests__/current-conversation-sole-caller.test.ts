/**
 * Source checks: one module reads the CLI's session record, and the production
 * composition wires it.
 */
import { describe, it, expect } from 'bun:test';
import { readServerSourceFiles } from '../../../__tests__/utils/server-source-files.js';

const READER = 'services/claude-live-session.ts';
const SOLE_CALLER = 'services/agents/current-conversation.ts';

/** Whether the source imports the function itself; a type-only import cannot call it. */
function importsReader(text: string): boolean {
  const imports = text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*'[^']*claude-live-session\.js'/g);
  return [...imports].some(
    ([, typeOnly, names]) => !typeOnly && names!.split(',').some((name) => /^readLiveConversation\b/.test(name.trim())),
  );
}

describe('readLiveConversation callers', () => {
  it('has exactly one outside its own module', async () => {
    const files = await readServerSourceFiles([READER, 'services/conversation-carry-over.ts', 'services/conversion-trust-hold.ts']);

    const callers = files.filter((file) => file.path !== READER && importsReader(file.text)).map((file) => file.path);

    expect(callers).toEqual([SOLE_CALLER]);
  });

  it("passes the conversion's pause options on in the production composition", async () => {
    const files = await readServerSourceFiles(['app-context.ts']);

    expect(files.find((file) => file.path === 'app-context.ts')!.text).toContain(
      "sessionManager.pauseSession(sessionId, 'user', undefined, options)",
    );
  });

  it('is wired into the production composition', async () => {
    const files = await readServerSourceFiles(['app-context.ts']);

    expect(files.find((file) => file.path === 'app-context.ts')!.text).toContain('createCurrentConversationReader(');
  });
});
