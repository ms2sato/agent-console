import { describe, it, expect } from 'bun:test';
import {
  decideUserNamespacePrecheck,
  USER_NAMESPACE_SKIP_MESSAGE,
} from '../check-asrt-docker-socket-and-git-protection.js';

/**
 * Pure-function tests for `check-asrt-docker-socket-and-git-protection.ts`'s
 * container precheck (owner decision, 2026-11-30; Task 0 Q1). Never runs
 * `main()`'s billable/elevation path -- no `AppContext`, no real `srt`
 * spawn, no real `bwrap` probe. This is the Q13 "proxy verification"
 * discipline: it verifies the DECISION (proceed vs. SKIP, and what to
 * print) in isolation from the real probe that produces its input, because
 * this host's own `bwrap --unshare-user` always succeeds -- a test that
 * shelled out for real could never exercise the `false` branch here (that
 * branch is specifically the behaviour of an unprivileged container, which
 * this test environment is not).
 */
describe('check-asrt-docker-socket-and-git-protection smoke: decideUserNamespacePrecheck', () => {
  it('probe succeeded -> proceed: true, with an affirmative message', () => {
    const decision = decideUserNamespacePrecheck(true);
    expect(decision.proceed).toBe(true);
    expect(decision.message).toContain('user-namespace probe OK');
    expect(decision.message).not.toBe(USER_NAMESPACE_SKIP_MESSAGE);
  });

  it('probe failed -> proceed: false, with the exact fixed SKIP message', () => {
    const decision = decideUserNamespacePrecheck(false);
    expect(decision.proceed).toBe(false);
    expect(decision.message).toBe(USER_NAMESPACE_SKIP_MESSAGE);
  });

  it('the fixed SKIP message matches the literal text a future reader would grep container logs for', () => {
    expect(USER_NAMESPACE_SKIP_MESSAGE).toBe('SKIP: container cannot create user namespaces (Task 0 Q1)');
  });
});
