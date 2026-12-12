import { describe, it, expect } from 'bun:test';
import { composeConversionCompleteMessage, composeConversionRolledBackMessage } from '../conversion-prompts.js';

describe('conversion prompts', () => {
  it('the completion message is the specified text, naming the shared account', () => {
    expect(composeConversionCompleteMessage('team-bot')).toBe(
      "The conversion is complete. You now run as the repository's shared account team-bot. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).",
    );
  });

  it('the rollback message states the state, names the previous owner, and gives no cause', () => {
    expect(composeConversionRolledBackMessage('alice')).toBe(
      'The move of this session to the shared account was not completed and has been undone. You are still running as alice, and this conversation is unchanged.',
    );
  });
});
