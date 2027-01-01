/**
 * Topic-split test for `SessionPauseResumeService`: a resume and an attach that start one shell
 * worker at the same moment. The second call is made, and only then the first released.
 */
import { describe, it, expect } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  spawnCount,
} from './conversion-hold-harness.js';
import {
  addStoppedShell,
  holdFirstShellStart,
  observe,
  sessionWorkers,
  shellOf,
} from './overlapping-shell-fixtures.js';

async function pausedSessionWithShell() {
  const session = await createSession({ createdBy: h.ownerId });
  const workerId = await addStoppedShell(session.id);
  await h.manager.pauseSession(session.id, 'user');
  return { sessionId: session.id, workerId };
}

describe('SessionPauseResumeService: overlapping activations of one shell worker', () => {
  installConversionHoldHarness();

  // Catches: nothing between a resume and an attach (two shells), and an attach that ignores
  // `spawned: false`.
  it('starts and marks once when an attach comes while a resume starts the shell', async () => {
    const { sessionId, workerId } = await pausedSessionWithShell();
    const { markers, activated } = observe();
    const spawnsBefore = spawnCount();
    const hold = holdFirstShellStart();

    const resume = h.manager.resumeSession(sessionId);
    await hold.reached;
    const attach = h.manager.restoreWorker(sessionId, workerId);
    await hold.secondCall;
    hold.release();
    const [resumed, attached] = await Promise.all([resume, attach]);

    expect(resumed).not.toBeNull();
    expect(attached).toMatchObject({ success: true, wasRestored: false });
    // The session's agent worker and its shell.
    expect(spawnCount()).toBe(spawnsBefore + 2);
    expect(markers.mock.calls.filter(([worker]) => worker.id === workerId)).toHaveLength(1);
    expect(activated).not.toHaveBeenCalled();
  });

  // Catches: a resume that ignores `spawned: false` and marks the shell a second time.
  it('leaves the mark to the attach that started the shell first', async () => {
    const { sessionId, workerId } = await pausedSessionWithShell();
    const { markers } = observe();
    const spawnsBefore = spawnCount();
    const hold = holdFirstShellStart({ holdCall: 'second' });

    const resume = h.manager.resumeSession(sessionId);
    await hold.resumeReached;
    const attached = await h.manager.restoreWorker(sessionId, workerId);
    hold.release();
    await resume;

    expect(attached).toMatchObject({ success: true, wasRestored: true });
    expect(spawnCount()).toBe(spawnsBefore + 2);
    expect(markers.mock.calls.filter(([worker]) => worker.id === workerId)).toHaveLength(1);
  });

  // Catches: a shell branch of the resume loop that lets `ActivationSupersededError` fail the resume.
  it('carries on when the shell it waited for was replaced', async () => {
    const { sessionId, workerId } = await pausedSessionWithShell();
    const spawnsBefore = spawnCount();
    const hold = holdFirstShellStart({ holdCall: 'second' });

    const resume = h.manager.resumeSession(sessionId);
    await hold.resumeReached;
    const cwd = hold.holdNextCwdCheck();
    const attach = h.manager.restoreWorker(sessionId, workerId);
    await cwd.reached;
    hold.release();
    // The resume has asked, and waits behind the attach.
    await hold.heldCallMade;
    sessionWorkers(sessionId).set(workerId, { ...shellOf(sessionId, workerId) });
    cwd.release();

    expect(await resume).not.toBeNull();
    await attach;
    // The session's agent worker, and the one shell of the attach.
    expect(spawnCount()).toBe(spawnsBefore + 2);
  });
});
