import { describe, expect, it } from 'bun:test';
import * as root from '../index.js';
import * as shim from '../utils/sandbox-shim.js';

describe('package root', () => {
  it('exports the sandbox shim', () => {
    expect(root.SANDBOX_SHIM_SOURCE).toBe(shim.SANDBOX_SHIM_SOURCE);
    expect(root.SANDBOX_SHIM_CWD).toBe(shim.SANDBOX_SHIM_CWD);
    expect(root.SANDBOX_SHIM_START).toBe(shim.SANDBOX_SHIM_START);
    expect(root.buildSandboxShimArgs).toBe(shim.buildSandboxShimArgs);
  });
});
