import { describe, it, expect } from 'bun:test';
import {
  composeConversionCompleteMessage,
  composeConversionNotCompletedMessage,
  CONVERSION_CANCELLED_MESSAGE,
  CONVERSION_PREPARE_MESSAGE,
  CONVERSION_REMINDER_MESSAGE,
} from '../conversion-prompts.js';

describe('conversion prompts', () => {
  it('the completion message is the specified text, naming the shared account', () => {
    expect(composeConversionCompleteMessage('team-bot')).toBe(
      "The conversion is complete. You now run as the repository's shared account team-bot. Restart what you stopped before the conversion, and recreate any conditional wakeups that were deleted for this conversion, then continue the work. Report anything you could not restart or access (for example, a path under the previous owner's home directory that this account cannot reach).",
    );
  });

  it('the prepare message is the specified text', () => {
    expect(CONVERSION_PREPARE_MESSAGE).toBe(
      [
        'A conversion to a shared session may happen, but it can still be cancelled or rolled back at any point — nothing is final yet. Please prepare reversibly:',
        '1. For each background process you plan to stop (dev servers, long-running commands, subagents), first note in the memo how to restart it, then stop it. Only stop processes — do not delete files, data, branches, or uncommitted work, and do not run anything destructive or irreversible.',
        '2. For each conditional wakeup you plan to delete, first note its full parameters in the memo, then delete it using your own tool calls.',
        '3. If something cannot be stopped reversibly, leave it running and say so — in your reply and in the memo.',
        '',
        'You do not need to write a full summary — your conversation continues either way, whether this proceeds, is cancelled, or has to roll back. Just keep enough of a record in the memo to restart or recreate exactly what you stopped or deleted.',
        '',
        'When you are done, always reply in full, even if there was nothing to do:',
        "1. What you stopped or deleted, one line each, or 'Nothing was stopped or deleted.'",
        "2. What you left running and why, or 'Nothing was left running.' Put these records in the memo under the heading 'Stopped and deleted (for restart)'.",
        'End your reply with this line on its own: Ready for the conversion.',
      ].join('\n'),
    );
  });

  it('the reminder is the specified text', () => {
    expect(CONVERSION_REMINDER_MESSAGE).toBe(
      'Please reply now to the prepare request in the form it asked for, in full, ending with the line: Ready for the conversion.',
    );
  });

  it('the cancel message is the specified text', () => {
    expect(CONVERSION_CANCELLED_MESSAGE).toBe(
      'The conversion was cancelled. Restart what you stopped before preparing to convert, and recreate any conditional wakeups that were deleted for it.',
    );
  });

  it('the not-completed message states the state, names the previous owner, and gives no cause', () => {
    expect(composeConversionNotCompletedMessage('alice')).toBe(
      "The move of this session to the shared account was not completed. You are still running as alice. Restart what you stopped while preparing for it, and recreate any conditional wakeups you deleted for it (see 'Stopped and deleted (for restart)' in the memo), then continue the work.",
    );
  });
});
