import { describe, it, expect } from 'bun:test';
import type { SandboxSettingsFinding } from '../../../packages/shared/src/utils/embedded-agent-sandbox-settings.js';
import {
  EXIT_BLOCKED,
  EXIT_OK,
  EXIT_UNUSABLE,
  loginAccounts,
  parseArgs,
  runCheck,
} from '../sandbox-settings-report.js';

const finding = (overrides: Partial<SandboxSettingsFinding> = {}): SandboxSettingsFinding => ({
  file: '/home/alice/.claude/settings.json',
  layer: 'user',
  class: 'blocks',
  problem: 'not valid JSON',
  effect: 'Every command of this user is refused.',
  fix: 'Remove the comma.',
  ...overrides,
});

async function run(
  findings: Record<string, SandboxSettingsFinding[]>,
  user?: string,
  { osSandbox = 'on', enabledFor = [] }: { osSandbox?: 'on' | 'off'; enabledFor?: string[] } = {},
) {
  const lines: string[] = [];
  const code = await runCheck(
    { user },
    {
      listAccounts: async () => Object.keys(findings),
      inspect: async ({ username }) => ({
        findings: findings[username] ?? [],
        sandboxEnabledBySettings: enabledFor.includes(username),
      }),
      osSandbox,
      print: (line) => lines.push(line),
    },
  );
  return { code, output: lines.join('\n') };
}

describe('exit code', () => {
  it('is 0 without any finding', async () => {
    expect((await run({ alice: [] })).code).toBe(EXIT_OK);
  });

  it('is 0 with only weaker and info findings', async () => {
    const result = await run({ alice: [finding({ class: 'weaker' }), finding({ class: 'info' })] });
    expect(result.code).toBe(EXIT_OK);
  });

  it('is 1 when any account has a blocks finding', async () => {
    const result = await run({ alice: [], bob: [finding()] });
    expect(result.code).toBe(EXIT_BLOCKED);
    expect(result.output).toContain('alice: no findings');
    expect(result.output).toContain('[blocks] /home/alice/.claude/settings.json');
    expect(result.output).toContain('fix: Remove the comma.');
  });

  it('checks only the named account', async () => {
    const result = await run({ alice: [], bob: [finding()] }, 'alice');
    expect(result.code).toBe(EXIT_OK);
    expect(result.output).not.toContain('bob');
  });

  it('is 2 when there is no account to check', async () => {
    expect((await run({})).code).toBe(EXIT_UNUSABLE);
  });
});

describe('output', () => {
  it('keeps settings text on one line without control characters', async () => {
    const { output } = await run({ alice: [finding({ entry: 'Bash(\u001b[31m a\nb)' })] });
    expect(output).toContain('    entry: Bash( a b)');
    expect(output).not.toContain('\u001b');
  });
});

describe('the OS sandbox mode', () => {
  it('is printed when on, without a banner', async () => {
    const { output } = await run({ alice: [] }, undefined, { enabledFor: ['alice'] });
    expect(output).toContain('OS sandbox mode: on');
    expect(output).not.toContain('OS SANDBOX IS OFF');
  });

  it('off: a banner counts and names the users whose settings would have enabled it', async () => {
    const { code, output } = await run({ alice: [], bob: [], carol: [] }, undefined, {
      osSandbox: 'off',
      enabledFor: ['alice', 'carol'],
    });
    expect(code).toBe(EXIT_OK);
    expect(output).toContain('OS sandbox mode: off');
    expect(output).toContain('THE OS SANDBOX IS OFF (AGENT_CONSOLE_OS_SANDBOX=off)');
    expect(output).toContain('Inspected users whose settings would have enabled it: 2: alice, carol');
  });

  it('off: the banner says 0 when no settings enable it', async () => {
    const { output } = await run({ alice: [] }, undefined, { osSandbox: 'off' });
    expect(output).toContain('Inspected users whose settings would have enabled it: 0');
  });
});

describe('parseArgs', () => {
  it('reads both options and resolves the project path', () => {
    expect(parseArgs(['--user', 'alice', '--project', '/a/b/..'])).toEqual({ user: 'alice', projectPath: '/a' });
    expect(parseArgs([])).toEqual({});
  });

  it('refuses an unknown option and a missing value', () => {
    expect(parseArgs(['--users', 'alice'])).toBeNull();
    expect(parseArgs(['--user'])).toBeNull();
    expect(parseArgs(['--user', '--project'])).toBeNull();
  });
});

describe('loginAccounts', () => {
  it('keeps accounts of uid 1000 or more with a login shell', () => {
    const passwd = [
      'root:x:0:0:root:/root:/bin/bash',
      'svc:x:999:999::/var/lib/svc:/bin/sh',
      'alice:x:1000:1000::/home/alice:/bin/bash',
      'bob:x:1001:1001::/home/bob:',
      'nobody:x:65534:65534::/nonexistent:/usr/sbin/nologin',
      'gate:x:1002:1002::/home/gate:/bin/false',
      '',
    ].join('\n');
    expect(loginAccounts(passwd)).toEqual(['alice', 'bob']);
  });
});
