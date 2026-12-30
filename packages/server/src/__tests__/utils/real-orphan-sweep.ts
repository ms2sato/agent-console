/**
 * The opt-out from `noop-orphan-sweep-preload.ts`, for a test whose subject is the real orphan sweep.
 */
let requested = false;

/** Make the orphan sweep the real one until the current test ends, whether it passes or fails. */
export function useRealOrphanSweep(): void {
  requested = true;
}

export function isRealOrphanSweepRequested(): boolean {
  return requested;
}

/** Called by the preload after each test. */
export function resetRealOrphanSweep(): void {
  requested = false;
}
