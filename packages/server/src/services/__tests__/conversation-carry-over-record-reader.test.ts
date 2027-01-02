/**
 * The record read of an ownership conversion: its own time bound and runner, and
 * no question about which agent the worker runs.
 */
import { describe, it, expect, mock } from 'bun:test';
import { ConversationCarryOver } from '../conversation-carry-over.js';
import { SCRIPT_END_MARKER } from '../claude-conversation-tip.js';
import type { runAsUser } from '../privilege-elevation.js';

const HOME = '/home/alice/.claude';

const printed = [
  `AC_EXPECTED:${HOME}`,
  `AC_HOME:${HOME}`,
  'AC_PROC:4000:777:',
  `AC_RECORD:${JSON.stringify({ pid: 4000, sessionId: 'live-conv', cwd: '/wt', procStart: '777', kind: 'interactive' })}`,
  'AC_CWD:/wt',
  SCRIPT_END_MARKER,
  '',
].join('\n');

describe('ConversationCarryOver.readLiveConversations', () => {
  it('reads the record of the terminal with the bound of the conversion and its own runner', async () => {
    const runAsUserImpl = mock<typeof runAsUser>(async () => ({
      stdout: printed,
      stderr: '',
      exitCode: 0,
      timedOut: false,
      cwdFailed: false,
    }));
    const service = new ConversationCarryOver({
      getContinueTemplate: () => undefined,
      getEmbeddedEngine: () => undefined,
      getEmbeddedProbeCommand: () => ({ bunPath: '/bun', entryPath: '/entry' }),
      readConfigDir: async () => ({ ok: true, dir: HOME }),
      runAsUserImpl,
      timeouts: { scriptMs: 45_000 },
    });

    const live = await service.readLiveConversations({
      // A worker of any agent: the conversion names no agent here.
      workers: [{ id: 'w1', ptyPid: 4000 }],
      username: 'alice',
      cwd: '/wt',
      directories: { terminal: { from: HOME, to: '/home/shared/.claude' } },
    });

    expect([...live]).toEqual([['w1', { sessionId: 'live-conv', process: '4000:777' }]]);
    expect(runAsUserImpl.mock.calls.map(([opts]) => [opts.username, opts.timeoutMs])).toEqual([['alice', 45_000]]);
  });
});
