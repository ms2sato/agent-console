import { describe, it, expect } from 'bun:test';
import { buildMessageCallbackPrompt } from '../message-callback-prompt.js';

describe('buildMessageCallbackPrompt', () => {
  it('keeps the prompt first and names the parent session and worker', () => {
    const text = buildMessageCallbackPrompt('Do the task', 'parent-s', 'parent-w');

    expect(text.startsWith('Do the task\n---\n[Message Callback Instructions]')).toBe(true);
    expect(text).toContain('toSessionId: "parent-s"');
    expect(text).toContain('toWorkerId: "parent-w"');
  });

  it('gives instructions alone when the prompt is empty', () => {
    expect(buildMessageCallbackPrompt('', 'a', 'b').startsWith('\n---\n[Message Callback Instructions]')).toBe(true);
  });
});
