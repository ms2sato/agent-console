import { describe, it, expect, mock } from 'bun:test';
import { SessionSaveGate } from '../session-save-gate.js';
import { SessionPausingError } from '../../lib/errors.js';
import { buildInternalWorktreeSession } from '../../__tests__/utils/build-test-data.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// The module under test is new: on main (9c309d2b) this file does not load, so
// every test in it failed there.
describe('SessionSaveGate', () => {
  it('calls run before track returns, and drops the entry once the save settles', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    const save = deferred();
    const run = mock(() => save.promise);

    const tracked = gate.track(session, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(gate.hasEntry(session.id)).toBe(true);

    save.resolve();
    await tracked;
    expect(gate.hasEntry(session.id)).toBe(false);
  });

  it('drops the entry of a save that rejects, or throws before returning a promise', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();

    await expect(gate.track(session, async () => Promise.reject(new Error('rejected')))).rejects.toThrow('rejected');
    expect(gate.hasEntry(session.id)).toBe(false);

    const throwing = (): Promise<void> => {
      throw new Error('thrown');
    };
    await expect(gate.track(session, throwing)).rejects.toThrow('thrown');
    expect(gate.hasEntry(session.id)).toBe(false);
  });

  it('takes the snapshot only after every save, including one started during the wait', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    const first = deferred();
    const second = deferred();
    const takeSnapshot = mock(() => 'snapshot');

    const firstTracked = gate.track(session, () => first.promise);
    const sealing = gate.sealWhenIdle(session, takeSnapshot);
    const secondTracked = gate.track(session, () => second.promise);

    first.resolve();
    await firstTracked;
    await flush();
    expect(takeSnapshot).not.toHaveBeenCalled();

    second.resolve();
    await secondTracked;
    expect(await sealing).toBe('snapshot');
    expect(gate.hasEntry(session.id)).toBe(false);
  });

  // Pins the one tick: an await before the snapshot would let a save start that
  // the snapshot misses, one after it would let a save through unrefused. The
  // first is observable here only for an idle gate.
  it('takes the snapshot and seals with no await in between', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    const run = mock(async () => {});
    let fromSnapshot: Promise<unknown> | undefined;
    const takeSnapshot = mock(() => {
      queueMicrotask(() => {
        fromSnapshot = gate.track(session, run).catch((error: unknown) => error);
      });
      return 'snapshot';
    });

    const sealing = gate.sealWhenIdle(session, takeSnapshot);
    expect(takeSnapshot).toHaveBeenCalledTimes(1);
    expect(fromSnapshot).toBeUndefined();
    await sealing;

    expect(await fromSnapshot).toBeInstanceOf(SessionPausingError);
    expect(run).not.toHaveBeenCalled();
  });

  it('goes on to the snapshot when a save it waits for fails', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    const save = deferred();
    const tracked = gate.track(session, () => save.promise).catch((error: Error) => error.message);

    const sealing = gate.sealWhenIdle(session, () => 'snapshot');
    save.reject(new Error('disk full'));

    expect(await sealing).toBe('snapshot');
    expect(await tracked).toBe('disk full');
  });

  it('refuses a sealed object without calling run, and no other object of the same session', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    await gate.sealWhenIdle(session, () => null);
    const run = mock(async () => {});

    await expect(gate.track(session, run)).rejects.toBeInstanceOf(SessionPausingError);
    expect(run).not.toHaveBeenCalled();
    expect(gate.hasEntry(session.id)).toBe(false);

    await gate.track({ ...session }, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('accepts saves again after unseal', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    await gate.sealWhenIdle(session, () => null);
    gate.unseal(session);
    const run = mock(async () => {});

    await gate.track(session, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('leaves the session unsealed when the snapshot throws', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    await expect(
      gate.sealWhenIdle(session, () => {
        throw new Error('no snapshot');
      }),
    ).rejects.toThrow('no snapshot');

    await gate.track(session, async () => {});
  });

  it('forget drops the entry, and a forgotten save settling late does not drop its successor', async () => {
    const gate = new SessionSaveGate();
    const session = buildInternalWorktreeSession();
    const old = deferred();
    const next = deferred();

    const oldTracked = gate.track(session, () => old.promise);
    gate.forget(session.id);
    expect(gate.hasEntry(session.id)).toBe(false);

    const nextTracked = gate.track(session, () => next.promise);
    old.resolve();
    await oldTracked;
    expect(gate.hasEntry(session.id)).toBe(true);

    next.resolve();
    await nextTracked;
    expect(gate.hasEntry(session.id)).toBe(false);
  });
});
