import { describe, it, expect } from 'bun:test';
import { withinBound } from '../within-bound.js';

describe('withinBound', () => {
  it('gives the value of work that settles in time', async () => {
    await expect(withinBound(Promise.resolve('done'), 1_000)).resolves.toBe('done');
  });

  it('passes on the rejection of work that fails in time', async () => {
    await expect(withinBound(Promise.reject(new Error('broke')), 1_000)).rejects.toThrow('broke');
  });

  it('rejects once the bound has passed', async () => {
    await expect(withinBound(new Promise(() => {}), 5)).rejects.toThrow('timed out after 5 ms');
  });
});
