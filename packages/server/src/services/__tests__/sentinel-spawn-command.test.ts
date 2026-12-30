import { describe, it, expect } from 'bun:test';
import {
  buildDirectSentinelShellCommand,
  buildElevatedSentinelCommand,
  withExitAfterAgent,
} from '../sentinel-spawn-command.js';
import { claudeCodeAgent } from '../agents/claude-code.js';
import { expandTemplate } from '../../lib/template.js';

const SENTINEL = '__AGENT_CONSOLE_READY_abc123';

describe('buildDirectSentinelShellCommand', () => {
  it('prepends the unset prefix ahead of the login-shell exec', () => {
    const cmd = buildDirectSentinelShellCommand(SENTINEL, 'unset FOO BAR; ');
    expect(cmd.startsWith('unset FOO BAR; ')).toBe(true);
  });

  it('execs a login shell that echoes the sentinel then execs an interactive shell', () => {
    const cmd = buildDirectSentinelShellCommand(SENTINEL, '');
    expect(cmd).toContain('exec $SHELL -l -c');
    expect(cmd).toContain(`echo ${SENTINEL}; exec $SHELL`);
    // Byte-exact shape the worker-manager sentinel gate relies on.
    expect(cmd).toBe(`exec $SHELL -l -c 'echo ${SENTINEL}; exec $SHELL'`);
  });

  it('does not export env vars across the boundary (unset prefix only, no export/PATH)', () => {
    const cmd = buildDirectSentinelShellCommand(SENTINEL, 'unset FOO; ');
    // The direct path relies on the inherited process env, never re-exporting;
    // an `export`/`PATH=` in this command would signal an accidental leak.
    expect(cmd).not.toContain('export');
    expect(cmd).not.toContain('PATH=');
  });

  it('emits no unset text when the prefix is empty', () => {
    const cmd = buildDirectSentinelShellCommand(SENTINEL, '');
    expect(cmd).not.toContain('unset');
    expect(cmd.startsWith('exec $SHELL -l -c')).toBe(true);
  });
});

describe('buildElevatedSentinelCommand', () => {
  it('is exactly "echo <sentinel>; exec $SHELL"', () => {
    const cmd = buildElevatedSentinelCommand(SENTINEL);
    expect(cmd).toBe(`echo ${SENTINEL}; exec $SHELL`);
  });

  it('does not add the -l login flag (login init is the elevation chain\'s responsibility)', () => {
    const cmd = buildElevatedSentinelCommand(SENTINEL);
    expect(cmd).not.toContain('-l');
  });
});

describe('withExitAfterAgent', () => {
  it('adds the suffix to a plain command', () => {
    expect(withExitAfterAgent('my-agent --flag')).toBe('my-agent --flag; exit');
  });

  it('adds the suffix after the trimmed text when the command has trailing spaces', () => {
    expect(withExitAfterAgent('my-agent  \t ')).toBe('my-agent; exit');
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   \t '],
    ['trailing semicolon', 'my-agent;'],
    ['trailing ampersand', 'my-agent &'],
    ['trailing double ampersand', 'setup && '],
    ['trailing pipe', 'my-agent |'],
    ['trailing backslash', 'my-agent \\'],
    ['# inside quotes', "my-agent 'issue #1'"],
    ['# comment', 'my-agent # start it'],
    ['newline between commands', 'setup\nmy-agent'],
    ['trailing newline', 'my-agent\n'],
    ['carriage return', 'setup\rmy-agent'],
  ])('returns the command unchanged: %s', (_label, command) => {
    expect(withExitAfterAgent(command)).toBe(command);
  });

  it('gives every expansion of the built-in agent definitions the suffix', () => {
    const templates = [claudeCodeAgent.commandTemplate, claudeCodeAgent.continueTemplate!];
    const variableSets: Array<Record<string, string>> = [
      {},
      { model: 'claude-opus-4-6' },
      { conversationId: '11111111-2222-4333-8444-555555555555' },
      { model: 'claude-opus-4-6', conversationId: '11111111-2222-4333-8444-555555555555' },
      { continueFallback: '-c' },
      { model: 'claude-opus-4-6', continueFallback: '-c' },
    ];
    const promptFiles = [undefined, '/home/user/.agent-console/prompts/prompt-1.txt'];

    const commands = templates.flatMap((template) =>
      variableSets.flatMap((templateVars) =>
        promptFiles.map(
          (promptFilePath) => expandTemplate({ template, cwd: '/work/dir', templateVars, promptFilePath }).command,
        ),
      ),
    );

    expect(commands).toHaveLength(templates.length * variableSets.length * promptFiles.length);
    for (const command of commands) {
      expect(withExitAfterAgent(command)).toBe(`${command.trimEnd()}; exit`);
    }
  });
});
