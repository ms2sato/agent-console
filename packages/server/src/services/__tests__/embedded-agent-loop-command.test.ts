import { describe, expect, it } from 'bun:test';
import { buildEmbeddedAgentLoopCommand } from '../embedded-agent-loop-command.js';

describe('buildEmbeddedAgentLoopCommand', () => {
  it('disables run-time package fetching with a bun flag placed before the entry', () => {
    expect(buildEmbeddedAgentLoopCommand('/usr/local/bin/bun', '/opt/app/embedded-agent.js')).toBe(
      "'/usr/local/bin/bun' '--no-install' '/opt/app/embedded-agent.js'",
    );
  });

  it('escapes each argument and keeps them after the entry', () => {
    expect(buildEmbeddedAgentLoopCommand('bun', "/a b/entry's.js", ['--probe-session', 'id', '/w t'])).toBe(
      "'bun' '--no-install' '/a b/entry'\\''s.js' '--probe-session' 'id' '/w t'",
    );
  });
});
