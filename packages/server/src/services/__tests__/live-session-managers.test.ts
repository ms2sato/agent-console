import { describe, it, expect, afterEach } from 'bun:test';
import {
  registerLiveSessionManager,
  unregisterLiveSessionManager,
  disposeAllLiveSessionManagers,
} from '../live-session-managers.js';

function fakeManager(onDispose: () => void = () => {}) {
  const calls = { count: 0 };
  return {
    calls,
    dispose: () => {
      calls.count += 1;
      onDispose();
    },
  };
}

describe('live-session-managers', () => {
  afterEach(() => {
    disposeAllLiveSessionManagers();
  });

  it('disposes every registered manager', () => {
    const a = fakeManager();
    const b = fakeManager();
    registerLiveSessionManager(a);
    registerLiveSessionManager(b);

    disposeAllLiveSessionManagers();

    expect([a.calls.count, b.calls.count]).toEqual([1, 1]);
  });

  it('does not dispose a manager that was unregistered', () => {
    const kept = fakeManager();
    const removed = fakeManager();
    registerLiveSessionManager(kept);
    registerLiveSessionManager(removed);
    unregisterLiveSessionManager(removed);

    disposeAllLiveSessionManagers();

    expect([kept.calls.count, removed.calls.count]).toEqual([1, 0]);
  });

  it('forgets a manager once it was disposed, so a second sweep does nothing', () => {
    const a = fakeManager();
    registerLiveSessionManager(a);

    disposeAllLiveSessionManagers();
    disposeAllLiveSessionManagers();

    expect(a.calls.count).toBe(1);
  });

  it('registering the same manager twice disposes it once', () => {
    const a = fakeManager();
    registerLiveSessionManager(a);
    registerLiveSessionManager(a);

    disposeAllLiveSessionManagers();

    expect(a.calls.count).toBe(1);
  });

  it('a manager whose disposal throws does not stop the others, and its error is returned', () => {
    const boom = new Error('boom');
    const first = fakeManager();
    const thrower = fakeManager(() => {
      throw boom;
    });
    const last = fakeManager();
    registerLiveSessionManager(first);
    registerLiveSessionManager(thrower);
    registerLiveSessionManager(last);

    let errors: unknown[] = [];
    expect(() => {
      errors = disposeAllLiveSessionManagers();
    }).not.toThrow();

    expect([first.calls.count, thrower.calls.count, last.calls.count]).toEqual([1, 1, 1]);
    expect(errors).toEqual([boom]);
    // The thrower was dropped too: a second sweep neither disposes it again nor reports it again.
    expect(disposeAllLiveSessionManagers()).toEqual([]);
    expect(thrower.calls.count).toBe(1);
  });

  it('returns no errors when every disposal succeeds or none is registered', () => {
    expect(disposeAllLiveSessionManagers()).toEqual([]);
    registerLiveSessionManager(fakeManager());
    expect(disposeAllLiveSessionManagers()).toEqual([]);
  });
});
