import { describe, it, expect } from 'bun:test';
import { GIT_LOCATION_ENV_VARS } from '../git-env.js';

describe('GIT_LOCATION_ENV_VARS', () => {
  it('is exactly the six git env vars that relocate which repository/worktree/index a git command targets, or can make a valid one misreport as absent', () => {
    // Pinned as a literal list: both consumers (lib/git.ts's gitExec and
    // sandbox-options-builder.ts's defaultGitRevParse) strip exactly these
    // keys from the base environment they pass to a non-elevated git spawn.
    expect([...GIT_LOCATION_ENV_VARS]).toEqual([
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_CEILING_DIRECTORIES',
      'GIT_OBJECT_DIRECTORY',
    ]);
  });
});
