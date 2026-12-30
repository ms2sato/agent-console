/**
 * Unit tests for resolveStartupIntent (Issue #1299).
 *
 * Covers the full contract matrix (3 preferences x 2 obligation states),
 * plus the individual obligation sub-conditions (eligibility, non-empty
 * prompt, not-yet-delivered) that combine into "obligated".
 */
import { describe, it, expect } from 'bun:test';
import {
  FRESH_START_SDK_SESSION_ID,
  isFreshStartSdkSessionId,
  isInitialPromptUnreceived,
  resolveStartupIntent,
  type StartupIntentInput,
} from '../startup-intent.js';

const OBLIGATED: StartupIntentInput = {
  deliverInitialPromptOnActivation: true,
  initialPrompt: 'Do the important thing',
  initialPromptDelivered: false,
};

const NOT_OBLIGATED: StartupIntentInput = {
  deliverInitialPromptOnActivation: false,
  initialPrompt: undefined,
  initialPromptDelivered: undefined,
};

describe('resolveStartupIntent', () => {
  // ========== Full contract matrix: 3 preferences x 2 obligation states ==========

  describe('preference: continue', () => {
    it('resolves to continue when obligated (honored unconditionally)', () => {
      expect(resolveStartupIntent('continue', OBLIGATED)).toBe('continue');
    });

    it('resolves to continue when not obligated', () => {
      expect(resolveStartupIntent('continue', NOT_OBLIGATED)).toBe('continue');
    });
  });

  describe('preference: fresh', () => {
    it('resolves to deliver-initial-prompt when obligated', () => {
      expect(resolveStartupIntent('fresh', OBLIGATED)).toBe('deliver-initial-prompt');
    });

    it('resolves to fresh when not obligated', () => {
      expect(resolveStartupIntent('fresh', NOT_OBLIGATED)).toBe('fresh');
    });
  });

  describe('preference: system', () => {
    it('resolves to deliver-initial-prompt when obligated', () => {
      expect(resolveStartupIntent('system', OBLIGATED)).toBe('deliver-initial-prompt');
    });

    it('resolves to continue when not obligated', () => {
      expect(resolveStartupIntent('system', NOT_OBLIGATED)).toBe('continue');
    });
  });

  // ========== Obligation sub-conditions ==========
  // Each of these individually flips "obligated" to false; only preferences
  // that read obligation ('fresh', 'system') can observe the difference.
  // 'continue' is excluded here since it is provably indifferent to
  // obligation per the matrix above.

  describe('obligation sub-conditions', () => {
    it('is not obligated when deliverInitialPromptOnActivation is false', () => {
      const input: StartupIntentInput = { ...OBLIGATED, deliverInitialPromptOnActivation: false };
      expect(resolveStartupIntent('fresh', input)).toBe('fresh');
      expect(resolveStartupIntent('system', input)).toBe('continue');
    });

    it('is not obligated when initialPrompt is undefined', () => {
      const input: StartupIntentInput = { ...OBLIGATED, initialPrompt: undefined };
      expect(resolveStartupIntent('fresh', input)).toBe('fresh');
      expect(resolveStartupIntent('system', input)).toBe('continue');
    });

    it('is not obligated when initialPrompt is empty', () => {
      const input: StartupIntentInput = { ...OBLIGATED, initialPrompt: '' };
      expect(resolveStartupIntent('fresh', input)).toBe('fresh');
      expect(resolveStartupIntent('system', input)).toBe('continue');
    });

    it('is not obligated when initialPrompt is whitespace-only', () => {
      const input: StartupIntentInput = { ...OBLIGATED, initialPrompt: '   \n\t  ' };
      expect(resolveStartupIntent('fresh', input)).toBe('fresh');
      expect(resolveStartupIntent('system', input)).toBe('continue');
    });

    it('is not obligated when initialPromptDelivered is already true', () => {
      const input: StartupIntentInput = { ...OBLIGATED, initialPromptDelivered: true };
      expect(resolveStartupIntent('fresh', input)).toBe('fresh');
      expect(resolveStartupIntent('system', input)).toBe('continue');
    });

    it('is obligated when initialPromptDelivered is undefined (never set)', () => {
      const input: StartupIntentInput = { ...OBLIGATED, initialPromptDelivered: undefined };
      expect(resolveStartupIntent('fresh', input)).toBe('deliver-initial-prompt');
      expect(resolveStartupIntent('system', input)).toBe('deliver-initial-prompt');
    });
  });
});

describe('fresh-start sentinel (#2384)', () => {
  it('is a reserved string that can never be a conversation UUID', () => {
    expect(FRESH_START_SDK_SESSION_ID).toBe('reserved:fresh-start');
    expect(FRESH_START_SDK_SESSION_ID).not.toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it('predicate matches only the sentinel', () => {
    expect(isFreshStartSdkSessionId(FRESH_START_SDK_SESSION_ID)).toBe(true);
    expect(isFreshStartSdkSessionId(null)).toBe(false);
    expect(isFreshStartSdkSessionId(undefined)).toBe(false);
    expect(isFreshStartSdkSessionId('')).toBe(false);
    expect(isFreshStartSdkSessionId('3f2a9c1e-0000-4000-8000-000000000000')).toBe(false);
  });

  it("resolveStartupIntent('fresh') never returns 'continue' (so the sentinel is always replaced by a minted id)", () => {
    for (const deliver of [true, false]) {
      for (const prompt of [undefined, '', 'text']) {
        for (const delivered of [undefined, true, false]) {
          const input = { deliverInitialPromptOnActivation: deliver, initialPrompt: prompt, initialPromptDelivered: delivered };
          expect(resolveStartupIntent('fresh', input)).not.toBe('continue');
        }
      }
    }
  });

  it('resolveStartupIntent is pure: the same input resolves identically on repeated calls', () => {
    const input = { deliverInitialPromptOnActivation: true, initialPrompt: 'x', initialPromptDelivered: false };
    const snapshot = { ...input };
    expect(resolveStartupIntent('fresh', input)).toBe(resolveStartupIntent('fresh', input));
    expect(input).toEqual(snapshot);
  });
});

describe('isInitialPromptUnreceived', () => {
  const unreceived = { typedInitialPrompt: true, existence: 'absent', exitCode: 0, signal: null } as const;

  it.each([0, 1, 127, 128])('is true for a typed prompt, no conversation and exit code %i', (exitCode) => {
    expect(isInitialPromptUnreceived({ ...unreceived, exitCode })).toBe(true);
  });

  it.each([129, 137, 143, -1])('is false for exit code %i', (exitCode) => {
    expect(isInitialPromptUnreceived({ ...unreceived, exitCode })).toBe(false);
  });

  it.each([0, 128, 129])('is false for an exit with a signal, whatever the code (%i)', (exitCode) => {
    expect(isInitialPromptUnreceived({ ...unreceived, exitCode, signal: 'SIGHUP' })).toBe(false);
  });

  it.each(['exists', 'unknown'] as const)('is false when the answer is %s', (existence) => {
    expect(isInitialPromptUnreceived({ ...unreceived, existence })).toBe(false);
  });

  it('is false when the activation did not type the prompt', () => {
    expect(isInitialPromptUnreceived({ ...unreceived, typedInitialPrompt: false })).toBe(false);
  });
});
