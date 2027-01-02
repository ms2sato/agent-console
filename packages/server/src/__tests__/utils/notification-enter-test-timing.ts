/**
 * For a test whose mock terminal prints nothing after a notice's text: `notificationEnter` with this
 * writes the Enter 150 ms after the text (the no-echo limit is shortened; production waits 15 s).
 */
export const TEST_NOTIFICATION_ENTER = { noEchoMs: 150 } as const;
