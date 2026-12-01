/**
 * Cross-package parity test (Issue #2365/#2366, Major 2, second CodeRabbit
 * review round): `resolveSrtConfigScratchDirForUid` in
 * `packages/server/src/services/embedded-agent-sandbox-runtime.ts` is a
 * documented DUPLICATE of `resolveSrtConfigScratchDir` in
 * `packages/embedded-agent/src/sandbox-srt-wrap.ts`, parameterized by `uid`
 * instead of reading `process.getuid()` directly -- `packages/server`
 * cannot import across the package boundary into
 * `packages/embedded-agent` (same reason `sandbox-context-resolver.ts`
 * documents for its own similar duplication).
 *
 * A duplicated formula can drift silently: nothing in the type system
 * forces the two to compute the same path for the same uid. This test
 * imports BOTH real functions (never re-deriving the formula a third time)
 * and asserts byte-identical output for the same uid -- the one thing a
 * sibling unit test inside either package cannot see, since neither
 * package imports the other's production code.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect } from 'bun:test';

import { resolveSrtConfigScratchDir } from '@agent-console/embedded-agent/src/sandbox-srt-wrap';
import { resolveSrtConfigScratchDirForUid } from '@agent-console/server/src/services/embedded-agent-sandbox-runtime';

describe('resolveSrtConfigScratchDir / resolveSrtConfigScratchDirForUid parity (Major 2)', () => {
  it('produces the byte-identical path for THIS process\'s own uid (the non-elevated case)', () => {
    const uid = process.getuid?.() ?? process.pid;
    expect(resolveSrtConfigScratchDirForUid(uid)).toBe(resolveSrtConfigScratchDir());
  });

  it('produces the byte-identical path for an arbitrary (elevated-target) uid, comparing BOTH real functions for the SAME value', () => {
    // resolveSrtConfigScratchDir() always suffixes with THIS process's own
    // uid (process.getuid?.() ?? process.pid) -- it has no uid parameter of
    // its own. To compare the two REAL functions (never a re-derived third
    // copy of the formula) for a uid OTHER than this process's own,
    // temporarily make process.getuid() report the arbitrary value, call
    // the embedded-agent side's real function, restore it, and compare
    // against the server side's real function called with that SAME
    // value.
    const arbitraryUid = 4242;
    const realGetuid = process.getuid;
    try {
      process.getuid = (() => arbitraryUid) as typeof process.getuid;
      expect(resolveSrtConfigScratchDir()).toBe(resolveSrtConfigScratchDirForUid(arbitraryUid));
    } finally {
      process.getuid = realGetuid;
    }
  });

  it('differs for different uids, on both sides', () => {
    expect(resolveSrtConfigScratchDirForUid(1000)).not.toBe(resolveSrtConfigScratchDirForUid(1001));
  });
});
