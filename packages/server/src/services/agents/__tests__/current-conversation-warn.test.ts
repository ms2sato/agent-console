import { describe, it, expect, mock } from 'bun:test';
import type { runAsUser } from '../../privilege-elevation.js';
import { CLAUDE_CODE_AGENT_ID } from '../claude-code.js';
import { createCurrentConversationReader } from '../current-conversation.js';

describe('createCurrentConversationReader: warnings', () => {
  it("asks the question's shouldWarn about a failed record read", async () => {
    const shouldWarn = mock((_reason: string) => false);
    const ask = createCurrentConversationReader({
      spawnPty: () => {
        throw new Error('the configuration directory is already known');
      },
      runAsUserImpl: async (): ReturnType<typeof runAsUser> => ({
        stdout: '',
        stderr: '',
        exitCode: 1,
        timedOut: false,
        cwdFailed: false,
      }),
    });

    const answer = await ask({
      agentId: CLAUDE_CODE_AGENT_ID,
      sessionId: 'session-1',
      username: 'alice',
      cwd: '/wt/feature',
      ptyPid: 4000,
      repositoryEnvVars: {},
      worker: { claudeConfigDir: '/home/alice/.claude' },
      shouldWarn,
    });

    expect(answer).toEqual({ kind: 'unknown', reason: 'unreadable', detail: 'exit code 1' });
    expect(shouldWarn).toHaveBeenCalledWith('exit code 1');
  });
});
