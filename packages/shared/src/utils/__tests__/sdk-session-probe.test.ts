import { describe, it, expect } from 'bun:test';
import { formatSdkSessionProbeLine, parseSdkSessionProbeOutput } from '../sdk-session-probe.js';

describe('SDK session probe output', () => {
  it('reads back every verdict it writes, among other output', () => {
    for (const verdict of ['found', 'not-found', 'error'] as const) {
      expect(parseSdkSessionProbeOutput(`profile noise\n${formatSdkSessionProbeLine(verdict)}\n`)).toBe(verdict);
    }
  });

  it('is an error when there is no verdict line', () => {
    expect(parseSdkSessionProbeOutput('')).toBe('error');
    expect(parseSdkSessionProbeOutput('found\n')).toBe('error');
  });
});
