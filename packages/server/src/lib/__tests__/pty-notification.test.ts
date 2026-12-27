import { describe, expect, it, jest, mock, setSystemTime, spyOn } from 'bun:test';
import type { TimerInfo } from '@agent-console/shared';
import {
  formatFieldValue,
  stripControlChars,
  writePtyNotification,
  buildPtyNotificationText,
  buildReplyInstructions,
  buildTimerNotificationFields,
  extractNotificationSummary,
  NOTIFICATION_ENTER_DELAY_MS,
} from '../pty-notification.js';

describe('stripControlChars', () => {
  it('strips a C0-range byte (\\x01)', () => {
    expect(stripControlChars('hello\x01world')).toBe('helloworld');
  });

  it('strips a C0-range byte from the \\x0e-\\x1f sub-range (\\x0e)', () => {
    expect(stripControlChars('hello\x0eworld')).toBe('helloworld');
  });

  it('strips DEL (\\x7f)', () => {
    expect(stripControlChars('hello\x7fworld')).toBe('helloworld');
  });

  it('strips a C1-range byte (\\x9b)', () => {
    expect(stripControlChars('hello\x9bworld')).toBe('helloworld');
  });

  it('preserves tab, newline, and carriage return', () => {
    expect(stripControlChars('a\tb\nc\rd')).toBe('a\tb\nc\rd');
  });

  it('preserves ordinary text unchanged', () => {
    expect(stripControlChars('hello world 123')).toBe('hello world 123');
  });

  it('agrees with formatFieldValue\'s strip step: stripping first then formatting equals formatting directly', () => {
    const fixture = 'a\x01b\x0ec\x7fd\x9be';
    expect(formatFieldValue(fixture)).toBe(formatFieldValue(stripControlChars(fixture)));
  });
});

describe('formatFieldValue', () => {
  it('returns simple value as-is', () => {
    expect(formatFieldValue('hello')).toBe('hello');
  });

  it('collapses whitespace into single spaces', () => {
    expect(formatFieldValue('hello\n  world\ttab')).toBe("'hello world tab'");
  });

  it('trims leading and trailing whitespace', () => {
    expect(formatFieldValue('  hello  ')).toBe('hello');
  });

  // Control character sanitization tests
  it('strips null bytes', () => {
    expect(formatFieldValue('hello\x00world')).toBe('helloworld');
  });

  it('strips ESC sequences', () => {
    // After stripping \x1b, result is 'hello[31mred[0m' (brackets are outside the bare allowlist)
    expect(formatFieldValue('hello\x1b[31mred\x1b[0m')).toBe("'hello[31mred[0m'");
  });

  it('strips bell character', () => {
    expect(formatFieldValue('hello\x07world')).toBe('helloworld');
  });

  it('strips backspace character', () => {
    expect(formatFieldValue('hello\x08world')).toBe('helloworld');
  });

  it('strips DEL character (0x7f)', () => {
    expect(formatFieldValue('hello\x7fworld')).toBe('helloworld');
  });

  it('strips mixed control characters from realistic input', () => {
    // Simulates a malicious PR title with terminal escape injection
    // After stripping \x1b, \x07, \x00: '[2J[HCI passed'
    const malicious = '\x1b[2J\x1b[HCI passed\x07\x00';
    expect(formatFieldValue(malicious)).toBe("'[2J[HCI passed'");
  });

  it('preserves whitespace characters for normalization (tab, newline, CR)', () => {
    // Tab, newline, CR should be collapsed to spaces (not stripped)
    expect(formatFieldValue('line1\nline2\ttab\rreturn')).toBe("'line1 line2 tab return'");
  });

  it('handles string with only control characters', () => {
    expect(formatFieldValue('\x00\x01\x07\x1b')).toBe("''");
  });

  it('strips Unicode C1 control characters (U+0080-U+009F)', () => {
    // U+009B is the 8-bit CSI (Control Sequence Introducer), equivalent to ESC [
    expect(formatFieldValue('hello\u009B31mworld')).toBe('hello31mworld');
  });

  it('strips mixed C0 and C1 control characters', () => {
    expect(formatFieldValue('\x1b\u0080\u009f\u009Btest')).toBe('test');
  });
});

describe('formatFieldValue: typed-value encoding', () => {
  it('emits a value bare when every character is in the bare allowlist', () => {
    const bare = 'AZaz09_.:/@+-';
    expect(formatFieldValue(bare)).toBe(bare);
  });

  it('single-quotes a value with any other character', () => {
    expect(formatFieldValue('a b')).toBe("'a b'");
    expect(formatFieldValue('key=value')).toBe("'key=value'");
    expect(formatFieldValue('say "hello"')).toBe(`'say "hello"'`);
  });

  it('writes an embedded single quote as close, escaped quote, reopen', () => {
    expect(formatFieldValue("it's")).toBe("'it'\\''s'");
  });

  it('emits the empty string as an empty pair of single quotes', () => {
    expect(formatFieldValue('')).toBe("''");
  });

  it('doubles a backslash at the end of a value', () => {
    expect(formatFieldValue('ends\\')).toBe("'ends\\\\'");
  });

  it('doubles backslashes before writing a single quote', () => {
    expect(formatFieldValue("a\\'b")).toBe("'a\\\\'\\''b'");
    expect(formatFieldValue("a\\\\'b")).toBe("'a\\\\\\\\'\\''b'");
  });

  it('single-quotes a value with no space made only of shell punctuation', () => {
    expect(formatFieldValue(';|&$()`')).toBe("';|&$()`'");
  });
});

describe('writePtyNotification', () => {
  it('builds and writes a notification string with the correct format', () => {
    const written: string[] = [];
    const writeInput = mock((data: string) => { written.push(data); return true; });

    const result = writePtyNotification({
      kind: 'inbound-event',
      tag: 'inbound:ci:failed',
      fields: { type: 'ci:failed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://example.com', summary: 'Build failed' },
      intent: 'triage',
      writeInput,
    });

    // Timestamp is dynamic, so verify structure rather than exact match
    expect(result.notification).toMatch(/^\n\[inbound:ci:failed\] timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
    expect(result.notification).toContain('type=ci:failed');
    expect(result.notification).toContain('source=github');
    expect(result.notification).toContain('repo=owner/repo');
    expect(result.notification).toContain('branch=main');
    expect(result.notification).toContain('url=https://example.com');
    expect(result.notification).toContain("summary='Build failed'");
    expect(result.notification).toContain('intent=triage');
    expect(written[0]).toBe(result.notification);
  });

  it('returns the notification string without trailing carriage return', () => {
    const result = writePtyNotification({
      kind: 'inbound-event',
      tag: 'inbound:ci:completed',
      fields: { type: 'ci:completed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://example.com', summary: 'CI passed' },
      intent: 'inform',
      writeInput: () => true,
    });

    expect(result.notification.endsWith('\r')).toBe(false);
    expect(result.notification.endsWith('\n')).toBe(false);
  });

  it('sends Enter keystroke separately after a 150ms delay', () => {
    jest.useFakeTimers();
    try {
      const written: string[] = [];
      const writeInput = mock((data: string) => { written.push(data); return true; });

      writePtyNotification({
        kind: 'internal-message',
        tag: 'internal:message',
        fields: { source: 'session', from: 'sender-1', summary: 'Test message', path: '/tmp/msg' },
        intent: 'triage',
        writeInput,
      });

      // Before the timer fires, only the notification text should be written
      expect(written).toHaveLength(1);
      expect(written[0]).toContain('[internal:message]');

      // Advance past the 150ms delay
      jest.advanceTimersByTime(150);

      // Now the Enter keystroke should have been sent as a second write
      expect(written).toHaveLength(2);
      expect(written[1]).toBe('\r');
    } finally {
      jest.useRealTimers();
    }
  });

  it('sanitizes field values via formatFieldValue', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: 'sender-1', summary: 'hello world', path: '/tmp/simple' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    // 'hello world' has a space, so it should be quoted
    expect(written[0]).toContain("summary='hello world'");
    // '/tmp/simple' has no special chars requiring quoting (slash and alphanumeric)
    expect(written[0]).toContain('path=/tmp/simple');
  });

  it('includes intent field in notification output', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'inbound-event',
      tag: 'inbound:ci:completed',
      fields: { type: 'ci:completed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://example.com', summary: 'CI passed' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    expect(written[0]).toContain('intent=inform');
  });

  it('includes timestamp in ISO 8601 format for inbound-event notifications', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'inbound-event',
      tag: 'inbound:ci:failed',
      fields: { type: 'ci:failed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://example.com', summary: 'Build failed' },
      intent: 'triage',
      writeInput: (data) => { written.push(data); return true; },
    });

    expect(written[0]).toMatch(/timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('includes timestamp in ISO 8601 format for internal-message notifications', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: 'sender-1', summary: 'Test message', path: '/tmp/msg' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    expect(written[0]).toMatch(/timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('includes timestamp in ISO 8601 format for internal-timer notifications', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: { timerId: 'timer-1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    expect(written[0]).toMatch(/timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('renders the next interval and next fire time in internal-timer notifications', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: { timerId: 'timer-1', action: 'check', fireCount: '1', nextIntervalSeconds: '120', nextFireAt: '2026-01-01T00:02:00.000Z' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    expect(written[0]).toContain('nextIntervalSeconds=120');
    expect(written[0]).toContain('nextFireAt=2026-01-01T00:02:00.000Z');
  });

  it('places timestamp as the first field in the notification', () => {
    const written: string[] = [];

    writePtyNotification({
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: { timerId: 'timer-1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
      intent: 'inform',
      writeInput: (data) => { written.push(data); return true; },
    });

    // After the tag, timestamp should be the first key=value pair
    expect(written[0]).toMatch(/^\n\[internal:timer\] timestamp=/);
  });

  // Q12 polarity (Issue #1654): on unmodified main, writeInput's boolean
  // result is discarded by the `(data: string) => void` callback type, so
  // writePtyNotification always schedules the delayed `\r` regardless of
  // whether the first write actually reached a live PTY. These two tests
  // must fail against unmodified main (no `written` field exists on the
  // return value, and the `\r` fires even when writeInput reports false).
  it('reports written: false and does not send the delayed Enter when writeInput rejects the write', () => {
    jest.useFakeTimers();
    try {
      const written: string[] = [];
      const writeInput = mock((data: string) => {
        written.push(data);
        return false;
      });

      const result = writePtyNotification({
        kind: 'internal-timer',
        tag: 'internal:timer',
        fields: { timerId: 'timer-1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
        intent: 'inform',
        writeInput,
      });

      expect(result.written).toBe(false);
      expect(result.notification).toContain('[internal:timer]');
      expect(written).toHaveLength(1);

      jest.advanceTimersByTime(150);

      // No `\r` write should follow a rejected first write.
      expect(written).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports written: true and sends the delayed Enter when writeInput accepts the write', () => {
    jest.useFakeTimers();
    try {
      const written: string[] = [];
      const writeInput = mock((data: string) => {
        written.push(data);
        return true;
      });

      const result = writePtyNotification({
        kind: 'internal-timer',
        tag: 'internal:timer',
        fields: { timerId: 'timer-1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
        intent: 'inform',
        writeInput,
      });

      expect(result.written).toBe(true);
      expect(written).toHaveLength(1);

      jest.advanceTimersByTime(150);

      expect(written).toHaveLength(2);
      expect(written[1]).toBe('\r');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('writePtyNotification: onSubmitted', () => {
  const params = {
    kind: 'internal-timer' as const,
    tag: 'internal:timer' as const,
    fields: { timerId: 't', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
    intent: 'inform' as const,
  };

  for (const enterAccepted of [true, false]) {
    it(`is ${enterAccepted ? '' : 'not '}called when the delayed Enter is ${enterAccepted ? 'written' : 'rejected'}`, () => {
      jest.useFakeTimers();
      try {
        const onSubmitted = mock(() => {});
        writePtyNotification({ ...params, writeInput: (data) => data !== '\r' || enterAccepted }, onSubmitted);

        expect(onSubmitted).not.toHaveBeenCalled();
        jest.advanceTimersByTime(150);

        expect(onSubmitted).toHaveBeenCalledTimes(enterAccepted ? 1 : 0);
      } finally {
        jest.useRealTimers();
      }
    });
  }
});

describe('writePtyNotification: onEnterAttempted', () => {
  const params = {
    kind: 'internal-timer' as const,
    tag: 'internal:timer' as const,
    fields: { timerId: 't', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
    intent: 'inform' as const,
  };

  for (const outcome of ['written', 'rejected', 'throws'] as const) {
    it(`is called once after the delay when the Enter is ${outcome}`, () => {
      jest.useFakeTimers();
      try {
        const onEnterAttempted = mock(() => {});
        const writeInput = (data: string): boolean => {
          if (data !== '\r') return true;
          if (outcome === 'throws') throw new Error('disposed');
          return outcome === 'written';
        };
        writePtyNotification({ ...params, writeInput }, undefined, onEnterAttempted);

        jest.advanceTimersByTime(NOTIFICATION_ENTER_DELAY_MS - 1);
        expect(onEnterAttempted).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(onEnterAttempted).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  }

  it('is not called when the text was rejected', () => {
    jest.useFakeTimers();
    try {
      const onEnterAttempted = mock(() => {});
      writePtyNotification({ ...params, writeInput: () => false }, undefined, onEnterAttempted);
      jest.advanceTimersByTime(NOTIFICATION_ENTER_DELAY_MS * 2);
      expect(onEnterAttempted).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('writePtyNotification: NOTIFICATION_ENTER_DELAY_MS', () => {
  it('is the exact time between the text and its Enter', () => {
    jest.useFakeTimers();
    try {
      const writeInput = mock((_data: string) => true);
      writePtyNotification({
        kind: 'internal-timer',
        tag: 'internal:timer',
        fields: { timerId: 't1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:00:00.000Z' },
        intent: 'inform',
        writeInput,
      });

      jest.advanceTimersByTime(NOTIFICATION_ENTER_DELAY_MS - 1);
      expect(writeInput).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1);
      expect(writeInput.mock.calls.map(([data]) => data).slice(1)).toEqual(['\r']);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('buildPtyNotificationText', () => {
  it('produces the exact same string writePtyNotification writes to the PTY (same-output equivalence)', () => {
    const written: string[] = [];

    const params = {
      kind: 'internal-message' as const,
      tag: 'internal:message' as const,
      fields: { source: 'session', from: 'sender-1', summary: 'hello world', path: '/tmp/msg' },
      intent: 'triage' as const,
    };

    // Both buildPtyNotificationText and writePtyNotification independently
    // call `new Date().toISOString()` for the timestamp field. Without a
    // frozen clock, the two calls below can straddle a millisecond boundary
    // on a loaded CI runner, producing two different timestamp strings and
    // failing the exact-equality assertion for a reason that has nothing to
    // do with whether the two functions actually agree (Issue #1321).
    // Freezing time makes this a genuine full-string equality check again:
    // the only variable removed is the wall clock, so any other divergence
    // between the two call paths still fails the assertion below.
    setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    let built: string;
    let returnedFromWrite: { notification: string; written: boolean };
    try {
      built = buildPtyNotificationText(params);
      returnedFromWrite = writePtyNotification({ ...params, writeInput: (data) => { written.push(data); return true; } });
    } finally {
      setSystemTime();
    }

    expect(written[0]).toBe(built);
    expect(returnedFromWrite.notification).toBe(built);
  });

  it('does not schedule any timer (pure function)', () => {
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout');
    try {
      buildPtyNotificationText({
        kind: 'internal-message',
        tag: 'internal:message',
        fields: { source: 'session', from: 'sender-1', summary: 'hi', path: '/tmp/msg' },
        intent: 'inform',
      });
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('includes tag, fields, intent, and timestamp in the built string', () => {
    const result = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:ci:failed',
      fields: { type: 'ci:failed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://example.com', summary: 'Build failed' },
      intent: 'triage',
    });

    expect(result).toMatch(/^\n\[inbound:ci:failed\] timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
    expect(result).toContain('type=ci:failed');
    expect(result).toContain('intent=triage');
  });

  it('builds an internal-agent-spawn-failed notification with command, username, and exitCode (Issue #1294)', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-agent-spawn-failed',
      tag: 'internal:agent-spawn-failed',
      fields: {
        command: 'claude',
        username: 'testuser',
        exitCode: '127',
        diagnosis: "usually means a required program is missing for user 'testuser': the spawn shell itself, or the agent command 'claude', is not installed or not on PATH",
        remedy: "install and authenticate the agent CLI for user 'testuser', or adjust this agent's command template -- check the server log's wrapperCommand field for this event to see which one was actually attempted",
      },
      intent: 'triage',
    });

    expect(result).toContain('[internal:agent-spawn-failed]');
    expect(result).toContain('command=claude');
    expect(result).toContain('username=testuser');
    expect(result).toContain('exitCode=127');
    expect(result).toContain('intent=triage');
  });

  it('builds an internal-worker-interrupted notification with every field (interrupted-turn parent notification)', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-worker-interrupted',
      tag: 'internal:worker-interrupted',
      fields: {
        sessionId: 'child-session',
        workerId: 'child-worker',
        turnId: 'turn-1',
        cause: 'exit',
        exitReason: 'unexpected',
        exitCode: '1',
        summary: 'Embedded worker child-worker (session child-session): turn turn-1 was interrupted (exit, unexpected) and will not complete',
        hint: 'Re-send your instruction with send_session_message, or restart the worker; do not wait for a reply to the interrupted turn',
      },
      intent: 'triage',
    });

    expect(result).toContain('[internal:worker-interrupted]');
    expect(result).toContain('sessionId=child-session');
    expect(result).toContain('workerId=child-worker');
    expect(result).toContain('turnId=turn-1');
    expect(result).toContain('cause=exit');
    expect(result).toContain('exitReason=unexpected');
    expect(result).toContain('exitCode=1');
    expect(result).toContain(
      "summary='Embedded worker child-worker (session child-session): turn turn-1 was interrupted (exit, unexpected) and will not complete'",
    );
    expect(result).toContain(
      "hint='Re-send your instruction with send_session_message, or restart the worker; do not wait for a reply to the interrupted turn'",
    );
    expect(result).toContain('intent=triage');
    expect(result).toMatch(/^\n\[internal:worker-interrupted\] timestamp=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
  });
});

describe('buildPtyNotificationText -- internal-todo-resolved', () => {
  it('builds an internal-todo-resolved notification with every field', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-todo-resolved',
      tag: 'internal:todo-resolved',
      fields: {
        todoId: 'todo-1',
        todoKind: 'question',
        title: 'Which port?',
        resolution: 'use 3457',
      },
      intent: 'triage',
    });

    expect(result).toContain('[internal:todo-resolved]');
    expect(result).toContain('todoId=todo-1');
    expect(result).toContain('todoKind=question');
    expect(result).toContain("title='Which port?'");
    expect(result).toContain("resolution='use 3457'");
    expect(result).toContain('intent=triage');
  });
});

describe('buildPtyNotificationText -- internal-todo-comment', () => {
  it('builds an internal-todo-comment notification with every field', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-todo-comment',
      tag: 'internal:todo-comment',
      fields: {
        todoId: 'todo-1',
        todoKind: 'question',
        title: 'Which port?',
        author: 'alice',
        text: 'not 3457, the other one',
      },
      intent: 'triage',
    });

    expect(result).toContain('[internal:todo-comment]');
    expect(result).toContain('todoId=todo-1');
    expect(result).toContain('todoKind=question');
    expect(result).toContain("title='Which port?'");
    expect(result).toContain('author=alice');
    expect(result).toContain("text='not 3457, the other one'");
    expect(result).toContain('intent=triage');
  });
});

describe('extractNotificationSummary — internal-worker-interrupted', () => {
  it('returns the summary field for an internal-worker-interrupted notification', () => {
    const summary = extractNotificationSummary({
      kind: 'internal-worker-interrupted',
      tag: 'internal:worker-interrupted',
      fields: {
        sessionId: 'child-session',
        workerId: 'child-worker',
        turnId: 'turn-1',
        cause: 'unobserved',
        exitReason: 'server-restart',
        exitCode: 'unknown',
        summary: 'Embedded worker child-worker (session child-session): turn turn-1 was interrupted (unobserved, server-restart) and will not complete',
        hint: 'Re-send your instruction with send_session_message, or restart the worker; do not wait for a reply to the interrupted turn',
      },
      intent: 'triage',
    });

    expect(summary).toBe(
      'Embedded worker child-worker (session child-session): turn turn-1 was interrupted (unobserved, server-restart) and will not complete',
    );
  });

  it('returns undefined for a kind whose fields shape carries no summary (internal-timer)', () => {
    const summary = extractNotificationSummary({
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: { timerId: 't1', action: 'fire', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
      intent: 'inform',
    });

    expect(summary).toBeUndefined();
  });
});

describe('buildReplyInstructions', () => {
  // Issue #1696: fromSessionId is a self-identity argument that defaults to
  // the bearer token's session (resolveSelfIdentity), so the reply
  // instructions tell an embedded agent to OMIT it -- restating an id the
  // token already proves was the anti-pattern -- and a terminal agent (no
  // token) to pass the env var. Reach measured: reverting the line to either
  // superseded wording (pre-#1694 env-only, or #1694's "or the Session ID
  // stated in your system prompt") fails here.
  it('tells an embedded agent to OMIT fromSessionId (the bearer token identifies it) and a terminal agent to pass the env var', () => {
    const text = buildReplyInstructions('sender-123');
    expect(text).toContain('toSessionId: sender-123');
    expect(text).toContain(
      '- fromSessionId: omit it if you are an embedded agent (your bearer token identifies you); terminal agents pass AGENT_CONSOLE_SESSION_ID',
    );
    // Neither superseded wording: the pre-#1694 env-only line, nor the
    // #1694 "read it from your system prompt" line that #1696 retired
    // (restating an id the token already proves was the anti-pattern).
    expect(text).not.toContain('Use your AGENT_CONSOLE_SESSION_ID environment variable');
    expect(text).not.toContain('Session ID stated in your system prompt');
  });
});

describe('buildPtyNotificationText -- body and timestamp override', () => {
  const messageParams = {
    kind: 'internal-message' as const,
    tag: 'internal:message' as const,
    fields: { source: 'session', from: 'sender-1', summary: 'hello world', path: '/tmp/msg' },
    intent: 'triage' as const,
  };

  it('is byte-identical to the pre-change output when neither body nor timestamp is present', () => {
    // Recorded from the implementation BEFORE `body` / `timestamp` existed (clock frozen).
    const RECORDED =
      "\n[internal:message] timestamp=2026-01-01T00:00:00.000Z source=session from=sender-1 summary='hello world' path=/tmp/msg intent=triage";
    setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      expect(buildPtyNotificationText(messageParams)).toBe(RECORDED);
    } finally {
      setSystemTime();
    }
  });

  it('replaces the auto timestamp field with the override, keeping it first', () => {
    const result = buildPtyNotificationText({ ...messageParams, timestamp: '2026-10-01T09:00:00.000Z' });
    expect(result).toBe(
      "\n[internal:message] timestamp=2026-10-01T09:00:00.000Z source=session from=sender-1 summary='hello world' path=/tmp/msg intent=triage",
    );
  });

  it('appends the body after the k=v line, LF-separated, with line breaks preserved', () => {
    setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const result = buildPtyNotificationText({ ...messageParams, body: 'line one\nline two' });
      expect(result).toBe(
        "\n[internal:message] timestamp=2026-01-01T00:00:00.000Z source=session from=sender-1 summary='hello world' path=/tmp/msg intent=triage\nline one\nline two",
      );
    } finally {
      setSystemTime();
    }
  });

  it('removes CR and terminal control characters from the body so only the delayed CR submits', () => {
    const result = buildPtyNotificationText({ ...messageParams, body: 'a\r\nb\x1b[31mc\x9b' });
    expect(result.endsWith('\na\nb[31mc')).toBe(true);
    expect(result).not.toContain('\r');
    expect(result).not.toContain('\x1b');
  });

  it('extractNotificationSummary still reads fields.summary when a body is present', () => {
    expect(extractNotificationSummary({ ...messageParams, body: 'ignored' })).toBe('hello world');
  });

  it('renders the internal-paused-digest header fields as strings', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-paused-digest',
      tag: 'internal:paused-digest',
      fields: {
        pausedAt: '2026-10-24T01:00:00.000Z',
        resumedAt: '2026-10-24T02:00:00.000Z',
        count: '3',
        omitted: '0',
        path: '/data/deferred/x.md',
        summary: '3 notifications arrived while paused',
      },
      intent: 'triage',
    });
    expect(result).toContain('[internal:paused-digest] ');
    expect(result).toContain("count=3 omitted=0 path=/data/deferred/x.md summary='3 notifications arrived while paused' intent=triage");
  });

  it('names no pause times on an internal-paused-digest header that carries none', () => {
    const result = buildPtyNotificationText({
      kind: 'internal-paused-digest',
      tag: 'internal:paused-digest',
      fields: { count: '1', omitted: '0', path: '/data/deferred/x.md', summary: '1 notifications' },
      intent: 'triage',
    });
    expect(result).toContain('count=1 omitted=0 path=/data/deferred/x.md');
    expect(result).not.toContain('pausedAt');
    expect(result).not.toContain('resumedAt');
    expect(result).not.toContain('undefined');
  });
});

describe('buildPtyNotificationText: external:message fields', () => {
  const baseFields = {
    type: 'external:message' as const,
    source: 'webhook',
    repo: 'owner/repo',
    branch: 'N/A',
    url: 'N/A',
    summary: 'A message',
  };

  it('renders the three optional fields in order between summary and intent, all on the header line, never as a body line', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: {
        ...baseFields,
        instruction_excerpt: 'Triage this message',
        instruction_path: '/data/instruction.md',
        body_path: '/data/body.md',
      },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' instruction_excerpt='Triage this message' " +
        'instruction_path=/data/instruction.md body_path=/data/body.md intent=triage',
    );
    expect(text.split('\n')).toHaveLength(2);
  });

  it('renders next_step quoted on the header line, after summary and before instruction_excerpt', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: {
        ...baseFields,
        next_step: 'Read the file first: it decides.',
        instruction_excerpt: 'Triage this message',
        instruction_path: '/data/instruction.md',
        body_path: '/data/body.md',
      },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' next_step='Read the file first: it decides.' instruction_excerpt='Triage this message' " +
        'instruction_path=/data/instruction.md body_path=/data/body.md intent=triage',
    );
    expect(text.split('\n')).toHaveLength(2);
  });

  it('renders delivery_id on the header line right after body_path and before intent', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: {
        ...baseFields,
        instruction_path: '/data/instruction.md',
        body_path: '/data/body.md',
        delivery_id: 'del-123',
      },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' instruction_path=/data/instruction.md body_path=/data/body.md " +
        'delivery_id=del-123 intent=triage',
    );
    expect(text.split('\n')).toHaveLength(2);
  });

  it('leaves the text unchanged when delivery_id is omitted', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: { ...baseFields, body_path: '/data/body.md' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).not.toContain('delivery_id');
    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' body_path=/data/body.md intent=triage",
    );
  });

  it('leaves an event of any other type byte-identical when the optional fields are absent', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:ci:failed',
      fields: { type: 'ci:failed', source: 'github', repo: 'owner/repo', branch: 'main', url: 'https://x/y', summary: 'CI failed' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).toBe(
      "\n[inbound:ci:failed] timestamp=2026-01-01T00:00:00.000Z type=ci:failed source=github repo=owner/repo branch=main url=https://x/y summary='CI failed' intent=triage",
    );
    expect(text).not.toContain('instruction_');
    expect(text).not.toContain('body_path');
  });

  it('renders attachments_fetched and attachments_skipped after body_path and before intent, on the header line, never as a body line', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: {
        ...baseFields,
        instruction_excerpt: 'Triage this message',
        instruction_path: '/data/instruction.md',
        body_path: '/data/body.md',
        attachments_fetched: '2',
        attachments_skipped: '1',
      },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' instruction_excerpt='Triage this message' " +
        'instruction_path=/data/instruction.md body_path=/data/body.md attachments_fetched=2 attachments_skipped=1 intent=triage',
    );
    expect(text.split('\n')).toHaveLength(2);
  });

  it('renders zero counts, and passes each count through formatFieldValue (one line, quoted when it holds a space)', () => {
    const zero = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: { ...baseFields, attachments_fetched: '0', attachments_skipped: '0' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(zero).toContain(' attachments_fetched=0 attachments_skipped=0 intent=triage');

    const hostile = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: { ...baseFields, attachments_fetched: '1\nintent=evil', attachments_skipped: '2' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(hostile.split('\n')).toHaveLength(2);
    expect(hostile).toContain("attachments_fetched='1 intent=evil' attachments_skipped=2 intent=triage");
  });

  it('omits both count fields when they are absent: the no-attachment text is byte-identical', () => {
    const text = buildPtyNotificationText({
      kind: 'inbound-event',
      tag: 'inbound:external:message',
      fields: { ...baseFields, instruction_excerpt: 'Triage this message', instruction_path: '/data/instruction.md', body_path: '/data/body.md' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(text).toBe(
      '\n[inbound:external:message] timestamp=2026-01-01T00:00:00.000Z type=external:message source=webhook repo=owner/repo ' +
        "branch=N/A url=N/A summary='A message' instruction_excerpt='Triage this message' " +
        'instruction_path=/data/instruction.md body_path=/data/body.md intent=triage',
    );
    expect(text).not.toContain('attachments_');
  });
});

describe('buildTimerNotificationFields', () => {
  const baseOnce: TimerInfo = {
    kind: 'once',
    id: 't1',
    sessionId: 's1',
    workerId: 'w1',
    action: 'remind me',
    createdAt: '2026-12-19T00:00:00.000Z',
    fireCount: 1,
    fireAt: '2027-01-05T00:00:00.000Z',
    nextFireAt: '2027-01-05T00:00:00.000Z',
  };
  const interval: TimerInfo = {
    kind: 'interval',
    id: 't2',
    sessionId: 's1',
    workerId: 'w1',
    action: 'check',
    createdAt: '2026-12-19T00:00:00.000Z',
    fireCount: 3,
    intervalSeconds: 60,
    backoffFactor: 2,
    maxIntervalSeconds: 600,
    currentIntervalSeconds: 240,
    nextFireAt: '2026-12-19T00:10:00.000Z',
  };

  it('an interval timer reports the next wait and the next fire, and no one-shot fields', () => {
    expect(buildTimerNotificationFields(interval, { late: false })).toEqual({
      timerId: 't2',
      action: 'check',
      fireCount: '3',
      nextIntervalSeconds: '240',
      nextFireAt: '2026-12-19T00:10:00.000Z',
    });
  });

  it('a one-shot reports scheduledFor and no next fire', () => {
    const fields = buildTimerNotificationFields(baseOnce, { late: false });

    expect(fields).toEqual({ timerId: 't1', action: 'remind me', fireCount: '1', scheduledFor: '2027-01-05T00:00:00.000Z' });
    expect(Object.keys(fields)).not.toContain('late');
    expect(Object.keys(fields)).not.toContain('nextIntervalSeconds');
    expect(Object.keys(fields)).not.toContain('nextFireAt');
  });

  it('a late one-shot adds late=true', () => {
    expect(buildTimerNotificationFields(baseOnce, { late: true })).toMatchObject({ late: 'true' });
  });

  it('the rendered one-shot line has no absent key', () => {
    const text = buildPtyNotificationText({
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: buildTimerNotificationFields(baseOnce, { late: false }),
      intent: 'inform',
    } as Parameters<typeof buildPtyNotificationText>[0]);

    expect(text).toContain('scheduledFor=');
    expect(text).not.toContain('nextFireAt');
    expect(text).not.toContain('nextIntervalSeconds');
    expect(text).not.toContain('late=');
    expect(text).not.toContain('undefined');
  });
});

describe('a notice line typed into a plain shell', () => {
  it('starts with the bracketed kind and keeps a hostile value inside single quotes', () => {
    const hostile = "$(touch x) `id`; it's";
    const text = buildPtyNotificationText({
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: hostile, summary: hostile, path: '/tmp/m.md' },
      intent: 'triage',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    const line = text.replace(/^\n/, '');
    expect(line.split(' ')[0]).toBe('[internal:message]');
    expect(line).not.toContain('\n');
    const quoted = "'$(touch x) `id`; it'\\''s'";
    expect(line).toContain(`from=${quoted} summary=${quoted} `);
    // With the quoted spans removed, nothing the shell would act on is left.
    expect(line.replace(/'[^']*'|\\'/g, '')).not.toMatch(/[$`;&|<>()]/);
  });
});
