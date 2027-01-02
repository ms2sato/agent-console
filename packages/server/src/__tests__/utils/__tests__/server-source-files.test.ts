import { describe, it, expect } from 'bun:test';
import { readServerSourceFiles } from '../server-source-files.js';

describe('readServerSourceFiles', () => {
  it('returns the real text of a required production file', async () => {
    const files = await readServerSourceFiles(['services/session-manager.ts']);

    const sessionManager = files.find((file) => file.path === 'services/session-manager.ts');
    expect(sessionManager?.text).toContain('class SessionManager');
  });

  it('throws, naming each required file that is not in the result', async () => {
    await expect(
      readServerSourceFiles(['services/session-manager.ts', 'services/no-such-file.ts']),
    ).rejects.toThrow('services/no-such-file.ts');
  });

  it('leaves test files out', async () => {
    await expect(
      readServerSourceFiles(['__tests__/utils/__tests__/server-source-files.test.ts']),
    ).rejects.toThrow('Required source files were not read');
  });
});
