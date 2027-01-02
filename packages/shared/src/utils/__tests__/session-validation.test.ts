import { describe, it, expect } from 'bun:test';
import { allowsForceDelete } from '../session-validation.js';

describe('allowsForceDelete', () => {
  it('is false with no finding', () => {
    expect(allowsForceDelete([])).toBe(false);
  });

  it('is false for a branch finding only', () => {
    expect(allowsForceDelete([{ type: 'branch_not_found' }])).toBe(false);
  });

  it('is true when the directory is gone', () => {
    expect(allowsForceDelete([{ type: 'directory_not_found' }])).toBe(true);
  });

  it('is true when the directory is not a git worktree', () => {
    expect(allowsForceDelete([{ type: 'not_git_repository' }])).toBe(true);
  });

  it('is true when a directory finding comes with a branch finding', () => {
    expect(allowsForceDelete([{ type: 'branch_not_found' }, { type: 'not_git_repository' }])).toBe(true);
  });
});
