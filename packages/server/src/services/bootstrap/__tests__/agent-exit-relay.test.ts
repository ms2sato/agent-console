import { describe, expect, it } from 'bun:test';
import { AgentExitRelay, type UnexpectedAgentExit } from '../agent-exit-relay.js';

const event = (workerId: string, exitCode: number): UnexpectedAgentExit => ({
  sessionId: 's1',
  workerId,
  exit: { typedInitialPrompt: false, exitCode, signal: null, exitedAt: 0, uptimeMs: 0, lastHumanInputAt: null },
});

describe('AgentExitRelay', () => {
  it('hands the latest held exit of each worker to the listener, then every later one', () => {
    const relay = new AgentExitRelay();
    const seen: number[] = [];
    relay.push(event('w1', 1));
    relay.push(event('w1', 2));
    relay.push(event('w2', 3));

    relay.connect((e) => seen.push(e.exit.exitCode));
    relay.push(event('w1', 4));

    expect(seen).toEqual([2, 3, 4]);
    expect(relay.heldCount()).toBe(0);
  });

  it('keeps and hands over nothing once closed', () => {
    const relay = new AgentExitRelay();
    const seen: unknown[] = [];
    relay.push(event('w1', 1));
    relay.close();
    relay.push(event('w1', 2));
    relay.connect((e) => seen.push(e));

    expect(seen).toEqual([]);
    expect(relay.heldCount()).toBe(0);
  });
});
