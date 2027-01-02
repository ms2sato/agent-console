import { describe, it, expect, mock } from 'bun:test';
import type { PtySpawnRequest } from '../../user-mode.js';
import { MockPty } from '../../../__tests__/utils/mock-pty.js';
import { SCRIPT_END_MARKER } from '../../claude-conversation-tip.js';
import type { runAsUser } from '../../privilege-elevation.js';
import { CLAUDE_CODE_AGENT_ID } from '../claude-code.js';
import {
  createCurrentConversationReader,
  readClaudeConversationRecord,
  unsupportedCurrentConversation,
  type CurrentConversationQuestion,
} from '../current-conversation.js';

const PTY_PID = 4000;
const CLI_PID = 4321;
const HOME = '/home/alice/.claude';
const CWD = '/wt/feature';

function question(overrides: Partial<CurrentConversationQuestion> = {}): CurrentConversationQuestion {
  return {
    agentId: CLAUDE_CODE_AGENT_ID,
    sessionId: 'session-1',
    username: 'alice',
    cwd: CWD,
    ptyPid: PTY_PID,
    repositoryEnvVars: { PROJECT: 'x' },
    worker: {},
    ...overrides,
  };
}

/** A shell that reaches its sentinel and, asked for the config directory, prints it. */
class ConfigDirPty extends MockPty {
  constructor(sentinel: string) {
    super(1, sentinel);
  }

  override write(data: string): void {
    super.write(data);
    const marker = /AC_CONFIG_[0-9a-f]+/.exec(data)?.[0];
    if (marker) {
      this.emitRaw(`${marker}_DIR:${Buffer.from(HOME).toString('base64')}:END\n`);
    } else if (data.includes('exit')) {
      queueMicrotask(() => void this.simulateExit(0));
    }
  }
}

interface RecordOutput {
  home?: string;
  expected?: string;
  dialogOpen?: boolean;
  noRecord?: boolean;
}

/** What the record script prints for one CLI below the PTY root. */
function recordOutput({ home = HOME, expected = HOME, dialogOpen = false, noRecord = false }: RecordOutput = {}): string {
  const record = {
    pid: CLI_PID,
    sessionId: 'live-conv',
    cwd: CWD,
    procStart: '777',
    kind: 'interactive',
    ...(dialogOpen ? { status: 'waiting', waitingFor: 'dialog open' } : { status: 'idle' }),
  };
  const found = noRecord ? [] : [`AC_HOME:${home}`, `AC_PROC:${CLI_PID}:777:${CLI_PID},`, `AC_RECORD:${JSON.stringify(record)}`];
  return [`AC_EXPECTED:${expected}`, ...found, `AC_CWD:${CWD}`, SCRIPT_END_MARKER, ''].join('\n');
}

const answering = (stdout: string, exitCode = 0) =>
  mock<typeof runAsUser>(async () => ({ stdout, stderr: '', exitCode, timedOut: false, cwdFailed: false }));

function reader(runAsUserImpl: typeof runAsUser = answering(recordOutput()), timeoutMs?: number) {
  const spawnPty = mock((request: PtySpawnRequest) => new ConfigDirPty(request.type === 'agent' ? request.sentinel! : ''));
  return { spawnPty, ask: createCurrentConversationReader({ spawnPty, runAsUserImpl, timeoutMs }) };
}

describe('createCurrentConversationReader', () => {
  it('answers known with the conversation and process of the running CLI', async () => {
    const { ask } = reader();

    expect(await ask(question())).toEqual({ kind: 'known', id: 'live-conv', process: `${CLI_PID}:777` });
  });

  it('answers unsupported for another agent, spawning and running nothing', async () => {
    const runAsUserImpl = answering(recordOutput());
    const { ask, spawnPty } = reader(runAsUserImpl);

    expect(await ask(question({ agentId: 'my-custom-agent' }))).toEqual({ kind: 'unknown', reason: 'unsupported' });
    expect(spawnPty).not.toHaveBeenCalled();
    expect(runAsUserImpl).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'no record', output: recordOutput({ noRecord: true }), reason: 'no-record' },
    { name: 'records in another directory', output: recordOutput({ home: '/elsewhere' }), reason: 'elsewhere' },
    { name: 'a dialog open', output: recordOutput({ dialogOpen: true }), reason: 'refused' },
  ] as const)('answers $reason for $name', async ({ output, reason }) => {
    const { ask } = reader(answering(output));

    expect(await ask(question())).toMatchObject({ kind: 'unknown', reason });
  });

  it('answers unreadable when the record read fails', async () => {
    const { ask } = reader(answering('', 1));

    expect(await ask(question())).toMatchObject({ kind: 'unknown', reason: 'unreadable' });
  });

  it('answers unreadable, without rejecting, when the read throws', async () => {
    const { ask } = reader(async () => {
      throw new Error('boom');
    });

    expect(await ask(question())).toMatchObject({ kind: 'unknown', reason: 'unreadable' });
  });

  it('answers unreadable, without rejecting, when the configuration directory cannot be read', async () => {
    const ask = createCurrentConversationReader({
      spawnPty: () => {
        throw new Error('no pty');
      },
      runAsUserImpl: answering(recordOutput()),
    });

    expect(await ask(question())).toMatchObject({ kind: 'unknown', reason: 'unreadable' });
  });

  it('bounds the whole question when the read never settles', async () => {
    const { ask } = reader(() => new Promise<never>(() => {}), 50);

    expect(await ask(question())).toMatchObject({ kind: 'unknown', reason: 'unreadable' });
  });

  it('reads the configuration directory once for a worker and keeps it on the worker', async () => {
    const { ask, spawnPty } = reader();
    const worker: CurrentConversationQuestion['worker'] = {};

    await ask(question({ worker }));
    const second = await ask(question({ worker }));

    expect(second).toMatchObject({ kind: 'known' });
    expect(spawnPty).toHaveBeenCalledTimes(1);
    expect(worker.claudeConfigDir).toBe(HOME);
  });
});

describe('readClaudeConversationRecord', () => {
  const input = { username: 'alice', ptyPid: PTY_PID, cwd: CWD, configDir: HOME, timeoutMs: 1234 };

  it('asks no agent gate and uses the caller time bound', async () => {
    const runAsUserImpl = answering(recordOutput());

    const record = await readClaudeConversationRecord({ ...input, runAsUserImpl });

    expect(record).toEqual({ kind: 'live', sessionId: 'live-conv', process: `${CLI_PID}:777` });
    expect(runAsUserImpl.mock.calls[0]![0].timeoutMs).toBe(1234);
  });

  it('keeps found and expected of records kept elsewhere', async () => {
    const record = await readClaudeConversationRecord({ ...input, runAsUserImpl: answering(recordOutput({ home: '/elsewhere' })) });

    expect(record).toEqual({ kind: 'elsewhere', found: '/elsewhere', expected: HOME });
  });

  it('hands a failed read to shouldWarn', async () => {
    const shouldWarn = mock((_reason: string) => false);

    const record = await readClaudeConversationRecord({ ...input, shouldWarn, runAsUserImpl: answering('', 1) });

    expect(record).toEqual({ kind: 'none', unreadable: 'exit code 1' });
    expect(shouldWarn).toHaveBeenCalledWith('exit code 1');
  });
});

describe('unsupportedCurrentConversation', () => {
  it('is what a composition that wires no reader answers', async () => {
    expect(await unsupportedCurrentConversation(question())).toEqual({ kind: 'unknown', reason: 'unsupported' });
  });
});
