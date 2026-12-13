/**
 * Environment of `scripts/check-sandbox-settings.ts`, set before any server
 * module is evaluated (that script imports this first).
 *
 * `AUTH_MODE=multi-user` makes the reader read another user's files as that
 * user; the invoking user's own files are still read directly. The server's
 * log is silenced so that only the findings are printed.
 */
process.env.NODE_ENV ??= 'production';
process.env.LOG_LEVEL ??= 'silent';
process.env.AUTH_MODE ??= 'multi-user';
