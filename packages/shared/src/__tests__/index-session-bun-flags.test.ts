import { describe, expect, it } from 'bun:test';
import * as root from '../index.js';
import { SESSION_BUN_FLAGS } from '../utils/session-bun-flags.js';

describe('package root', () => {
  it('exports SESSION_BUN_FLAGS', () => {
    expect(root.SESSION_BUN_FLAGS).toBe(SESSION_BUN_FLAGS);
  });
});
