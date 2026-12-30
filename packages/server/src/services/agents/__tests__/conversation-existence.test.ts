import { describe, it, expect, mock } from 'bun:test';
import type { PtySpawnRequest } from '../../user-mode.js';
import { MockPty } from '../../../__tests__/utils/mock-pty.js';
import { SCRIPT_END_MARKER } from '../../claude-conversation-tip.js';
import type { runAsUser } from '../../privilege-elevation.js';
import { CLAUDE_CODE_AGENT_ID } from '../claude-code.js';
import {
  createConversationExistenceReader,
  type ConversationExistenceDeps,
  type ConversationExistenceQuestion,
} from '../conversation-existence.js';

const CONVERSATION_ID = 'conv-1';

const question: ConversationExistenceQuestion = {
  agentId: CLAUDE_CODE_AGENT_ID,
  sessionId: 'session-1',
  conversationId: CONVERSATION_ID,
  username: 'alice',
  cwd: '/wt/feature',
  repositoryEnvVars: { PROJECT: 'x' },
};

/** A shell that reaches its sentinel and, asked for the config directory, prints it. */
class ConfigDirPty extends MockPty {
  constructor(sentinel: string) {
    super(1, sentinel);
  }

  override write(data: string): void {
    super.write(data);
    const marker = /AC_CONFIG_[0-9a-f]+/.exec(data)?.[0];
    if (marker) {
      this.emitRaw(`${marker}_DIR:${Buffer.from('/home/alice/.claude').toString('base64')}:END\n`);
    } else if (data.includes('exit')) {
      queueMicrotask(() => void this.simulateExit(0));
    }
  }
}

/** Answers the reader's scripts: the named transcript is there, or nothing is. */
function transcripts(present: boolean): typeof runAsUser {
  return async (opts) => {
    const isLocate = opts.command.includes('AC_MATCH:');
    const match = present && isLocate ? `AC_MATCH:/home/alice/.claude/projects/-wt-feature/${CONVERSATION_ID}.jsonl\n` : '';
    return { stdout: `${match}${SCRIPT_END_MARKER}\n`, stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
  };
}

function reader(overrides: Partial<ConversationExistenceDeps> = {}) {
  const spawnPty = mock((request: PtySpawnRequest) => new ConfigDirPty(request.type === 'agent' ? request.sentinel! : ''));
  return { spawnPty, ask: createConversationExistenceReader({ spawnPty, runAsUserImpl: transcripts(false), ...overrides }) };
}

describe('createConversationExistenceReader', () => {
  it('answers exists when the transcript is there', async () => {
    const { ask } = reader({ runAsUserImpl: transcripts(true) });

    expect(await ask(question)).toBe('exists');
  });

  it('answers absent when the agent has no record of the conversation', async () => {
    const { ask, spawnPty } = reader();

    expect(await ask(question)).toBe('absent');
    expect(spawnPty.mock.calls[0]![0]).toMatchObject({ username: 'alice', cwd: '/wt/feature' });
  });

  it('answers unknown when the transcripts cannot be read', async () => {
    const { ask } = reader({
      runAsUserImpl: async () => ({ stdout: '', stderr: 'denied', exitCode: 3, timedOut: false, cwdFailed: false }),
    });

    expect(await ask(question)).toBe('unknown');
  });

  it('answers unknown when the configuration directory cannot be read', async () => {
    const { ask } = reader({
      spawnPty: () => {
        throw new Error('no terminal');
      },
    });

    expect(await ask(question)).toBe('unknown');
  });

  it('answers unknown when reading the transcripts throws', async () => {
    const { ask } = reader({
      runAsUserImpl: async () => {
        throw new Error('boom');
      },
    });

    expect(await ask(question)).toBe('unknown');
  });

  it('answers unknown when the whole question takes longer than its bound', async () => {
    const { ask } = reader({ timeoutMs: 20, runAsUserImpl: () => new Promise(() => {}) });

    expect(await ask(question)).toBe('unknown');
  });

  it('answers unknown for any other agent, without reading anything', async () => {
    const { ask, spawnPty } = reader();

    expect(await ask({ ...question, agentId: 'my-claude-based-agent' })).toBe('unknown');
    expect(spawnPty).not.toHaveBeenCalled();
  });
});
