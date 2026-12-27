import { describe, expect, it } from 'bun:test';
import { SESSION_BUN_FLAGS } from '../session-bun-flags.js';

describe('SESSION_BUN_FLAGS', () => {
  it('holds the three flags, each as one argument', () => {
    expect([...SESSION_BUN_FLAGS]).toEqual(['--config=/dev/null', '--no-env-file', '--no-install']);
  });
});
