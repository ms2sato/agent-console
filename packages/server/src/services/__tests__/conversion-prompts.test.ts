import { describe, it, expect } from 'bun:test';
import { CONVERSION_ROLLED_BACK_MESSAGE, composeConversionCompleteMessage } from '../conversion-prompts.js';

describe('conversion prompts', () => {
  it('the completion message is the specified text, naming the shared account', () => {
    expect(composeConversionCompleteMessage('team-bot')).toBe(
      "The conversion is complete. You now run as the repository's shared account team-bot. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).",
    );
  });

  it('the rollback message says it was rolled back, not cancelled', () => {
    expect(CONVERSION_ROLLED_BACK_MESSAGE).toBe(
      'The conversion could not be completed — the conversation could not be safely carried over, so it has been rolled back. You are still running as the previous owner. Restart what you stopped before preparing to convert, and recreate any conditional wakeups that were deleted for it.',
    );
    expect(CONVERSION_ROLLED_BACK_MESSAGE).not.toContain('cancelled');
  });
});
