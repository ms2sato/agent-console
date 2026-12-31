import { describe, it, expect } from 'bun:test';
import { hasTaskResult, turnChecks, type Entry } from '../check-claude-sdk-background-result.js';

const sent: Entry[] = [{ kind: 'sent', turn: 't2' }, { kind: 'pushed', uuid: 'ours' }];
const answer: Entry = { kind: 'answer', turnId: 't2', text: 'ANSWER-X' };
const ownResult: Entry = { kind: 'result', fromTask: false, messageUuid: 'ours' };
const taskResult: Entry = { kind: 'result', fromTask: true, messageUuid: undefined };
const idle: Entry = { kind: 'idle' };
const passes = (timeline: Entry[]) => turnChecks(timeline, 't2', 'X').map(([ok]) => ok);

describe('background-result smoke checks', () => {
  it('passes a turn that got its answer, then its own result, then idle', () => {
    expect(passes([...sent, taskResult, answer, ownResult, idle])).toEqual([true, true, true, true]);
  });

  it("fails an answer followed by only a task's result before idle", () => {
    expect(passes([...sent, answer, taskResult, idle])).toEqual([true, false, true, true]);
  });

  it("does not count a task result that arrives after the turn's idle", () => {
    expect(hasTaskResult([...sent, answer, ownResult, idle, taskResult], 't2')).toBe(false);
    expect(hasTaskResult([...sent, taskResult, answer, ownResult, idle], 't2')).toBe(true);
  });

  it('does not count a task result that appears only in the next turn', () => {
    const timeline: Entry[] = [...sent, answer, ownResult, idle, { kind: 'sent', turn: 't3' }, taskResult];

    expect(hasTaskResult(timeline, 't2')).toBe(false);
    expect(hasTaskResult(timeline, 't3')).toBe(true);
  });
});
