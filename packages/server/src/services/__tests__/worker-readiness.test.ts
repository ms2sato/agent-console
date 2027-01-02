import { describe, it, expect } from 'bun:test';
import { msUntilReady, underFloor, type ReadinessInputs } from '../worker-readiness.js';

const CONFIG = { minOutputBytes: 1024, settleMs: 3000, quietUnderFloorMs: 10_000 };
const INJECTED = 1_000_000;

const at = (now: number, over: Partial<ReadinessInputs> = {}): number | null =>
  msUntilReady({ injectedAt: INJECTED, lastOutputAt: null, outputBytes: 0, now, config: CONFIG, ...over });

describe('msUntilReady', () => {
  it('zero bytes after the injection: ready at injection + the quiet time', () => {
    expect(at(INJECTED)).toBe(10_000);
    expect(at(INJECTED + 9_999)).toBe(1);
    expect(at(INJECTED + 10_000)).toBe(0);
    expect(at(INJECTED + 60_000)).toBe(0);
  });

  it('under the floor, a chunk at 9.9 s restarts the quiet time', () => {
    const chunk = { lastOutputAt: INJECTED + 9_900, outputBytes: 217 };
    expect(at(INJECTED + 10_000, chunk)).toBe(9_900);
    expect(at(INJECTED + 19_899, chunk)).toBe(1);
    expect(at(INJECTED + 19_900, chunk)).toBe(0);
  });

  it('once the bytes reach the floor, the settle time of quiet is enough', () => {
    const chunk = { lastOutputAt: INJECTED + 500, outputBytes: 1024 };
    expect(at(INJECTED + 500, chunk)).toBe(3000);
    expect(at(INJECTED + 3_499, chunk)).toBe(1);
    expect(at(INJECTED + 3_500, chunk)).toBe(0);
  });

  it('one byte under the floor takes the quiet path', () => {
    expect(at(INJECTED + 3_500, { lastOutputAt: INJECTED + 500, outputBytes: 1023 })).toBe(7_000);
  });

  it('a command that was not typed is ready by neither path', () => {
    expect(at(INJECTED + 60_000, { injectedAt: null })).toBeNull();
    expect(at(INJECTED + 60_000, { injectedAt: null, lastOutputAt: INJECTED, outputBytes: 5000 })).toBeNull();
  });

  it('over the floor, the shorter of the two quiet times is enough', () => {
    const config = { ...CONFIG, settleMs: 20_000 };
    expect(at(INJECTED + 10_000, { outputBytes: 2000, config })).toBe(0);
  });
});

describe('underFloor', () => {
  it('reports the counts only below the floor', () => {
    expect(underFloor(1023, CONFIG)).toEqual({ outputBytes: 1023, minOutputBytes: 1024 });
    expect(underFloor(1024, CONFIG)).toBeNull();
  });
});
