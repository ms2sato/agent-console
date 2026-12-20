/**
 * The session managers that are alive in this process.
 *
 * Only the server test preload reads this set (to dispose every manager a test created once the test is over).
 * It has no imports on purpose: the preload loads it before any test file runs, and importing the session
 * manager there would bind its dependencies before a test file's own mocks are installed.
 */

interface Disposable {
  dispose(): void;
}

const live = new Set<Disposable>();

export function registerLiveSessionManager(manager: Disposable): void {
  live.add(manager);
}

export function unregisterLiveSessionManager(manager: Disposable): void {
  live.delete(manager);
}

/**
 * Dispose every registered manager. A manager whose disposal throws does not stop the rest, and is dropped
 * like the others. The errors thrown are returned (empty when none) so the caller can report them.
 */
export function disposeAllLiveSessionManagers(): unknown[] {
  const errors: unknown[] = [];
  for (const manager of [...live]) {
    try {
      manager.dispose();
    } catch (error) {
      errors.push(error);
    }
    live.delete(manager);
  }
  return errors;
}
